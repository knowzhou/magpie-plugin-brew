import assert from "node:assert/strict"
import test from "node:test"
import {
  buildManifest,
  computeDiff,
  formatBrewfile,
  isValidPackageName,
  isValidTap,
  normalizeOptions,
  parseBrewfile,
} from "../lib/sync.mjs"

test("validates tap and package names safely", () => {
  assert.equal(isValidTap("homebrew/services"), true)
  assert.equal(isValidTap("anomalyco/tap"), true)
  assert.equal(isValidTap("bad tap"), false)
  assert.equal(isValidTap("onlyone"), false)
  assert.equal(isValidTap("a/b;rm -rf /"), false)

  assert.equal(isValidPackageName("git"), true)
  assert.equal(isValidPackageName("python@3.13"), true)
  assert.equal(isValidPackageName("anomalyco/tap/opencode"), true)
  assert.equal(isValidPackageName("visual-studio-code"), true)
  assert.equal(isValidPackageName("--force"), false)
  assert.equal(isValidPackageName("git && whoami"), false)
})

test("computeDiff detects missing, extra, synced, ignored, and tap-qualified matches", () => {
  const local = {
    taps: ["homebrew/services", "local/tap"],
    formulae: ["git", "jq", "anomalyco/tap/opencode", "wget"],
    casks: ["raycast", "wezterm"],
  }
  const opts = normalizeOptions({
    manifest: {
      taps: ["homebrew/services", "remote/tap"],
      formulae: ["git", "ripgrep", "opencode"],
      casks: ["raycast", "visual-studio-code", "ignored-app"],
    },
    ignore: {
      formulae: ["wget"],
      casks: ["ignored-app"],
    },
  })

  const diff = computeDiff(local, opts)
  assert.deepEqual(diff.taps.missing, ["remote/tap"])
  assert.deepEqual(diff.taps.extra, ["local/tap"])
  assert.deepEqual(diff.taps.synced, ["homebrew/services"])

  assert.deepEqual(diff.formulae.missing, ["ripgrep"])
  assert.deepEqual(diff.formulae.extra, ["jq"])
  assert.deepEqual(diff.formulae.synced, ["git", "opencode"])
  assert.deepEqual(diff.formulae.ignored, ["wget"])

  assert.deepEqual(diff.casks.missing, ["visual-studio-code"])
  assert.deepEqual(diff.casks.extra, ["wezterm"])
  assert.deepEqual(diff.casks.synced, ["raycast"])
  assert.deepEqual(diff.casks.ignored, ["ignored-app"])

  assert.equal(diff.summary.missingCount, 3)
  assert.equal(diff.summary.extraCount, 3)
  assert.equal(diff.summary.syncedCount, 4)
  assert.equal(diff.summary.inSync, false)
})

test("buildManifest supports merge and replace modes while respecting ignore list", () => {
  const local = {
    taps: ["homebrew/services"],
    formulae: ["git", "jq", "secret-tool"],
    casks: ["raycast"],
  }
  const current = normalizeOptions({
    manifest: {
      taps: ["other/tap"],
      formulae: ["ripgrep"],
      casks: ["wezterm"],
    },
    ignore: {
      formulae: ["secret-tool"],
    },
  })

  const merged = buildManifest(local, current, { mode: "merge", host: "Mac-A", now: "2026-12-21T00:00:00Z" })
  assert.deepEqual(merged.taps, ["homebrew/services", "other/tap"])
  assert.deepEqual(merged.formulae, ["git", "jq", "ripgrep"])
  assert.deepEqual(merged.casks, ["raycast", "wezterm"])
  assert.equal(merged.updatedBy, "Mac-A")

  const replaced = buildManifest(local, current, { mode: "replace", host: "Mac-A", now: "2026-12-21T00:00:00Z" })
  assert.deepEqual(replaced.taps, ["homebrew/services"])
  assert.deepEqual(replaced.formulae, ["git", "jq"])
  assert.deepEqual(replaced.casks, ["raycast"])
})

test("Brewfile export and parse round-trip cleanly", () => {
  const manifest = {
    updatedAt: "2026-12-21T00:00:00Z",
    updatedBy: "MacBook-Pro",
    taps: ["homebrew/services"],
    formulae: ["git", "ripgrep"],
    casks: ["raycast", "visual-studio-code"],
  }
  const text = formatBrewfile(manifest)
  assert.match(text, /tap "homebrew\/services"/)
  assert.match(text, /brew "ripgrep"/)
  assert.match(text, /cask "visual-studio-code"/)

  const parsed = parseBrewfile(text + '\n# comment\nmas "Xcode", id: 497799835\nbrew \'jq\'\n')
  assert.deepEqual(parsed.taps, ["homebrew/services"])
  assert.deepEqual(parsed.formulae, ["git", "jq", "ripgrep"])
  assert.deepEqual(parsed.casks, ["raycast", "visual-studio-code"])
})

test("normalizeOptions enables autoInstallMissing and autoPushNew by default", () => {
  const defaults = normalizeOptions({})
  assert.equal(defaults.settings.autoInstallMissing, true)
  assert.equal(defaults.settings.autoPushNew, true)

  const disabled = normalizeOptions({ settings: { autoInstallMissing: false, autoPushNew: false } })
  assert.equal(disabled.settings.autoInstallMissing, false)
  assert.equal(disabled.settings.autoPushNew, false)
})

test("computeDiff treats manifest formulae installed as dependencies as synced, not missing", () => {
  const local = {
    taps: [],
    formulae: ["git"], // leaves only
    allFormulae: ["git", "openjdk", "sqlite", "pcre2"], // includes dependencies
    casks: [],
    npm: [],
  }
  const opts = normalizeOptions({
    manifest: { formulae: ["git", "openjdk", "sqlite", "ripgrep"] },
  })
  const diff = computeDiff(local, opts)
  assert.deepEqual(diff.formulae.missing, ["ripgrep"])
  assert.deepEqual(diff.formulae.synced, ["git", "openjdk", "sqlite"])
  assert.deepEqual(diff.formulae.extra, [])
})

test("3-way diff classifies locally uninstalled packages as removedLocally, not missing", () => {
  const local = { taps: [], formulae: ["git"], allFormulae: ["git"], casks: ["raycast"], npm: [] }
  const lastSeen = { taps: [], formulae: ["git"], casks: ["raycast", "adobe-acrobat-pro"], npm: [] }
  const opts = normalizeOptions({
    manifest: { formulae: ["git"], casks: ["raycast", "adobe-acrobat-pro", "wezterm"] },
  })
  const diff = computeDiff(local, opts, lastSeen)
  assert.deepEqual(diff.casks.missing, ["wezterm"])
  assert.deepEqual(diff.casks.removedLocally, ["adobe-acrobat-pro"])
  assert.equal(diff.summary.missingCount, 1)
  assert.equal(diff.summary.removedCount, 1)

  const syncedManifest = buildManifest(local, opts, {
    mode: "sync",
    removedLocally: {
      taps: diff.taps.removedLocally,
      formulae: diff.formulae.removedLocally,
      casks: diff.casks.removedLocally,
      npm: diff.npm.removedLocally,
    },
  })
  assert.deepEqual(syncedManifest.casks, ["raycast", "wezterm"])
})
