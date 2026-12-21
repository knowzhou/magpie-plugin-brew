import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { PackageWatcher } from "../lib/watcher.mjs"

test("PackageWatcher detects directory changes with debouncing and stops cleanly", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "magpie-brew-watch-"))
  t.after(() => rm(tmpDir, { recursive: true, force: true }))

  const events = []
  let resolveEvent
  const gotEvent = new Promise((r) => { resolveEvent = r })

  const watcher = new PackageWatcher({
    dirs: [{ dir: tmpDir, label: "Cellar" }],
    debounceMs: 80,
    onChange: (info) => {
      events.push(info)
      resolveEvent(info)
    },
  })
  const watched = watcher.start()
  t.after(() => watcher.stop())

  assert.equal(watched.length, 1)
  assert.equal(watched[0].label, "Cellar")

  // Simulate brew installing a package into Cellar
  await mkdir(path.join(tmpDir, "ripgrep"))
  const ev = await Promise.race([
    gotEvent,
    new Promise((_, rej) => setTimeout(() => rej(new Error("watcher did not fire within 2s")), 2000)),
  ])
  assert.ok(ev.sources.includes("Cellar"))
  assert.equal(events.length, 1)
})
