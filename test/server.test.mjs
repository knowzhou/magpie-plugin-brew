import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import test from "node:test"
import { JobManager } from "../lib/jobs.mjs"
import { createBrewServer } from "../lib/server.mjs"

function createFakeSpawn() {
  const calls = []
  const spawnFn = (args) => {
    calls.push(args)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => {
      child.killed = true
      child.emit("close", 143)
    }
    queueMicrotask(() => {
      child.stdout.write(`ran: brew ${args.join(" ")}\n`)
      child.stdout.end()
      child.stderr.end()
      child.emit("close", 0)
    })
    return child
  }
  return { spawnFn, calls }
}

async function invoke(handler, { method = "GET", url = "/", headers = { host: "127.0.0.1:3488" }, body = null } = {}) {
  const req = new PassThrough()
  req.method = method
  req.url = url
  req.headers = headers
  if (body !== null) {
    req.end(typeof body === "string" ? body : JSON.stringify(body))
  } else {
    req.end()
  }

  let status = 200
  let resHeaders = {}
  const chunks = []
  let endedResolve
  const ended = new Promise((r) => { endedResolve = r })

  const res = {
    writeHead(code, hdrs = {}) {
      status = code
      for (const [k, v] of Object.entries(hdrs)) {
        resHeaders[k.toLowerCase()] = String(v)
      }
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      endedResolve()
    },
  }

  await handler(req, res)
  await ended
  const text = Buffer.concat(chunks).toString("utf8")
  return {
    status,
    headers: resHeaders,
    text,
    json: () => JSON.parse(text),
  }
}

