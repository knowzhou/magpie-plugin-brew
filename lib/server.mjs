// Local HTTP service for the Magpie Brew Sync page plugin.
// Serves both the UI assets (with CSP frame-ancestors * wails: for macOS desktop WebView)
// and the JSON/SSE API for local Homebrew management and manifest diffing.

import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  assertValidNames,
  getBrewConfig,
  getBrewServices,
  getLocalInventory,
  inventoryToSyncLists,
  runBrewDoctor,
  searchPackages,
  SERVICE_ACTIONS,
} from "./brew.mjs"
import { JobManager } from "./jobs.mjs"
import { assertValidNpmNames, searchNpmPackages } from "./npm.mjs"
import { TaskScheduler } from "./scheduler.mjs"
import {
  defaultPrefsPath,
  defaultStatePath,
  loadLastSeen,
  loadLocalPrefs,
  mergeLocalPrefs,
  nextLastSeen,
  saveLastSeen,
  saveLocalPrefs,
} from "./state.mjs"
import {
  buildManifest,
  computeDiff,
  formatBrewfile,
  isValidPackageName,
  normalizeOptions,
  normalizeSchedule,
  normalizeSettings,
  parseBrewfile,
  uniqueSorted,
} from "./sync.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PAGE_DIR = path.resolve(__dirname, "../page")

const STATIC_FILES = {
  "/": { file: "ui.html", type: "text/html; charset=utf-8" },
  "/ui.html": { file: "ui.html", type: "text/html; charset=utf-8" },
  "/ui.css": { file: "ui.css", type: "text/css; charset=utf-8" },
  "/ui.js": { file: "ui.js", type: "application/javascript; charset=utf-8" },
  "/panel.html": { file: "panel-ui.html", type: "text/html; charset=utf-8" },
  "/panel-ui.js": { file: "panel-ui.js", type: "application/javascript; charset=utf-8" },
  "/icon.svg": { file: "icon.svg", type: "image/svg+xml" },
}

const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const INVENTORY_TTL_MS = 5_000

function isAllowedHost(hostHeader) {
  if (!hostHeader) return true
  const host = hostHeader.split(":")[0].toLowerCase()
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]"
}

function corsHeaders(req) {
  const origin = req.headers.origin
  if (!origin) return {}
  if (origin === "null" || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) {
    return {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    }
  }
  return {}
}

function sendJson(req, res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    ...corsHeaders(req),
  })
  res.end(body)
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      const err = new Error("Request body too large")
      err.status = 413
      throw err
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") {
      throw new Error("JSON body must be an object")
    }
    return parsed
  } catch (err) {
    err.status = 400
    throw err
  }
}

