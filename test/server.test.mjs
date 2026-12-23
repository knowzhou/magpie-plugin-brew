import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
import { JobManager } from "../lib/jobs.mjs"
import { createBrewServer } from "../lib/server.mjs"
import { loadLastSeen } from "../lib/state.mjs"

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

  const svcCleanup = await invoke(handler, {
    method: "POST",
    url: "/api/services/action",
    body: { action: "cleanup" },
  })
  assert.equal(svcCleanup.status, 202)
  const svcClStream = await invoke(handler, { method: "GET", url: `/api/jobs/${svcCleanup.json().job.id}/stream` })
  assert.match(svcClStream.text, /event: done/)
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

test("transient npm list failure does not mark global npm packages as removedLocally or wipe manifest", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "brew-sync-npmfail-"))
  const statePath = path.join(tmpDir, "last-seen.json")
  const prefsPath = path.join(tmpDir, "local-prefs.json")
  let npmFailed = false

  try {
    const { handler } = createBrewServer({
      getInventoryFn: async () => ({
        env: { platform: "darwin", arch: "arm64", hostname: "Test-Mac", installed: true, version: "7.0.0", prefix: "/opt/homebrew" },
        npm: npmFailed
          ? { installed: true, version: "12.0.0", packages: [], listFailed: true, error: "ETIMEDOUT" }
          : { installed: true, version: "12.0.0", packages: [{ name: "agy-byom", version: "1.5.11", kind: "npm" }] },
        taps: [],
        formulae: [
          { name: "git", shortName: "git", tap: "homebrew/core", desc: "", version: "2.48.0", latestVersion: "2.48.0", outdated: false, installedOnRequest: true, isLeaf: true, kind: "formula" },
        ],
        casks: [],
        leaves: ["git"],
        summary: { taps: 0, formulae: 1, leaves: 1, casks: 0, npm: npmFailed ? 0 : 1, outdated: 0 },
      }),
      statePath,
      prefsPath,
    })

    const opts = { manifest: { formulae: ["git"], npm: ["agy-byom"] } }
    // Seed lastSeen with agy-byom installed
    const first = await invoke(handler, { method: "POST", url: "/api/diff", body: { options: opts, refresh: true } })
    assert.equal(first.json().diff.summary.inSync, true)

    // Simulate transient npm list timeout
    npmFailed = true
    const second = await invoke(handler, { method: "POST", url: "/api/diff", body: { options: opts, refresh: true } })
    assert.deepEqual(second.json().diff.npm.removedLocally, [])
    assert.deepEqual(second.json().diff.npm.missing, [])

    const built = await invoke(handler, { method: "POST", url: "/api/manifest/build", body: { options: opts, mode: "sync", refresh: true } })
    assert.deepEqual(built.json().manifest.npm, ["agy-byom"])
    assert.deepEqual(built.json().manifest.deleted.npm, {})
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test("auto-sync continues remaining steps on partial failure and refreshes lastSeen after job completion", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "brew-sync-auto-"))
  const statePath = path.join(tmpDir, "last-seen.json")
  const prefsPath = path.join(tmpDir, "local-prefs.json")
  const installedFormulae = new Set(["git", "dep-blocked", "old-tool"])
  const installedCasks = new Set(["raycast"])
  const calls = []

  const spawnFn = (args) => {
    calls.push(args)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => { child.killed = true; child.emit("close", 143) }
    queueMicrotask(() => {
      // Simulate dep-blocked refusing to uninstall, while old-tool and fd succeed
      if (args[0] === "uninstall" && args.includes("dep-blocked")) {
        child.stderr.write("Error: Refusing to uninstall dep-blocked\n")
        child.stdout.end()
        child.stderr.end()
        child.emit("close", 1)
        return
      }
      if (args[0] === "install" && args.includes("--formula")) {
        for (const p of args.slice(2)) installedFormulae.add(p)
      }
      if (args[0] === "uninstall" && args.includes("--formula")) {
        for (const p of args.slice(2)) installedFormulae.delete(p)
      }
      child.stdout.write(`ok: brew ${args.join(" ")}\n`)
      child.stdout.end()
      child.stderr.end()
      child.emit("close", 0)
    })
    return child
  }

  const opts = {
    manifest: {
      formulae: ["git", "fd"],
      casks: ["raycast"],
      deleted: {
        formulae: {
          "dep-blocked": "2026-12-23T00:00:00.000Z",
          "old-tool": "2026-12-23T00:00:00.000Z",
        },
      },
    },
  }

  try {
    const { handler, runAutoInstallCheck, jobManager } = createBrewServer({
      getInventoryFn: async () => ({
        env: { platform: "darwin", arch: "arm64", hostname: "Test-Mac", installed: true, version: "7.0.0", prefix: "/opt/homebrew" },
        npm: { installed: false, version: "", packages: [] },
        taps: [],
        formulae: [...installedFormulae].sort().map((name) => ({
          name, shortName: name, tap: "homebrew/core", desc: "", version: "1.0.0", latestVersion: "1.0.0", outdated: false, installedOnRequest: true, isLeaf: true, kind: "formula",
        })),
        casks: [...installedCasks].sort().map((name) => ({
          name, shortName: name, displayName: name, tap: "homebrew/cask", desc: "", version: "1.0.0", latestVersion: "1.0.0", outdated: false, kind: "cask",
        })),
        leaves: [...installedFormulae].sort(),
        summary: { taps: 0, formulae: installedFormulae.size, leaves: installedFormulae.size, casks: installedCasks.size, npm: 0, outdated: 0 },
      }),
      getInitialOptions: () => opts,
      jobs: null,
      statePath,
      prefsPath,
    })
    // Inject fake spawnFn into the server's internal jobManager so onComplete (syncLastSeen) still fires
    jobManager.spawnFn = spawnFn

    const res = await runAutoInstallCheck(opts)
    assert.equal(res.triggered, true)
    const streamRes = await invoke(handler, { method: "GET", url: `/api/jobs/${res.job.id}/stream` })
    assert.match(streamRes.text, /event: done/)

    // Even though dep-blocked failed to uninstall, fd was installed AND old-tool was uninstalled!
    assert.equal(installedFormulae.has("fd"), true)
    assert.equal(installedFormulae.has("old-tool"), false)
    assert.equal(installedFormulae.has("dep-blocked"), true)
    assert.ok(calls.some((a) => a.join(" ") === "uninstall --formula old-tool"))

    // Wait briefly for async onComplete -> syncLastSeen() to flush
    await new Promise((r) => setTimeout(r, 50))
    const seen = await loadLastSeen(statePath)
    // Auto-installed `fd` MUST now be recorded in lastSeen so a later terminal uninstall is detected as removedLocally!
    assert.ok(seen.formulae.includes("fd"))

    // Automatic re-run backs off `dep-blocked` instead of infinitely re-enqueuing failing uninstall jobs
    const secondAuto = await runAutoInstallCheck(opts, { manual: false })
    assert.equal(secondAuto.triggered, false)
    assert.equal(secondAuto.reason, "backed_off")

    // Manual trigger (`manual: true`, e.g. user clicking "Run Now") bypasses backoff and retries immediately
    const manualRetry = await runAutoInstallCheck(opts, { manual: true })
    assert.equal(manualRetry.triggered, true)
    assert.deepEqual(manualRetry.plan.remove.formulae, ["dep-blocked"])
    const retryStream = await invoke(handler, { method: "GET", url: `/api/jobs/${manualRetry.job.id}/stream` })
    assert.match(retryStream.text, /event: done/)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test("UI uninstall with keepInManifest=true forgets package from lastSeen so autoPushNew never deletes it from manifest", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "brew-sync-keep-"))
  const statePath = path.join(tmpDir, "last-seen.json")
  const prefsPath = path.join(tmpDir, "local-prefs.json")
  const installed = new Set(["git", "ripgrep"])

  const spawnFn = (args) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => { child.killed = true; child.emit("close", 143) }
    queueMicrotask(() => {
      if (args[0] === "uninstall") {
        for (const p of args.slice(2)) installed.delete(p)
      }
      child.stdout.end()
      child.stderr.end()
      child.emit("close", 0)
    })
    return child
  }

  try {
    const opts = { manifest: { formulae: ["git", "ripgrep"] } }
    const { handler, jobManager } = createBrewServer({
      getInventoryFn: async () => ({
        env: { platform: "darwin", arch: "arm64", hostname: "Test-Mac", installed: true, version: "7.0.0", prefix: "/opt/homebrew" },
        npm: { installed: false, version: "", packages: [] },
        taps: [],
        formulae: [...installed].sort().map((name) => ({
          name, shortName: name, tap: "homebrew/core", desc: "", version: "1.0.0", latestVersion: "1.0.0", outdated: false, installedOnRequest: true, isLeaf: true, kind: "formula",
        })),
        casks: [],
        leaves: [...installed].sort(),
        summary: { taps: 0, formulae: installed.size, leaves: installed.size, casks: 0, npm: 0, outdated: 0 },
      }),
      getInitialOptions: () => opts,
      statePath,
      prefsPath,
    })
    jobManager.spawnFn = spawnFn

    // Seed lastSeen with both git and ripgrep
    const initial = await invoke(handler, { method: "POST", url: "/api/diff", body: { options: opts, refresh: true } })
    assert.equal(initial.json().diff.summary.inSync, true)

    // User uninstalls ripgrep in UI and UNCHECKS "Also remove from synced manifest" -> keepInManifest: true
    const unRes = await invoke(handler, {
      method: "POST",
      url: "/api/uninstall",
      body: { packages: ["ripgrep"], kind: "formula", keepInManifest: true },
    })
    assert.equal(unRes.status, 202)
    const stream = await invoke(handler, { method: "GET", url: `/api/jobs/${unRes.json().job.id}/stream` })
    assert.match(stream.text, /event: done/)

    // Subsequent diff MUST classify ripgrep as missing (NOT removedLocally), keeping it in synced manifest!
    const after = await invoke(handler, { method: "POST", url: "/api/diff", body: { options: opts, refresh: true } })
    const afterDiff = after.json().diff
    assert.deepEqual(afterDiff.formulae.removedLocally, [])
    assert.deepEqual(afterDiff.formulae.missing, ["ripgrep"])
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test("nextLastSeen excludes tombstoned fresh re-installs and writeJsonAtomic serializes concurrent writes safely", async () => {
  const { emptyLastSeen, nextLastSeen, saveLastSeen } = await import("../lib/state.mjs")
  const prev = { ...emptyLastSeen(), updatedAt: "2026-12-22T00:00:00.000Z", formulae: ["git", "stale-deleted"] }
  const manifest = {
    formulae: ["git"],
    deleted: {
      formulae: {
        "stale-deleted": "2026-12-22T01:00:00.000Z",
        "fresh-reinstall": "2026-12-22T01:00:00.000Z",
      },
    },
  }
  const updated = nextLastSeen(prev, { formulae: ["git", "stale-deleted", "fresh-reinstall"] }, manifest)
  // stale-deleted WAS in prev so it stays in lastSeen (classified as removedRemotely);
  // fresh-reinstall was NOT in prev so background watcher must NOT add it to lastSeen (stays classified as extra).
  assert.deepEqual(updated.formulae, ["git", "stale-deleted"])

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "brew-sync-atomic-"))
  const statePath = path.join(tmpDir, "last-seen.json")
  try {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        saveLastSeen({ ...emptyLastSeen(), updatedAt: new Date().toISOString(), formulae: [`pkg-${i}`] }, statePath)
      )
    )
    const finalSeen = await loadLastSeen(statePath)
    assert.equal(finalSeen.formulae.length, 1)
    assert.match(finalSeen.formulae[0], /^pkg-\d+$/)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test("SSE /api/events broadcasts job-active and job-done, and JobManager cancels running and queued jobs cleanly", async () => {
  let releaseFirst
  const firstBlocked = new Promise((r) => { releaseFirst = r })
  const spawnFn = (args) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => {
      child.killed = true
      child.stdout.end()
      child.stderr.end()
      child.emit("close", 143)
    }
    if (args.includes("slow-pkg")) {
      firstBlocked.then(() => {
        if (!child.killed) {
          child.stdout.end()
          child.stderr.end()
          child.emit("close", 0)
        }
      })
    } else {
      queueMicrotask(() => {
        child.stdout.end()
        child.stderr.end()
        child.emit("close", 0)
      })
    }
    return child
  }

  const { handler } = createBrewServer({
    getInventoryFn: async () => ({
      env: { platform: "darwin", arch: "arm64", hostname: "Test-Mac", installed: true, version: "7.0.0", prefix: "/opt/homebrew" },
      npm: { installed: false, version: "", packages: [] },
      taps: [],
      formulae: [],
      casks: [],
      leaves: [],
      summary: { taps: 0, formulae: 0, leaves: 0, casks: 0, npm: 0, outdated: 0 },
    }),
    jobs: new JobManager({ spawnFn }),
    statePath: null,
  })

  // Open persistent /api/events stream
  const evReq = new PassThrough()
  evReq.method = "GET"
  evReq.url = "/api/events"
  evReq.headers = { host: "127.0.0.1:3488", origin: "null" }
  evReq.end()
  const evChunks = []
  const evRes = {
    writeHead() {},
    write(c) { evChunks.push(String(c)) },
    end(c) { if (c) evChunks.push(String(c)) },
  }
  await handler(evReq, evRes)
  assert.ok(evChunks.join("").includes("event: ready"))

  // Enqueue running job 1 (slow-pkg) and queued job 2 (queued-pkg)
  const j1Res = await invoke(handler, { method: "POST", url: "/api/install", body: { packages: ["slow-pkg"], kind: "formula" } })
  const j2Res = await invoke(handler, { method: "POST", url: "/api/install", body: { packages: ["queued-pkg"], kind: "formula" } })
  const j1 = j1Res.json().job
  const j2 = j2Res.json().job

  // Mid-job /api/diff reports busy: true
  const midDiff = await invoke(handler, { method: "POST", url: "/api/diff", body: { options: {} } })
  assert.equal(midDiff.json().busy, true)

  // Cancel queued job 2 before it starts, then cancel running job 1
  const cancel2 = await invoke(handler, { method: "POST", url: `/api/jobs/${j2.id}/cancel` })
  assert.equal(cancel2.status, 200)
  const j2State = await invoke(handler, { method: "GET", url: `/api/jobs/${j2.id}` })
  assert.equal(j2State.json().status, "cancelled")

  const cancel1 = await invoke(handler, { method: "POST", url: `/api/jobs/${j1.id}/cancel` })
  assert.equal(cancel1.status, 200)
  releaseFirst()
  const s1 = await invoke(handler, { method: "GET", url: `/api/jobs/${j1.id}/stream` })
  assert.match(s1.text, /event: done/)

  const combinedEvents = evChunks.join("")
  assert.match(combinedEvents, /event: job-active/)
  assert.match(combinedEvents, /event: job-done/)
  evReq.emit("close")
})

