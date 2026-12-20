// Local HTTP service for the Magpie Brew Sync page plugin.
// Serves both the UI assets (with CSP frame-ancestors * wails: for macOS desktop WebView)
// and the JSON/SSE API for local Homebrew management and manifest diffing.

import { readFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  assertValidNames,
  getLocalInventory,
  inventoryToSyncLists,
  searchPackages,
} from "./brew.mjs"
import { JobManager } from "./jobs.mjs"
import {
  buildManifest,
  computeDiff,
  formatBrewfile,
  normalizeOptions,
  parseBrewfile,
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
  searchFn = searchPackages,
  jobs = null,
  getInitialOptions = () => ({}),
} = {}) {
  let cachedInventory = null
  let cachedAt = 0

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

  async function runAutoInstallCheck(rawOpts) {
    const opts = normalizeOptions(rawOpts ?? getInitialOptions())
    if (!opts.settings.autoInstallMissing) {
      return { triggered: false, reason: "disabled" }
    }
    if (jobManager.running || jobManager.queue.length > 0) {
      return { triggered: false, reason: "busy" }
    }
    const inventory = await loadInventory(true)
    if (!inventory?.env?.installed) {
      return { triggered: false, reason: "brew_not_installed" }
    }
    const localLists = inventoryToSyncLists(inventory, { leavesOnly: opts.settings.leavesOnly })
    const diff = computeDiff(localLists, opts)
    const taps = diff.taps.missing
    const formulae = diff.formulae.missing
    const casks = diff.casks.missing
    const total = taps.length + formulae.length + casks.length
    if (total === 0) {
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
    const job = jobManager.enqueue({
      title: `Auto-install ${total} missing Homebrew item(s)`,
      steps,
    })
    return { triggered: true, job, plan: { taps, formulae, casks } }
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
        const content = await readFile(path.join(PAGE_DIR, entry.file))
        const headers = {
          "Content-Type": entry.type,
          "Cache-Control": "no-store",
        }
        if (entry.type.startsWith("text/html")) {
          // Crucial for macOS/Linux Wails desktop WebView (wails://localhost) and magpie web
          headers["Content-Security-Policy"] = "frame-ancestors * wails:"
        }
        res.writeHead(200, headers)
        res.end(content)
        return
      }

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(req, res, 200, {
          ok: true,
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname().replace(/\.local$/, ""),
        })
        return
      }

      if (req.method === "GET" && pathname === "/api/inventory") {
        const force = url.searchParams.get("refresh") === "1"
        const inventory = await loadInventory(force)
        sendJson(req, res, 200, inventory)
        return
      }

      if (req.method === "POST" && pathname === "/api/diff") {
        const body = await readJsonBody(req)
        const force = Boolean(body.refresh)
        const opts = normalizeOptions(body.options ?? getInitialOptions())
        const inventory = await loadInventory(force)
        const localLists = inventoryToSyncLists(inventory, { leavesOnly: opts.settings.leavesOnly })
        const diff = computeDiff(localLists, opts)
        sendJson(req, res, 200, { inventory, localLists, diff, options: opts })
        return
      }

      if (req.method === "POST" && pathname === "/api/manifest/build") {
        const body = await readJsonBody(req)
        const mode = body.mode === "merge" ? "merge" : "replace"
        const opts = normalizeOptions(body.options ?? getInitialOptions())
        const inventory = await loadInventory(Boolean(body.refresh))
        const localLists = inventoryToSyncLists(inventory, { leavesOnly: opts.settings.leavesOnly })
        const manifest = buildManifest(localLists, opts, {
          mode,
          host: inventory.env?.hostname || os.hostname().replace(/\.local$/, ""),
        })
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
        const results = await searchFn(q)
        sendJson(req, res, 200, results)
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
        if (body.all) {
          title = "Upgrade all outdated packages"
          steps = [{ label: "Upgrade all formulae and casks", args: ["upgrade"] }]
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
        if (steps.length === 0) {
          sendJson(req, res, 400, { error: "Nothing to sync" })
          return
        }
        const total = taps.length + formulae.length + casks.length
        const job = jobManager.enqueue({
          title: `Sync ${total} Homebrew item(s)`,
          steps,
        })
        sendJson(req, res, 202, { job })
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
  return { server, handler, jobManager, invalidateCache, runAutoInstallCheck }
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