export function createBrewServer({
  getInventoryFn = getLocalInventory,
  getServicesFn = getBrewServices,
  getConfigFn = getBrewConfig,
  doctorFn = runBrewDoctor,
  searchFn = searchPackages,
  searchNpmFn = searchNpmPackages,
  jobs = null,
  getInitialOptions = () => ({}),
  statePath = defaultStatePath(),
  prefsPath = statePath === null ? null : defaultPrefsPath(),
} = {}) {
  let cachedInventory = null
  let cachedAt = 0
  let cachedUiVersion = null
  let cachedLocalPrefs = undefined
  const eventClients = new Set()

  async function getLocalPrefs() {
    if (cachedLocalPrefs !== undefined) return cachedLocalPrefs
    cachedLocalPrefs = prefsPath ? await loadLocalPrefs(prefsPath) : null
    return cachedLocalPrefs
  }

  async function resolveOptions(rawOpts) {
    const base = normalizeOptions(rawOpts ?? getInitialOptions())
    const localPrefs = await getLocalPrefs()
    return mergeLocalPrefs(base, localPrefs)
  }

  function broadcastEvent(event, payload) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of [...eventClients]) {
      try {
        client.write(msg)
      } catch {
        eventClients.delete(client)
      }
    }
  }

  async function getUiVersion() {
    if (cachedUiVersion) return cachedUiVersion
    const h = createHash("sha256")
    for (const f of ["ui.html", "ui.css", "ui.js", "panel-ui.html", "panel-ui.js"]) {
      try {
        h.update(await readFile(path.join(PAGE_DIR, f)))
      } catch {}
    }
    cachedUiVersion = h.digest("hex").slice(0, 12)
    return cachedUiVersion
  }

  const invalidateCache = () => {
    cachedInventory = null
    cachedAt = 0
  }

  const jobManager = jobs || new JobManager({ onComplete: invalidateCache })

  async function loadInventory(force = false) {
    const now = Date.now()
    if (!force && cachedInventory && now - cachedAt < INVENTORY_TTL_MS) {
      return cachedInventory
    }
    const inv = await getInventoryFn()
    cachedInventory = inv
    cachedAt = Date.now()
    return inv
  }

  async function computeLocalDiff(inventory, opts) {
    const localLists = inventoryToSyncLists(inventory, { leavesOnly: opts.settings.leavesOnly })
    const prevSeen = statePath ? await loadLastSeen(statePath) : null
    const diff = computeDiff(localLists, opts, prevSeen)
    if (statePath) {
      const updated = nextLastSeen(prevSeen, localLists, opts.manifest)
      await saveLastSeen(updated, statePath)
    }
    return { localLists, diff }
  }

  async function runAutoInstallCheck(rawOpts) {
    const opts = await resolveOptions(rawOpts)
    const doInstall = Boolean(opts.settings.autoInstallMissing)
    const doUninstall = Boolean(opts.settings.autoUninstallRemoved)
    if (!doInstall && !doUninstall) {
      return { triggered: false, reason: "disabled" }
    }
    if (jobManager.running || jobManager.queue.length > 0) {
      return { triggered: false, reason: "busy" }
    }
    const inventory = await loadInventory(true)
    const hasBrew = Boolean(inventory?.env?.installed)
    const hasNpm = Boolean(inventory?.npm?.installed)
    if (!hasBrew && !hasNpm) {
      return { triggered: false, reason: "nothing_installed" }
    }
    const { diff } = await computeLocalDiff(inventory, opts)
    const taps = (doInstall && hasBrew) ? diff.taps.missing : []
    const formulae = (doInstall && hasBrew) ? diff.formulae.missing : []
    const casks = (doInstall && hasBrew) ? diff.casks.missing : []
    const npm = (doInstall && hasNpm) ? diff.npm.missing : []

    const remFormulae = (doUninstall && hasBrew) ? diff.formulae.removedRemotely : []
    const remCasks = (doUninstall && hasBrew) ? diff.casks.removedRemotely : []
    const remTaps = (doUninstall && hasBrew) ? diff.taps.removedRemotely : []
    const remNpm = (doUninstall && hasNpm) ? diff.npm.removedRemotely : []

    const installTotal = taps.length + formulae.length + casks.length + npm.length
    const uninstallTotal = remTaps.length + remFormulae.length + remCasks.length + remNpm.length
    if (installTotal === 0 && uninstallTotal === 0) {
      return { triggered: false, reason: "in_sync" }
    }
    const steps = []
    for (const t of taps) steps.push({ label: `Tap ${t}`, args: ["tap", t] })
    if (formulae.length > 0) {
      steps.push({ label: `Install ${formulae.length} formula(e)`, args: ["install", "--formula", ...formulae] })
    }
    if (casks.length > 0) {
      steps.push({ label: `Install ${casks.length} cask(s)`, args: ["install", "--cask", ...casks] })
    }
    if (npm.length > 0) {
      steps.push({ runner: "npm", label: `Install ${npm.length} npm global package(s)`, args: ["install", "-g", ...npm] })
    }
    if (remFormulae.length > 0) {
      steps.push({ label: `Uninstall ${remFormulae.length} removed formula(e)`, args: ["uninstall", "--formula", ...remFormulae] })
    }
    if (remCasks.length > 0) {
      steps.push({ label: `Uninstall ${remCasks.length} removed cask(s)`, args: ["uninstall", "--cask", ...remCasks] })
    }
    for (const t of remTaps) steps.push({ label: `Untap ${t}`, args: ["untap", t] })
    if (remNpm.length > 0) {
      steps.push({ runner: "npm", label: `Uninstall ${remNpm.length} removed npm global package(s)`, args: ["uninstall", "-g", ...remNpm] })
    }
    const titleParts = []
    if (installTotal > 0) titleParts.push(`install ${installTotal}`)
    if (uninstallTotal > 0) titleParts.push(`uninstall ${uninstallTotal}`)
    const job = jobManager.enqueue({
      title: `Auto-sync: ${titleParts.join(", ")} package(s)`,
      steps,
    })
    return {
      triggered: true,
      job,
      plan: { taps, formulae, casks, npm, remove: { taps: remTaps, formulae: remFormulae, casks: remCasks, npm: remNpm } },
    }
  }

  const scheduler = new TaskScheduler({
    runners: {
      syncMissing: () => runAutoInstallCheck(getInitialOptions()),
      brewUpdate: async () => {
        const inv = await loadInventory(false)
        if (!inv?.env?.installed) return { triggered: false, reason: "brew_not_installed" }
        const job = jobManager.enqueue({
          title: "Scheduled: brew update",
          steps: [{ label: "brew update", args: ["update"], envExtra: { HOMEBREW_NO_AUTO_UPDATE: "0" } }],
        })
        return { triggered: true, job }
      },
      brewUpgrade: async () => {
        const inv = await loadInventory(false)
        if (!inv?.env?.installed) return { triggered: false, reason: "brew_not_installed" }
        const opts = await resolveOptions()
        const args = opts.schedule.upgradeFormulaeOnly ? ["upgrade", "--formula"] : ["upgrade"]
        const job = jobManager.enqueue({
          title: opts.schedule.upgradeFormulaeOnly ? "Scheduled: brew upgrade --formula" : "Scheduled: brew upgrade",
          steps: [{ label: `brew ${args.join(" ")}`, args }],
        })
        return { triggered: true, job }
      },
      npmUpgrade: async () => {
        const inv = await loadInventory(false)
        if (!inv?.npm?.installed) return { triggered: false, reason: "npm_not_installed" }
        const job = jobManager.enqueue({
          title: "Scheduled: npm update -g",
          steps: [{ runner: "npm", label: "npm update -g", args: ["update", "-g"] }],
        })
        return { triggered: true, job }
      },
    },
  })

  const handler = async (req, res) => {
    if (!isAllowedHost(req.headers.host)) {
      sendJson(req, res, 403, { error: "Forbidden host" })
      return
    }

    // Handle CORS preflight from Magpie's sandbox="allow-scripts" iframe (Origin: null)
    if (req.method === "OPTIONS") {
      const hdrs = corsHeaders(req)
      if (Object.keys(hdrs).length === 0 && req.headers.origin) {
        res.writeHead(403)
        res.end()
        return
      }
      res.writeHead(204, hdrs)
      res.end()
      return
    }

    const url = new URL(req.url || "/", "http://127.0.0.1")
    const pathname = url.pathname

    try {
      // Static UI files
      if (req.method === "GET" && STATIC_FILES[pathname]) {
        const entry = STATIC_FILES[pathname]
        let content = await readFile(path.join(PAGE_DIR, entry.file))
        const headers = {
          "Content-Type": entry.type,
          "Cache-Control": "no-store, no-cache, must-revalidate",
          "Pragma": "no-cache",
          "Expires": "0",
        }
        if (entry.type.startsWith("text/html")) {
          // Crucial for macOS/Linux Wails desktop WebView (wails://localhost) and magpie web
          headers["Content-Security-Policy"] = "frame-ancestors * wails:"
          // Bust WKWebView in-memory subresource cache for CSS/JS when plugin updates
          const ver = await getUiVersion()
          const html = content
            .toString("utf8")
            .replace(/(href|src)="(ui\.css|ui\.js|panel-ui\.js)"/g, `$1="$2?v=${ver}"`)
          content = Buffer.from(html, "utf8")
        }
        res.writeHead(200, headers)
        res.end(content)
        return
      }

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(req, res, 200, {
          ok: true,
          uiVersion: await getUiVersion(),
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname().replace(/\.local$/, ""),
        })
        return
      }

      if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          ...corsHeaders(req),
        })
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`)
        eventClients.add(res)
        req.once("close", () => eventClients.delete(res))
        return
      }

      if (req.method === "GET" && pathname === "/api/inventory") {
        const force = url.searchParams.get("refresh") === "1"
        const inventory = await loadInventory(force)
        sendJson(req, res, 200, inventory)
        return
      }

      if (req.method === "POST" && pathname === "/api/prefs") {
        const body = await readJsonBody(req)
        const prev = (await getLocalPrefs()) || { settings: null, schedule: null, hiddenServices: [] }
        const nextPrefs = {
          settings: body.settings && typeof body.settings === "object"
            ? normalizeSettings(body.settings)
            : prev.settings,
          schedule: body.schedule && typeof body.schedule === "object"
            ? normalizeSchedule(body.schedule)
            : prev.schedule,
          hiddenServices: Array.isArray(body.hiddenServices)
            ? uniqueSorted(body.hiddenServices, isValidPackageName)
            : (prev.hiddenServices || []),
        }
        cachedLocalPrefs = nextPrefs
        if (prefsPath) {
          await saveLocalPrefs(nextPrefs, prefsPath)
        }
        if (nextPrefs.schedule) {
          scheduler.configure(nextPrefs.schedule, { startTimers: process.env.MAGPIE_BREW_NO_AUTO_INSTALL !== "1" })
        }
        const merged = await resolveOptions()
        sendJson(req, res, 200, {
          settings: merged.settings,
          schedule: merged.schedule,
          hiddenServices: nextPrefs.hiddenServices,
          scheduleStatus: scheduler.status(),
        })
        return
      }

      if (req.method === "POST" && pathname === "/api/diff") {
        const body = await readJsonBody(req)
        const force = Boolean(body.refresh)
        const opts = await resolveOptions(body.options)
        const inventory = await loadInventory(force)
        const { localLists, diff } = await computeLocalDiff(inventory, opts)
        sendJson(req, res, 200, { inventory, localLists, diff, options: opts, uiVersion: await getUiVersion() })
        return
      }

      if (req.method === "POST" && pathname === "/api/manifest/build") {
        const body = await readJsonBody(req)
        const mode = body.mode === "merge" ? "merge" : body.mode === "sync" ? "sync" : "replace"
        const opts = await resolveOptions(body.options)
        const inventory = await loadInventory(Boolean(body.refresh))
        const { localLists, diff } = await computeLocalDiff(inventory, opts)
        const manifest = buildManifest(localLists, opts, {
          mode,
          host: inventory.env?.hostname || os.hostname().replace(/\.local$/, ""),
          removedLocally: mode === "sync" ? {
            taps: diff.taps.removedLocally,
            formulae: diff.formulae.removedLocally,
            casks: diff.casks.removedLocally,
            npm: diff.npm.removedLocally,
          } : null,
          removedRemotely: mode === "sync" ? {
            taps: diff.taps.removedRemotely,
            formulae: diff.formulae.removedRemotely,
            casks: diff.casks.removedRemotely,
            npm: diff.npm.removedRemotely,
          } : null,
        })
        if (statePath) {
          const prevSeen = await loadLastSeen(statePath)
          await saveLastSeen(nextLastSeen(prevSeen, localLists, manifest), statePath)
        }
        sendJson(req, res, 200, { manifest })
        return
      }

      if (req.method === "POST" && pathname === "/api/brewfile/export") {
        const body = await readJsonBody(req)
        const brewfile = formatBrewfile(body.manifest || getInitialOptions()?.manifest)
        sendJson(req, res, 200, { brewfile })
        return
      }

      if (req.method === "POST" && pathname === "/api/brewfile/parse") {
        const body = await readJsonBody(req)
        const parsed = parseBrewfile(String(body.text || ""))
        sendJson(req, res, 200, parsed)
        return
      }

      if (req.method === "GET" && pathname === "/api/search") {
        const q = url.searchParams.get("q") || ""
        const scope = url.searchParams.get("scope") || "all"
        const [brewRes, npmRes] = await Promise.all([
          scope === "npm" ? Promise.resolve({ formulae: [], casks: [] }) : searchFn(q).catch(() => ({ formulae: [], casks: [] })),
          scope === "brew" ? Promise.resolve([]) : searchNpmFn(q).catch(() => []),
        ])
        sendJson(req, res, 200, { ...brewRes, npm: npmRes })
        return
      }

      if (req.method === "GET" && pathname === "/api/schedule") {
        sendJson(req, res, 200, scheduler.status())
        return
      }

      if (req.method === "POST" && pathname === "/api/schedule/run") {
        const body = await readJsonBody(req)
        const task = String(body.task || "").trim()
        const result = await scheduler.runNow(task)
        sendJson(req, res, result?.triggered ? 202 : 200, { ...result, schedule: scheduler.status() })
        return
      }

      if (req.method === "GET" && pathname === "/api/jobs") {
        sendJson(req, res, 200, { jobs: jobManager.list() })
        return
      }

      const jobStreamMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)\/stream$/.exec(pathname)
      if (req.method === "GET" && jobStreamMatch) {
        const id = jobStreamMatch[1]
        const job = jobManager.get(id)
        if (!job) {
          sendJson(req, res, 404, { error: "Job not found" })
          return
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          ...corsHeaders(req),
        })
        const writeEvent = (event, data) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        writeEvent("init", job)
        if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
          writeEvent("done", job)
          res.end()
          return
        }
        const unsubscribe = jobManager.subscribe(id, (event, payload) => {
          writeEvent(event, payload)
          if (event === "done") {
            unsubscribe?.()
            res.end()
          }
        })
        req.once("close", () => unsubscribe?.())
        return
      }

      const jobCancelMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)\/cancel$/.exec(pathname)
      if (req.method === "POST" && jobCancelMatch) {
        const ok = jobManager.cancel(jobCancelMatch[1])
        sendJson(req, res, ok ? 200 : 404, { ok })
        return
      }

      const jobGetMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)$/.exec(pathname)
      if (req.method === "GET" && jobGetMatch) {
        const job = jobManager.get(jobGetMatch[1])
        if (!job) {
          sendJson(req, res, 404, { error: "Job not found" })
          return
        }
        sendJson(req, res, 200, job)
        return
      }

      if (req.method === "POST" && pathname === "/api/install") {
        const body = await readJsonBody(req)
        if (body.kind === "npm") {
          const names = assertValidNpmNames(body.packages)
          const job = jobManager.enqueue({
            title: `npm install -g ${names.join(", ")}`,
            steps: [{ runner: "npm", label: `npm install -g ${names.join(", ")}`, args: ["install", "-g", ...names] }],
          })
          sendJson(req, res, 202, { job })
          return
        }
        const kind = body.kind === "cask" ? "cask" : body.kind === "tap" ? "tap" : "formula"
        const names = assertValidNames(body.packages, kind === "tap" ? "tap" : "package")
        const steps = kind === "tap"
          ? names.map((t) => ({ label: `Tap ${t}`, args: ["tap", t] }))
          : [{ label: `Install ${kind}: ${names.join(", ")}`, args: ["install", kind === "cask" ? "--cask" : "--formula", ...names] }]
        const job = jobManager.enqueue({ title: `Install ${names.join(", ")}`, steps })
        sendJson(req, res, 202, { job })
        return
      }

      if (req.method === "POST" && pathname === "/api/uninstall") {
        const body = await readJsonBody(req)
        if (body.kind === "npm") {
          const names = assertValidNpmNames(body.packages)
          const job = jobManager.enqueue({
            title: `npm uninstall -g ${names.join(", ")}`,
            steps: [{ runner: "npm", label: `npm uninstall -g ${names.join(", ")}`, args: ["uninstall", "-g", ...names] }],
          })
          sendJson(req, res, 202, { job })
          return
        }
        const kind = body.kind === "cask" ? "cask" : body.kind === "tap" ? "tap" : "formula"
        const names = assertValidNames(body.packages, kind === "tap" ? "tap" : "package")
        const steps = kind === "tap"
          ? names.map((t) => ({ label: `Untap ${t}`, args: ["untap", t] }))
          : [{ label: `Uninstall ${kind}: ${names.join(", ")}`, args: ["uninstall", kind === "cask" ? "--cask" : "--formula", ...names] }]
        const job = jobManager.enqueue({ title: `Uninstall ${names.join(", ")}`, steps })
        sendJson(req, res, 202, { job })
        return
      }

      if (req.method === "POST" && pathname === "/api/upgrade") {
        const body = await readJsonBody(req)
        let steps
        let title
        if (body.kind === "npm") {
          if (body.all) {
            title = "Upgrade all global npm packages"
            steps = [{ runner: "npm", label: "npm update -g", args: ["update", "-g"] }]
          } else {
            const names = assertValidNpmNames(body.packages)
            title = `Upgrade npm -g: ${names.join(", ")}`
            steps = [{ runner: "npm", label: title, args: ["install", "-g", ...names.map((n) => `${n}@latest`)] }]
          }
        } else if (body.all) {
          title = "Upgrade all outdated packages"
          steps = []
          const inv = await loadInventory(false).catch(() => null)
          const hasOutdatedBrew = inv
            ? inv.formulae.some((f) => f.outdated) || inv.casks.some((c) => c.outdated)
            : true
          const outdatedNpm = (inv?.npm?.packages || []).filter((p) => p.outdated).map((p) => p.name)
          if (hasOutdatedBrew || outdatedNpm.length === 0) {
            steps.push({ label: "Upgrade all formulae and casks", args: ["upgrade"] })
          }
          if (outdatedNpm.length > 0) {
            steps.push({
              runner: "npm",
              label: `Upgrade ${outdatedNpm.length} npm global package(s)`,
              args: ["install", "-g", ...outdatedNpm.map((n) => `${n}@latest`)],
            })
          }
        } else {
          const kind = body.kind === "cask" ? "cask" : "formula"
          const names = assertValidNames(body.packages, "package")
          title = `Upgrade ${names.join(", ")}`
          steps = [{ label: title, args: ["upgrade", kind === "cask" ? "--cask" : "--formula", ...names] }]
        }
        const job = jobManager.enqueue({ title, steps })
        sendJson(req, res, 202, { job })
        return
      }

      if (req.method === "POST" && pathname === "/api/update") {
        const job = jobManager.enqueue({
          title: "Update Homebrew metadata",
          steps: [{ label: "brew update", args: ["update"], envExtra: { HOMEBREW_NO_AUTO_UPDATE: "0" } }],
        })
        sendJson(req, res, 202, { job })
        return
      }

      if (req.method === "POST" && pathname === "/api/sync/apply") {
        const body = await readJsonBody(req)
        const taps = Array.isArray(body.taps) && body.taps.length ? assertValidNames(body.taps, "tap") : []
        const formulae = Array.isArray(body.formulae) && body.formulae.length ? assertValidNames(body.formulae, "package") : []
        const casks = Array.isArray(body.casks) && body.casks.length ? assertValidNames(body.casks, "package") : []
        const npm = Array.isArray(body.npm) && body.npm.length ? assertValidNpmNames(body.npm) : []

        const steps = []
        for (const t of taps) {
          steps.push({ label: `Tap ${t}`, args: ["tap", t] })
        }
        if (formulae.length > 0) {
          steps.push({ label: `Install ${formulae.length} formula(e)`, args: ["install", "--formula", ...formulae] })
        }
        if (casks.length > 0) {
          steps.push({ label: `Install ${casks.length} cask(s)`, args: ["install", "--cask", ...casks] })
        }
        if (npm.length > 0) {
          steps.push({ runner: "npm", label: `Install ${npm.length} npm global package(s)`, args: ["install", "-g", ...npm] })
        }
        if (steps.length === 0) {
          sendJson(req, res, 400, { error: "Nothing to sync" })
          return
        }
        const total = taps.length + formulae.length + casks.length + npm.length
        const job = jobManager.enqueue({
          title: `Sync ${total} package(s)`,
          steps,
        })
        sendJson(req, res, 202, { job })
        return
      }

      if (req.method === "GET" && pathname === "/api/services") {
        const result = await getServicesFn()
        const localPrefs = await getLocalPrefs()
        const hiddenSet = new Set(localPrefs?.hiddenServices || [])
        const allServices = Array.isArray(result.services) ? result.services : []
        const visible = allServices.filter((s) => !hiddenSet.has(s.name))
        const hiddenPresent = allServices.filter((s) => hiddenSet.has(s.name)).map((s) => s.name)
        sendJson(req, res, 200, { ...result, services: visible, hiddenServices: hiddenPresent })
        return
      }

      if (req.method === "POST" && pathname === "/api/services/action") {
        const body = await readJsonBody(req)
        const action = String(body.action || "").trim()
        if (!SERVICE_ACTIONS.has(action)) {
          sendJson(req, res, 400, { error: `Invalid service action: ${action}` })
          return
        }
        let steps
        let title
        if (action === "cleanup") {
          title = "brew services cleanup"
          steps = [{ label: "brew services cleanup", args: ["services", "cleanup"] }]
        } else if (action === "remove") {
          const [name] = assertValidNames([body.name], "package")
          title = body.uninstallFormula ? `Remove service & formula: ${name}` : `Remove service: ${name}`
          steps = [{ label: `brew services stop ${name}`, args: ["services", "stop", name] }]
          if (body.uninstallFormula) {
            steps.push({ label: `brew uninstall --formula ${name}`, args: ["uninstall", "--formula", name] })
          } else {
            // Keep formula installed, hide from Services list locally so it disappears immediately
            const prev = (await getLocalPrefs()) || { settings: null, schedule: null, hiddenServices: [] }
            const nextPrefs = {
              ...prev,
              hiddenServices: uniqueSorted([...(prev.hiddenServices || []), name], isValidPackageName),
            }
            cachedLocalPrefs = nextPrefs
            if (prefsPath) await saveLocalPrefs(nextPrefs, prefsPath)
          }
          steps.push({ label: "brew services cleanup", args: ["services", "cleanup"] })
        } else if (body.all) {
          if (action === "run") {
            sendJson(req, res, 400, { error: "Action 'run' does not support --all" })
            return
          }
          title = `brew services ${action} --all`
          steps = [{ label: title, args: ["services", action, "--all"] }]
        } else {
          const [name] = assertValidNames([body.name], "package")
          title = `brew services ${action} ${name}`
          steps = [{ label: title, args: ["services", action, name] }]
        }
        const job = jobManager.enqueue({ title, steps })
        sendJson(req, res, 202, { job })
        return
      }

      if (req.method === "GET" && pathname === "/api/config") {
        const result = await getConfigFn()
        sendJson(req, res, 200, result)
        return
      }

      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/doctor") {
        const result = await doctorFn()
        sendJson(req, res, 200, result)
        return
      }

      if (req.method === "POST" && pathname === "/api/autosync/check") {
        const body = await readJsonBody(req)
        const result = await runAutoInstallCheck(body.options ?? getInitialOptions())
        sendJson(req, res, result.triggered ? 202 : 200, result)
        return
      }

      sendJson(req, res, 404, { error: "Not found" })
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500
      sendJson(req, res, status, { error: String(err?.message || err) })
    }
  }

  const server = http.createServer(handler)
  return { server, handler, jobManager, scheduler, invalidateCache, runAutoInstallCheck, broadcastEvent }
}

/**
 * Bind to 127.0.0.1:<port> asynchronously without blocking plugin load.
 * During Magpie host restarts, the old host holds the port until the new host finishes
 * loading; retrying in the background avoids a startup deadlock and lets the new host
 * take over the port immediately once the old host exits.
 */
export function startListeningInBackground(server, port, { maxAttempts = 90 } = {}) {
  let attempts = 0
  let retryTimer = null
  let closed = false

  const tryListen = () => {
    if (closed || server.listening) return
    try {
      server.listen(port, "127.0.0.1")
    } catch {}
  }

  server.on("error", (err) => {
    if (closed) return
    if (err?.code === "EADDRINUSE" && attempts < maxAttempts) {
      attempts++
      const delay = attempts < 20 ? 250 : 1000
      retryTimer = setTimeout(() => {
        retryTimer = null
        tryListen()
      }, delay)
      retryTimer.unref?.()
      return
    }
    try {
      console.error(`[brew-sync] service error on 127.0.0.1:${port}: ${err?.message || err}`)
    } catch {}
  })

  server.once("close", () => {
    closed = true
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  })

  tryListen()
  server.unref?.()
  return () => {
    closed = true
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    try {
      server.closeIdleConnections?.()
      server.close()
    } catch {}
  }
}