test("AI endpoints expose OpenCode/Claude/Codex providers, presets, local prefs, and stream conversational runs", async () => {
  const aiCalls = []
  const spawnAiFn = (args, { provider } = {}) => {
    aiCalls.push({ provider, args })
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => { child.killed = true; child.emit("close", 143) }
    queueMicrotask(() => {
      child.stdout.write(`AI (${provider}) completed step\n`)
      child.stdout.end()
      child.stderr.end()
      child.emit("close", 0)
    })
    return child
  }

  const { handler } = createBrewServer({
    getInventoryFn: async () => ({
      env: { platform: "darwin", arch: "arm64", hostname: "Test-Mac", installed: true, version: "7.0.0", prefix: "/opt/homebrew" },
      npm: { installed: true, version: "12.0.0", packages: [] },
      taps: [],
      formulae: [],
      casks: [],
      leaves: [],
      summary: { taps: 0, formulae: 0, leaves: 0, casks: 0, npm: 0, outdated: 0 },
    }),
    getAiInfoFn: async () => ({
      defaultProvider: "opencode",
      opencode: { id: "opencode", name: "OpenCode", installed: true, path: "/opt/homebrew/bin/opencode", version: "2.6.7", agents: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }] },
      providers: [
        { id: "opencode", name: "OpenCode", installed: true, path: "/opt/homebrew/bin/opencode", version: "2.6.7", agents: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }] },
        { id: "claude", name: "Claude Code", installed: true, path: "/opt/homebrew/bin/claude", version: "2.1.0", agents: [] },
        { id: "codex", name: "Codex CLI", installed: false, path: "", version: "", agents: [] },
      ],
    }),
    jobs: new JobManager({ spawnAiFn }),
    statePath: null,
  })

  const statusRes = await invoke(handler, { method: "GET", url: "/api/ai/status" })
  assert.equal(statusRes.status, 200)
  const st = statusRes.json()
  assert.equal(st.defaultProvider, "opencode")
  assert.equal(st.providers.length, 3)
  assert.ok(st.presets.some((p) => p.id === "smart-upgrade"))

  // Save per-Mac AI config via /api/prefs
  const prefRes = await invoke(handler, {
    method: "POST",
    url: "/api/prefs",
    body: { ai: { provider: "opencode", agent: "build", model: "anthropic/claude-sonnet-4-5", autoApprove: true } },
  })
  assert.equal(prefRes.status, 200)
  assert.equal(prefRes.json().ai.agent, "build")

  // Run built-in smart-upgrade preset
  const run1 = await invoke(handler, {
    method: "POST",
    url: "/api/ai/run",
    body: { presetId: "smart-upgrade" },
  })
  assert.equal(run1.status, 202)
  const stream1 = await invoke(handler, { method: "GET", url: `/api/jobs/${run1.json().job.id}/stream` })
  assert.match(stream1.text, /event: done/)
  assert.equal(aiCalls[0].provider, "opencode")
  assert.ok(aiCalls[0].args.includes("--agent"))
  assert.ok(aiCalls[0].args.includes("build"))
  assert.ok(aiCalls[0].args.includes("--auto"))

  // Follow-up conversational turn continues the same session
  const run2 = await invoke(handler, {
    method: "POST",
    url: "/api/ai/run",
    body: { prompt: "Also run brew cleanup", continueSession: true },
  })
  assert.equal(run2.status, 202)
  const stream2 = await invoke(handler, { method: "GET", url: `/api/jobs/${run2.json().job.id}/stream` })
  assert.match(stream2.text, /event: done/)
  assert.ok(aiCalls[1].args.includes("--continue"))

  // Create a saved AI task -> appears in /api/schedule, can update interval, run via /api/schedule/run, and delete
  const createRes = await invoke(handler, {
    method: "POST",
    url: "/api/ai/tasks",
    body: {
      name: "Daily Smart Upgrade",
      prompt: "Upgrade all brew & casks with 32-segment downloads",
      provider: "opencode",
      agent: "build",
      intervalHours: 24,
    },
  })
  assert.equal(createRes.status, 200)
  const created = createRes.json().task
  assert.match(created.id, /^ai-/)
  assert.equal(createRes.json().scheduleStatus.aiTasks.length, 1)
  assert.equal(createRes.json().scheduleStatus.aiTasks[0].intervalHours, 24)

  const schedUpdate = await invoke(handler, {
    method: "POST",
    url: `/api/ai/tasks/${created.id}/schedule`,
    body: { intervalHours: 168 },
  })
  assert.equal(schedUpdate.status, 200)
  assert.equal(schedUpdate.json().scheduleStatus.aiTasks[0].intervalHours, 168)

  const schedRun = await invoke(handler, {
    method: "POST",
    url: "/api/schedule/run",
    body: { task: created.id },
  })
  assert.equal(schedRun.status, 202)
  const stream3 = await invoke(handler, { method: "GET", url: `/api/jobs/${schedRun.json().job.id}/stream` })
  assert.match(stream3.text, /event: done/)
  assert.equal(aiCalls.length, 3)

  const delRes = await invoke(handler, {
    method: "POST",
    url: `/api/ai/tasks/${created.id}/delete`,
    body: {},
  })
  assert.equal(delRes.status, 200)
  assert.equal(delRes.json().scheduleStatus.aiTasks.length, 0)
})