test("HTTP service serves UI with macOS Wails frame-ancestors CSP and JSON/SSE endpoints", async () => {
  const { spawnFn, calls } = createFakeSpawn()
  const { spawnFn: spawnNpmFn, calls: npmCalls } = createFakeSpawn()
  const jobs = new JobManager({ spawnFn, spawnNpmFn })
  const fakeInventory = {
    env: { platform: "darwin", arch: "arm64", hostname: "Test-Mac", installed: true, version: "7.0.0", prefix: "/opt/homebrew" },
    npm: { installed: true, version: "12.0.0", packages: [{ name: "agy-byom", version: "1.5.11", kind: "npm" }] },
    taps: ["homebrew/services"],
    formulae: [
      { name: "git", shortName: "git", tap: "homebrew/core", desc: "Git VCS", version: "2.48.0", latestVersion: "2.48.0", outdated: false, installedOnRequest: true, isLeaf: true, kind: "formula" },
    ],
    casks: [
      { name: "raycast", shortName: "raycast", displayName: "Raycast", tap: "homebrew/cask", desc: "Launcher", version: "1.90.0", latestVersion: "1.90.0", outdated: false, kind: "cask" },
    ],
    leaves: ["git"],
    summary: { taps: 1, formulae: 1, leaves: 1, casks: 1, npm: 1, outdated: 0 },
  }

  const { handler } = createBrewServer({
    getInventoryFn: async () => fakeInventory,
    getServicesFn: async () => ({
      supported: true,
      services: [{ name: "redis", status: "started", user: "alice", file: "/opt/homebrew/opt/redis/sh.brew.redis.plist", exitCode: 0 }],
    }),
    doctorFn: async () => ({
      healthy: true,
      exitCode: 0,
      warnings: [],
      raw: "Your system is ready to brew.",
      checkedAt: "2026-12-21T00:00:00Z",
    }),
    getConfigFn: async () => ({
      installed: true,
      homebrew: [{ key: "HOMEBREW_VERSION", value: "7.0.21" }],
      system: [{ key: "macOS", value: "27.3-arm64" }],
      raw: "HOMEBREW_VERSION: 7.0.21\nmacOS: 27.3-arm64",
      checkedAt: "2026-12-21T00:00:00Z",
    }),
    searchFn: async (q) => ({ formulae: [`${q}-cli`], casks: [`${q}-app`] }),
    searchNpmFn: async (q) => [{ name: `${q}-pkg`, version: "1.0.0", desc: "npm pkg" }],
    jobs,
    statePath: null,
  })

  // 1. UI HTML and compact Panel HTML both have CSP frame-ancestors * wails:
  const uiRes = await invoke(handler, { method: "GET", url: "/" })
  assert.equal(uiRes.status, 200)
  assert.match(uiRes.headers["content-security-policy"] || "", /frame-ancestors \* wails:/)

  const panelRes = await invoke(handler, { method: "GET", url: "/panel.html" })
  assert.equal(panelRes.status, 200)
  assert.match(panelRes.headers["content-security-policy"] || "", /frame-ancestors \* wails:/)

  // 2. DNS rebinding protection rejects non-loopback Host
  const badHost = await invoke(handler, { method: "GET", url: "/api/health", headers: { host: "evil.example.com" } })
  assert.equal(badHost.status, 403)

  // 2b. Sandboxed iframe CORS preflight (Origin: null) is allowed; external origins are rejected
  const preflight = await invoke(handler, {
    method: "OPTIONS",
    url: "/api/diff",
    headers: { host: "127.0.0.1:3488", origin: "null" },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers["access-control-allow-origin"], "*")

  const evilPreflight = await invoke(handler, {
    method: "OPTIONS",
    url: "/api/diff",
    headers: { host: "127.0.0.1:3488", origin: "https://evil.example.com" },
  })
  assert.equal(evilPreflight.status, 403)

  // 3. Diff API (with Origin: null as sent by WebKit inside sandbox="allow-scripts")
  const diffRes = await invoke(handler, {
    method: "POST",
    url: "/api/diff",
    headers: { host: "127.0.0.1:3488", origin: "null" },
    body: {
      options: {
        manifest: { taps: ["homebrew/services"], formulae: ["git", "ripgrep"], casks: ["raycast", "wezterm"] },
      },
    },
  })
  assert.equal(diffRes.status, 200)
  assert.equal(diffRes.headers["access-control-allow-origin"], "*")
  const diffJson = diffRes.json()
  assert.deepEqual(diffJson.diff.formulae.missing, ["ripgrep"])
  assert.deepEqual(diffJson.diff.casks.missing, ["wezterm"])

  // 4. Sync apply triggers streaming job & SSE stream completes
  const applyRes = await invoke(handler, {
    method: "POST",
    url: "/api/sync/apply",
    body: { taps: ["extra/tap"], formulae: ["ripgrep"], casks: ["wezterm"] },
  })
  assert.equal(applyRes.status, 202)
  const { job } = applyRes.json()
  assert.ok(job.id)

  const streamRes = await invoke(handler, { method: "GET", url: `/api/jobs/${job.id}/stream` })
  assert.equal(streamRes.status, 200)
  assert.match(streamRes.headers["content-type"] || "", /text\/event-stream/)
  assert.match(streamRes.text, /event: done/)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0], ["tap", "extra/tap"])
  assert.deepEqual(calls[1], ["install", "--formula", "ripgrep"])
  assert.deepEqual(calls[2], ["install", "--cask", "wezterm"])

  // 5. Auto-install check skips when disabled and enqueues missing items when enabled (default)
  const autoOff = await invoke(handler, {
    method: "POST",
    url: "/api/autosync/check",
    body: {
      options: {
        settings: { autoInstallMissing: false, autoUninstallRemoved: false },
        manifest: { formulae: ["ripgrep"], casks: ["wezterm"] },
      },
    },
  })
  assert.equal(autoOff.status, 200)
  assert.equal(autoOff.json().triggered, false)
  assert.equal(autoOff.json().reason, "disabled")

  const autoOn = await invoke(handler, {
    method: "POST",
    url: "/api/autosync/check",
    body: {
      options: {
        manifest: {
          formulae: ["git", "fd"],
          casks: ["raycast", "orbstack"],
          npm: ["tsx"],
          deleted: { npm: { "agy-byom": "2026-12-21T00:00:00.000Z" } },
        },
      },
    },
  })
  assert.equal(autoOn.status, 202)
  const autoJson = autoOn.json()
  assert.equal(autoJson.triggered, true)
  assert.deepEqual(autoJson.plan, {
    taps: [],
    formulae: ["fd"],
    casks: ["orbstack"],
    npm: ["tsx"],
    remove: { taps: [], formulae: [], casks: [], npm: ["agy-byom"] },
  })

  // 6. Schedule API lists tasks and triggers npmUpgrade on demand
  const schedRes = await invoke(handler, { method: "GET", url: "/api/schedule" })
  assert.equal(schedRes.status, 200)
  assert.equal(schedRes.json().tasks.length, 4)

  const runSched = await invoke(handler, { method: "POST", url: "/api/schedule/run", body: { task: "npmUpgrade" } })
  assert.equal(runSched.status, 202)
  assert.equal(runSched.json().triggered, true)
  const npmStream = await invoke(handler, { method: "GET", url: `/api/jobs/${runSched.json().job.id}/stream` })
  assert.match(npmStream.text, /event: done/)
  assert.ok(npmCalls.some((a) => a.join(" ") === "update -g"))

  // 7. Services API lists brew services and runs start/stop/restart
  const svcList = await invoke(handler, { method: "GET", url: "/api/services" })
  assert.equal(svcList.status, 200)
  assert.equal(svcList.json().services[0].name, "redis")

  const svcRestart = await invoke(handler, { method: "POST", url: "/api/services/action", body: { name: "redis", action: "restart" } })
  assert.equal(svcRestart.status, 202)
  const svcStream = await invoke(handler, { method: "GET", url: `/api/jobs/${svcRestart.json().job.id}/stream` })
  assert.match(svcStream.text, /event: done/)
  assert.ok(calls.some((a) => a.join(" ") === "services restart redis"))

  const svcRemove = await invoke(handler, {
    method: "POST",
    url: "/api/services/action",
    body: { name: "redis", action: "remove", uninstallFormula: true },
  })
  assert.equal(svcRemove.status, 202)
  const svcRmStream = await invoke(handler, { method: "GET", url: `/api/jobs/${svcRemove.json().job.id}/stream` })
  assert.match(svcRmStream.text, /event: done/)
  assert.ok(calls.some((a) => a.join(" ") === "services stop redis"))
  assert.ok(calls.some((a) => a.join(" ") === "uninstall --formula redis"))
  assert.ok(calls.some((a) => a.join(" ") === "services cleanup"))

  // 8. Doctor API returns structured brew doctor result
  const docRes = await invoke(handler, { method: "POST", url: "/api/doctor", body: {} })
  assert.equal(docRes.status, 200)
  assert.equal(docRes.json().healthy, true)

  // 9. Config API returns grouped Homebrew & System config
  const cfgRes = await invoke(handler, { method: "GET", url: "/api/config" })
  assert.equal(cfgRes.status, 200)
  assert.equal(cfgRes.json().homebrew[0].key, "HOMEBREW_VERSION")

  // 10. Local prefs API overrides settings/schedule locally without mutating synced manifest
  const prefsRes = await invoke(handler, {
    method: "POST",
    url: "/api/prefs",
    body: {
      settings: { autoInstallMissing: false, autoUninstallRemoved: false, autoPushNew: false },
      schedule: { enabled: false },
    },
  })
  assert.equal(prefsRes.status, 200)
  assert.equal(prefsRes.json().settings.autoInstallMissing, false)
  assert.equal(prefsRes.json().schedule.enabled, false)

  const diffWithLocalPrefs = await invoke(handler, {
    method: "POST",
    url: "/api/diff",
    body: { options: { settings: { autoInstallMissing: true }, manifest: { formulae: ["git"] } } },
  })
  assert.equal(diffWithLocalPrefs.status, 200)
  assert.equal(diffWithLocalPrefs.json().options.settings.autoInstallMissing, false)
  assert.equal(diffWithLocalPrefs.json().options.schedule.enabled, false)
})
