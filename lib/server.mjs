// Local HTTP service for the Magpie Brew Sync page plugin.
// Serves both the UI assets (with CSP frame-ancestors * wails: for macOS desktop WebView)
// and the JSON/SSE API for local Homebrew management and manifest diffing.

import { createHash, randomUUID } from "node:crypto"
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
import {
  AI_TASK_PRESETS,
  buildAiArgs,
  getAiInfo,
  getPresetById,
  normalizeAiConfig,
  normalizeAiTask,
  normalizeAiTasks,
} from "./opencode.mjs"
import { TaskScheduler } from "./scheduler.mjs"
import {
  defaultPrefsPath,
  defaultStatePath,
  failuresPathFor,
  forgetLastSeenItems,
  isBackedOff,
  loadAutoFailures,
  loadLastSeen,
  loadLocalPrefs,
  mergeLocalPrefs,
  nextLastSeen,
  saveAutoFailures,
  saveLastSeen,
  saveLocalPrefs,
} from "./state.mjs"
import {
  buildManifest,
  computeDiff,
  formatBrewfile,
  normalizeOptions,
  normalizeSchedule,
  normalizeSettings,
  parseBrewfile,
} from "./sync.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PAGE_DIR = path.resolve(__dirname, "../page")
const PKG_JSON_PATH = path.resolve(__dirname, "../package.json")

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
  getAiInfoFn = getAiInfo,
  jobs = null,
  getInitialOptions = () => ({}),
  statePath = defaultStatePath(),
  prefsPath = statePath === null ? null : defaultPrefsPath(),
} = {}) {
  let cachedInventory = null
  let cachedAt = 0
  let cachedAiInfo = null
  let cachedAiAt = 0
  let cachedUiVersion = null
  let cachedPluginVersion = null
  let cachedLocalPrefs = undefined
  let latestSyncedOptions = null
  const failuresPath = failuresPathFor(statePath)
  const eventClients = new Set()

  async function getPluginVersion() {
    if (cachedPluginVersion) return cachedPluginVersion
    try {
      const pkg = JSON.parse(await readFile(PKG_JSON_PATH, "utf8"))
      cachedPluginVersion = typeof pkg?.version === "string" ? pkg.version : ""
    } catch {
      cachedPluginVersion = ""
    }
    return cachedPluginVersion
  }

  async function getLocalPrefs() {
    if (cachedLocalPrefs !== undefined) return cachedLocalPrefs
    cachedLocalPrefs = prefsPath ? await loadLocalPrefs(prefsPath) : null
    return cachedLocalPrefs
  }

  function rememberSyncedOptions(rawOpts) {
    if (!rawOpts || typeof rawOpts !== "object") return
    if (!rawOpts.manifest && !rawOpts.ignore) return
    const prev = latestSyncedOptions ?? getInitialOptions() ?? {}
    latestSyncedOptions = {
      ...prev,
      ...(rawOpts.manifest ? { manifest: rawOpts.manifest } : {}),
      ...(rawOpts.ignore ? { ignore: rawOpts.ignore } : {}),
    }
  }

  async function resolveOptions(rawOpts) {
    const base = normalizeOptions(rawOpts ?? latestSyncedOptions ?? getInitialOptions())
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

  function closeEvents() {
    for (const client of [...eventClients]) {
      try {
        client.end()
      } catch {}
    }
    eventClients.clear()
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

  let lastSeenSyncInFlight = null
  async function syncLastSeen(rawOpts = null) {
    if (!statePath) return
    if (lastSeenSyncInFlight) return lastSeenSyncInFlight
    lastSeenSyncInFlight = (async () => {
      try {
        const opts = await resolveOptions(rawOpts)
        const inventory = await loadInventory(true)
        const localLists = inventoryToSyncLists(inventory, { leavesOnly: opts.settings.leavesOnly })
        const prevSeen = await loadLastSeen(statePath)
        const effectiveLocal = inventory?.npm?.listFailed
          ? { ...localLists, npm: prevSeen?.npm || [] }
          : localLists
        const updated = nextLastSeen(prevSeen, effectiveLocal, opts.manifest)
        await saveLastSeen(updated, statePath)
      } catch {
        // Non-fatal background snapshot refresh
      } finally {
        lastSeenSyncInFlight = null
      }
    })()
    return lastSeenSyncInFlight
  }

  const jobManager = jobs || new JobManager()
  const aiJobManager = jobs || new JobManager({
    onStart: (jobView) => {
      broadcastEvent("job-active", jobView)
    },
    onComplete: async (job) => {
      invalidateCache()
      if (statePath) {
        await syncLastSeen().catch(() => {})
      }
      broadcastEvent("job-done", job)
    },
  })
  const findJobManager = (id) => {
    if (jobManager.get(id)) return jobManager
    if (aiJobManager !== jobManager && aiJobManager.get(id)) return aiJobManager
    return null
  }
  const listAllJobs = () => {
    if (aiJobManager === jobManager) return jobManager.list()
    return [...jobManager.list(), ...aiJobManager.list()]
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
  }
  const prevOnStart = jobManager.onStart
  const prevOnComplete = jobManager.onComplete
  jobManager.onStart = (jobView) => {
    try { prevOnStart?.(jobView) } catch {}
    broadcastEvent("job-active", jobView)
  }
  jobManager.onComplete = async (job) => {
    try { await prevOnComplete?.(job) } catch {}
    invalidateCache()
    if (failuresPath && ((job?.succeededKeys?.length || 0) > 0 || (job?.failedKeys?.length || 0) > 0)) {
      const failures = await loadAutoFailures(failuresPath)
      const now = new Date().toISOString()
      for (const k of job.succeededKeys || []) delete failures[k]
      for (const k of job.failedKeys || []) {
        failures[k] = { at: now, count: (failures[k]?.count || 0) + 1 }
      }
      await saveAutoFailures(failures, failuresPath)
    }
    if (statePath && job?.status === "succeeded" && job?.meta?.forgetLastSeen) {
      const { kind, names } = job.meta.forgetLastSeen
      const prevSeen = await loadLastSeen(statePath)
      await saveLastSeen(forgetLastSeenItems(prevSeen, kind, names), statePath)
    }
    if (statePath && !jobManager.isBusy()) {
      await syncLastSeen()
    }
    const view = jobManager.get(job?.id)
    if (view) broadcastEvent("job-done", { ...view, status: job.status, endedAt: job.endedAt })
  }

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

  async function computeLocalDiff(inventory, opts, { persistSeen = true } = {}) {
    const localLists = inventoryToSyncLists(inventory, { leavesOnly: opts.settings.leavesOnly })
    const prevSeen = statePath ? await loadLastSeen(statePath) : null
    // Guard against transient `npm list -g` timeout/failure wiping all global npm packages
    const diffOpts = inventory?.npm?.listFailed
      ? { ...opts, settings: { ...opts.settings, includeNpm: false } }
      : opts
    const diff = computeDiff(localLists, diffOpts, prevSeen)
    // Never overwrite last-seen.json with half-installed/half-uninstalled inventory while a job is running
    if (statePath && persistSeen && !jobManager.isBusy()) {
      const effectiveLocal = inventory?.npm?.listFailed
        ? { ...localLists, npm: prevSeen?.npm || [] }
        : localLists
      const updated = nextLastSeen(prevSeen, effectiveLocal, opts.manifest)
      await saveLastSeen(updated, statePath)
    }
    return { localLists, diff, diffOpts }
  }

  async function runAutoInstallCheck(rawOpts, { manual = false } = {}) {
    rememberSyncedOptions(rawOpts)
    const opts = await resolveOptions(rawOpts)
    const doInstall = Boolean(opts.settings.autoInstallMissing)
    const doUninstall = Boolean(opts.settings.autoUninstallRemoved)
    if (!doInstall && !doUninstall) {
      return { triggered: false, reason: "disabled" }
    }
    if (jobManager.isBusy()) {
      return { triggered: false, reason: "busy" }
    }
    const inventory = await loadInventory(true)
    const hasBrew = Boolean(inventory?.env?.installed)
    const hasNpm = Boolean(inventory?.npm?.installed)
    if (!hasBrew && !hasNpm) {
      return { triggered: false, reason: "nothing_installed" }
    }
    const { diff } = await computeLocalDiff(inventory, opts)
    const failures = (!manual && failuresPath) ? await loadAutoFailures(failuresPath) : {}
    const nowMs = Date.now()
    const allowKey = (key) => manual || !isBackedOff(failures, key, nowMs)

    const rawTaps = (doInstall && hasBrew) ? diff.taps.missing : []
    const rawFormulae = (doInstall && hasBrew) ? diff.formulae.missing : []
    const rawCasks = (doInstall && hasBrew) ? diff.casks.missing : []
    const rawNpm = (doInstall && hasNpm && !inventory?.npm?.listFailed) ? diff.npm.missing : []

    const rawRemFormulae = (doUninstall && hasBrew) ? diff.formulae.removedRemotely : []
    const rawRemCasks = (doUninstall && hasBrew) ? diff.casks.removedRemotely : []
    const rawRemTaps = (doUninstall && hasBrew) ? diff.taps.removedRemotely : []
    const rawRemNpm = (doUninstall && hasNpm && !inventory?.npm?.listFailed) ? diff.npm.removedRemotely : []

    const rawTotal =
      rawTaps.length + rawFormulae.length + rawCasks.length + rawNpm.length
      + rawRemTaps.length + rawRemFormulae.length + rawRemCasks.length + rawRemNpm.length
    if (rawTotal === 0) {
      return { triggered: false, reason: "in_sync" }
    }

    const taps = rawTaps.filter((t) => allowKey(`install:tap:${t}`))
    const formulae = rawFormulae.filter((f) => allowKey(`install:formula:${f}`))
    const casks = rawCasks.filter((c) => allowKey(`install:cask:${c}`))
    const npm = rawNpm.filter((p) => allowKey(`install:npm:${p}`))
    const remFormulae = rawRemFormulae.filter((f) => allowKey(`uninstall:formula:${f}`))
    const remCasks = rawRemCasks.filter((c) => allowKey(`uninstall:cask:${c}`))
    const remTaps = rawRemTaps.filter((t) => allowKey(`uninstall:tap:${t}`))
    const remNpm = rawRemNpm.filter((p) => allowKey(`uninstall:npm:${p}`))

    const installTotal = taps.length + formulae.length + casks.length + npm.length
    const uninstallTotal = remTaps.length + remFormulae.length + remCasks.length + remNpm.length
    if (installTotal === 0 && uninstallTotal === 0) {
      return { triggered: false, reason: "backed_off" }
    }
    const steps = []
    for (const t of taps) {
      steps.push({ label: `Tap ${t}`, args: ["tap", t], itemKey: `install:tap:${t}`, continueOnError: true })
    }
    if (formulae.length > 0 && formulae.length <= 8) {
      for (const f of formulae) {
        steps.push({ label: `Install formula ${f}`, args: ["install", "--formula", f], itemKey: `install:formula:${f}`, continueOnError: true })
      }
    } else if (formulae.length > 8) {
      steps.push({ label: `Install ${formulae.length} formula(e)`, args: ["install", "--formula", ...formulae], continueOnError: true })
    }
    for (const c of casks) {
      steps.push({ label: `Install cask ${c}`, args: ["install", "--cask", c], itemKey: `install:cask:${c}`, continueOnError: true })
    }
    if (npm.length > 0 && npm.length <= 8) {
      for (const p of npm) {
        steps.push({ runner: "npm", label: `Install npm -g ${p}`, args: ["install", "-g", p], itemKey: `install:npm:${p}`, continueOnError: true })
      }
    } else if (npm.length > 8) {
      steps.push({ runner: "npm", label: `Install ${npm.length} npm global package(s)`, args: ["install", "-g", ...npm], continueOnError: true })
    }
    for (const f of remFormulae) {
      steps.push({ label: `Uninstall removed formula ${f}`, args: ["uninstall", "--formula", f], itemKey: `uninstall:formula:${f}`, continueOnError: true })
    }
    for (const c of remCasks) {
      steps.push({ label: `Uninstall removed cask ${c}`, args: ["uninstall", "--cask", c], itemKey: `uninstall:cask:${c}`, continueOnError: true })
    }
    for (const t of remTaps) {
      steps.push({ label: `Untap ${t}`, args: ["untap", t], itemKey: `uninstall:tap:${t}`, continueOnError: true })
    }
    for (const p of remNpm) {
      steps.push({ runner: "npm", label: `Uninstall removed npm -g ${p}`, args: ["uninstall", "-g", p], itemKey: `uninstall:npm:${p}`, continueOnError: true })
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
      syncMissing: ({ manual = false } = {}) => runAutoInstallCheck(null, { manual }),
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

  function enqueueAiTask(task, { continueSession = false, sessionId = "", titleOverride = "" } = {}) {
    const built = buildAiArgs({
      provider: task.provider || "opencode",
      prompt: task.prompt,
      model: task.model || "",
      agent: task.agent || "",
      title: titleOverride || `AI: ${task.name || task.id}`,
      autoApprove: task.autoApprove !== false,
      archived: Boolean(task.archived),
      sessionId,
      continueSession,
    })
    const label = `${built.provider}${task.agent && built.provider === "opencode" ? ` [${task.agent}]` : ""}`
    return aiJobManager.enqueue({
      title: titleOverride || `AI: ${task.name || task.id}`,
      steps: [{ runner: "ai", provider: built.provider, label, args: built.args }],
    })
  }

  function syncAiTasksToScheduler(aiTasks, { startTimers = process.env.MAGPIE_BREW_NO_AUTO_INSTALL !== "1" } = {}) {
    const clean = normalizeAiTasks(aiTasks)
    scheduler.configureDynamicTasks(
      clean.map((t) => ({
        id: t.id,
        name: t.name,
        provider: t.provider,
        agent: t.agent,
        intervalHours: t.intervalHours,
        run: async () => {
          const job = enqueueAiTask(t, { titleOverride: `Scheduled AI: ${t.name}` })
          return { triggered: true, job }
        },
      })),
      { startTimers }
    )
  }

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
          pluginVersion: await getPluginVersion(),
          uiVersion: await getUiVersion(),
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname().replace(/\.local$/, ""),
        })
        return
      }

      if (req.method === "GET" && pathname === "/api/events") {
        const [pluginVersion, uiVersion] = await Promise.all([getPluginVersion(), getUiVersion()])
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          ...corsHeaders(req),
        })
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, pluginVersion, uiVersion })}\n\n`)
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
        const prev = (await getLocalPrefs()) || { settings: null, schedule: null, ai: null, aiTasks: [] }
        const nextPrefs = {
          settings: body.settings && typeof body.settings === "object"
            ? normalizeSettings(body.settings)
            : prev.settings,
          schedule: body.schedule && typeof body.schedule === "object"
            ? normalizeSchedule(body.schedule)
            : prev.schedule,
          ai: body.ai && typeof body.ai === "object"
            ? normalizeAiConfig(body.ai)
            : prev.ai,
          aiTasks: Array.isArray(body.aiTasks)
            ? normalizeAiTasks(body.aiTasks)
            : (prev.aiTasks || []),
        }
        cachedLocalPrefs = nextPrefs
        if (prefsPath) {
          await saveLocalPrefs(nextPrefs, prefsPath)
        }
        if (nextPrefs.schedule) {
          scheduler.configure(nextPrefs.schedule, { startTimers: process.env.MAGPIE_BREW_NO_AUTO_INSTALL !== "1" })
        }
        if (Array.isArray(body.aiTasks)) {
          syncAiTasksToScheduler(nextPrefs.aiTasks)
        }
        const merged = await resolveOptions()
        sendJson(req, res, 200, {
          settings: merged.settings,
          schedule: merged.schedule,
          ai: merged.ai,
          aiTasks: merged.aiTasks,
          scheduleStatus: scheduler.status(),
        })
        return
      }

      if (req.method === "POST" && pathname === "/api/diff") {
        const body = await readJsonBody(req)
        const force = Boolean(body.refresh)
        rememberSyncedOptions(body.options)
        const opts = await resolveOptions(body.options)
        const inventory = await loadInventory(force)
        const { localLists, diff } = await computeLocalDiff(inventory, opts)
        sendJson(req, res, 200, {
          inventory,
          localLists,
          diff,
          options: opts,
          busy: jobManager.isBusy(),
          pluginVersion: await getPluginVersion(),
          uiVersion: await getUiVersion(),
        })
        return
      }

      if (req.method === "POST" && pathname === "/api/manifest/build") {
        const body = await readJsonBody(req)
        const mode = body.mode === "merge" ? "merge" : body.mode === "sync" ? "sync" : "replace"
        const opts = await resolveOptions(body.options)
        const inventory = await loadInventory(Boolean(body.refresh))
        const { localLists, diff, diffOpts } = await computeLocalDiff(inventory, opts)
        const manifest = buildManifest(localLists, diffOpts, {
          mode,
          host: inventory.env?.hostname || os.hostname().replace(/\.local$/, ""),
          removedLocally: mode === "sync" ? {
            taps: diff.taps.removedLocally,
            formulae: diff.formulae.removedLocally,
            casks: diff.casks.removedLocally,
            npm: diff.npm.removedLocally,
          } : null,
          removedRemotely: (mode === "sync" || mode === "merge") ? {
            taps: diff.taps.removedRemotely,
            formulae: diff.formulae.removedRemotely,
            casks: diff.casks.removedRemotely,
            npm: diff.npm.removedRemotely,
          } : null,
        })
        if (statePath) {
          const prevSeen = await loadLastSeen(statePath)
          const effectiveLocal = inventory?.npm?.listFailed
            ? { ...localLists, npm: prevSeen?.npm || [] }
            : localLists
          await saveLastSeen(nextLastSeen(prevSeen, effectiveLocal, manifest), statePath)
        }
        sendJson(req, res, 200, { manifest })
        return
      }

      if (req.method === "POST" && pathname === "/api/brewfile/export") {
        const body = await readJsonBody(req)
        const fallback = (latestSyncedOptions ?? getInitialOptions())?.manifest
        const brewfile = formatBrewfile(body.manifest || fallback)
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
        sendJson(req, res, 200, { jobs: listAllJobs() })
        return
      }

      const jobStreamMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)\/stream$/.exec(pathname)
      if (req.method === "GET" && jobStreamMatch) {
        const id = jobStreamMatch[1]
        const mgr = findJobManager(id)
        const job = mgr ? mgr.get(id) : null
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
        const unsubscribe = mgr.subscribe(id, (event, payload) => {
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
        const id = jobCancelMatch[1]
        const mgr = findJobManager(id)
        const ok = mgr ? mgr.cancel(id) : false
        sendJson(req, res, ok ? 200 : 404, { ok })
        return
      }

      const jobGetMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)$/.exec(pathname)
      if (req.method === "GET" && jobGetMatch) {
        const id = jobGetMatch[1]
        const mgr = findJobManager(id)
        const job = mgr ? mgr.get(id) : null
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
        const keepInManifest = Boolean(body.keepInManifest)
        if (body.kind === "npm") {
          const names = assertValidNpmNames(body.packages)
          const job = jobManager.enqueue({
            title: `npm uninstall -g ${names.join(", ")}`,
            steps: [{ runner: "npm", label: `npm uninstall -g ${names.join(", ")}`, args: ["uninstall", "-g", ...names] }],
            meta: keepInManifest ? { forgetLastSeen: { kind: "npm", names } } : null,
          })
          sendJson(req, res, 202, { job })
          return
        }
        const kind = body.kind === "cask" ? "cask" : body.kind === "tap" ? "tap" : "formula"
        const names = assertValidNames(body.packages, kind === "tap" ? "tap" : "package")
        const steps = kind === "tap"
          ? names.map((t) => ({ label: `Untap ${t}`, args: ["untap", t] }))
          : [{ label: `Uninstall ${kind}: ${names.join(", ")}`, args: ["uninstall", kind === "cask" ? "--cask" : "--formula", ...names] }]
        const job = jobManager.enqueue({
          title: `Uninstall ${names.join(", ")}`,
          steps,
          meta: keepInManifest ? { forgetLastSeen: { kind, names } } : null,
        })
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
          const brewInstalled = inv ? Boolean(inv.env?.installed) : true
          const hasOutdatedBrew = inv
            ? inv.formulae.some((f) => f.outdated) || inv.casks.some((c) => c.outdated)
            : true
          const outdatedNpm = (inv?.npm?.packages || []).filter((p) => p.outdated).map((p) => p.name)
          if (brewInstalled && (hasOutdatedBrew || outdatedNpm.length === 0)) {
            steps.push({ label: "Upgrade all formulae and casks", args: ["upgrade"], continueOnError: outdatedNpm.length > 0 })
          }
          if (outdatedNpm.length > 0) {
            steps.push({
              runner: "npm",
              label: `Upgrade ${outdatedNpm.length} npm global package(s)`,
              args: ["install", "-g", ...outdatedNpm.map((n) => `${n}@latest`)],
            })
          }
          if (steps.length === 0) {
            sendJson(req, res, 400, { error: "Nothing to upgrade" })
            return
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
          steps.push({ label: `Tap ${t}`, args: ["tap", t], continueOnError: true })
        }
        if (formulae.length > 0) {
          steps.push({ label: `Install ${formulae.length} formula(e)`, args: ["install", "--formula", ...formulae], continueOnError: true })
        }
        for (const c of casks) {
          steps.push({ label: `Install cask ${c}`, args: ["install", "--cask", c], continueOnError: true })
        }
        if (npm.length > 0 && npm.length <= 8) {
          for (const p of npm) {
            steps.push({ runner: "npm", label: `Install npm -g ${p}`, args: ["install", "-g", p], continueOnError: true })
          }
        } else if (npm.length > 8) {
          steps.push({ runner: "npm", label: `Install ${npm.length} npm global package(s)`, args: ["install", "-g", ...npm], continueOnError: true })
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
        sendJson(req, res, 200, result)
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

      if (req.method === "GET" && pathname === "/api/ai/status") {
        const force = url.searchParams.get("refresh") === "1"
        const now = Date.now()
        if (force || !cachedAiInfo || now - cachedAiAt > 30_000) {
          cachedAiInfo = await getAiInfoFn()
          cachedAiAt = Date.now()
        }
        const opts = await resolveOptions()
        sendJson(req, res, 200, {
          ...cachedAiInfo,
          presets: AI_TASK_PRESETS,
          config: opts.ai,
          tasks: opts.aiTasks || [],
        })
        return
      }

      if (req.method === "POST" && pathname === "/api/ai/tasks") {
        const body = await readJsonBody(req)
        const prev = (await getLocalPrefs()) || { settings: null, schedule: null, ai: null, aiTasks: [] }
        const opts = await resolveOptions()
        const savedAi = opts.ai || normalizeAiConfig({})
        const id = typeof body.id === "string" && body.id.trim()
          ? body.id.trim()
          : `ai-${randomUUID().slice(0, 8)}`
        const task = normalizeAiTask({
          id,
          name: body.name,
          prompt: body.prompt,
          provider: body.provider || savedAi.provider || "opencode",
          agent: body.agent !== undefined ? body.agent : savedAi.agent,
          model: body.model !== undefined ? body.model : savedAi.model,
          autoApprove: body.autoApprove !== undefined ? body.autoApprove : savedAi.autoApprove,
          archived: body.archived !== undefined ? body.archived : savedAi.archived,
          intervalHours: body.intervalHours ?? 0,
        })
        if (!task) {
          sendJson(req, res, 400, { error: "AI task requires a valid name and non-empty prompt" })
          return
        }
        const list = [...(prev.aiTasks || opts.aiTasks || [])]
        const idx = list.findIndex((t) => t.id === task.id)
        if (idx >= 0) list[idx] = task
        else list.push(task)
        const nextPrefs = { ...prev, aiTasks: normalizeAiTasks(list) }
        cachedLocalPrefs = nextPrefs
        if (prefsPath) await saveLocalPrefs(nextPrefs, prefsPath)
        syncAiTasksToScheduler(nextPrefs.aiTasks)
        sendJson(req, res, 200, { task, tasks: nextPrefs.aiTasks, scheduleStatus: scheduler.status() })
        return
      }

      const aiTaskSchedMatch = /^\/api\/ai\/tasks\/(ai-[A-Za-z0-9_-]+)\/schedule$/.exec(pathname)
      if (req.method === "POST" && aiTaskSchedMatch) {
        const taskId = aiTaskSchedMatch[1]
        const body = await readJsonBody(req)
        const prev = (await getLocalPrefs()) || { settings: null, schedule: null, ai: null, aiTasks: [] }
        const opts = await resolveOptions()
        const list = [...(prev.aiTasks || opts.aiTasks || [])]
        const idx = list.findIndex((t) => t.id === taskId)
        if (idx < 0) {
          sendJson(req, res, 404, { error: "AI task not found" })
          return
        }
        const updated = normalizeAiTask({ ...list[idx], intervalHours: body.intervalHours ?? 0 })
        list[idx] = updated
        const nextPrefs = { ...prev, aiTasks: normalizeAiTasks(list) }
        cachedLocalPrefs = nextPrefs
        if (prefsPath) await saveLocalPrefs(nextPrefs, prefsPath)
        syncAiTasksToScheduler(nextPrefs.aiTasks)
        sendJson(req, res, 200, { task: updated, tasks: nextPrefs.aiTasks, scheduleStatus: scheduler.status() })
        return
      }

      const aiTaskDeleteMatch = /^\/api\/ai\/tasks\/(ai-[A-Za-z0-9_-]+)\/delete$/.exec(pathname)
      if (req.method === "POST" && aiTaskDeleteMatch) {
        const taskId = aiTaskDeleteMatch[1]
        const prev = (await getLocalPrefs()) || { settings: null, schedule: null, ai: null, aiTasks: [] }
        const opts = await resolveOptions()
        const list = (prev.aiTasks || opts.aiTasks || []).filter((t) => t.id !== taskId)
        const nextPrefs = { ...prev, aiTasks: normalizeAiTasks(list) }
        cachedLocalPrefs = nextPrefs
        if (prefsPath) await saveLocalPrefs(nextPrefs, prefsPath)
        syncAiTasksToScheduler(nextPrefs.aiTasks)
        sendJson(req, res, 200, { ok: true, tasks: nextPrefs.aiTasks, scheduleStatus: scheduler.status() })
        return
      }

      if (req.method === "POST" && pathname === "/api/ai/run") {
        const body = await readJsonBody(req)
        const opts = await resolveOptions()
        const savedAi = opts.ai || normalizeAiConfig({})
        const preset = body.presetId ? getPresetById(body.presetId) : null
        const prompt = typeof body.prompt === "string" && body.prompt.trim()
          ? body.prompt.trim()
          : (preset ? preset.prompt : "")
        if (!prompt) {
          sendJson(req, res, 400, { error: "AI task prompt cannot be empty" })
          return
        }
        const provider = body.provider || savedAi.provider || "opencode"
        const agent = body.agent !== undefined ? String(body.agent || "").trim() : savedAi.agent
        const model = body.model !== undefined ? String(body.model || "").trim() : savedAi.model
        const autoApprove = body.autoApprove !== undefined ? Boolean(body.autoApprove) : savedAi.autoApprove
        const archived = body.archived !== undefined ? Boolean(body.archived) : savedAi.archived
        const continueSession = Boolean(body.continueSession)
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : ""
        const title = typeof body.title === "string" && body.title.trim()
          ? body.title.trim()
          : (preset ? `AI: ${preset.id}` : `AI (${provider}${agent ? ` / ${agent}` : ""})`)

        const built = buildAiArgs({
          provider,
          prompt,
          model,
          agent,
          title,
          autoApprove,
          archived,
          sessionId,
          continueSession,
        })
        const label = `${built.provider}${agent && built.provider === "opencode" ? ` [${agent}]` : ""}`
        const job = aiJobManager.enqueue({
          title,
          steps: [{ runner: "ai", provider: built.provider, label, args: built.args }],
        })
        sendJson(req, res, 202, { job, provider: built.provider, agent })
        return
      }

      if (req.method === "POST" && pathname === "/api/autosync/check") {
        const body = await readJsonBody(req)
        const result = await runAutoInstallCheck(body.options ?? null, { manual: Boolean(body.manual) })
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
  return { server, handler, jobManager, scheduler, invalidateCache, syncLastSeen, runAutoInstallCheck, broadcastEvent, closeEvents, syncAiTasksToScheduler }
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
      server.closeAllConnections?.()
      server.close()
    } catch {}
  }
}
