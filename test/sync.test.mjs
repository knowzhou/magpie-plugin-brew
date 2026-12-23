import assert from "node:assert/strict"
import test from "node:test"
import { nextLastSeen } from "../lib/state.mjs"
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
  assert.ok(syncedManifest.deleted.casks["adobe-acrobat-pro"])
})

test("two-Mac add/delete sync converges without zombie resurrection", () => {
  // Initial synced state on both Mac A and Mac B
  let opts = normalizeOptions({
    manifest: {
      formulae: ["git", "ripgrep"],
      casks: ["raycast"],
      npm: ["@opencode/browse", "agy-byom"],
    },
  })
  const initialLocal = {
    taps: [],
    formulae: ["git", "ripgrep"],
    allFormulae: ["git", "ripgrep"],
    casks: ["raycast"],
    npm: ["@opencode/browse", "agy-byom"],
  }
  let lastSeenA = nextLastSeen(null, initialLocal, opts.manifest)
  let lastSeenB = nextLastSeen(null, initialLocal, opts.manifest)

  // Step 1: Mac A uninstalls ripgrep and @opencode/browse
  const localA = {
    taps: [],
    formulae: ["git"],
    allFormulae: ["git"],
    casks: ["raycast"],
    npm: ["agy-byom"],
  }
  const diffA = computeDiff(localA, opts, lastSeenA)
  assert.deepEqual(diffA.formulae.removedLocally, ["ripgrep"])
  assert.deepEqual(diffA.npm.removedLocally, ["@opencode/browse"])

  const manifestAfterA = buildManifest(localA, opts, {
    mode: "sync",
    host: "Mac-A",
    removedLocally: {
      taps: diffA.taps.removedLocally,
      formulae: diffA.formulae.removedLocally,
      casks: diffA.casks.removedLocally,
      npm: diffA.npm.removedLocally,
    },
  })
  assert.deepEqual(manifestAfterA.formulae, ["git"])
  assert.deepEqual(manifestAfterA.npm, ["agy-byom"])
  assert.ok(manifestAfterA.deleted.formulae.ripgrep)
  assert.ok(manifestAfterA.deleted.npm["@opencode/browse"])
  opts = normalizeOptions({ ...opts, manifest: manifestAfterA })
  lastSeenA = nextLastSeen(lastSeenA, localA, opts.manifest)

  // Step 2: Mac B still has ripgrep & @opencode/browse, AND installs a new package `fd`
  const localB = {
    taps: [],
    formulae: ["fd", "git", "ripgrep"],
    allFormulae: ["fd", "git", "ripgrep"],
    casks: ["raycast"],
    npm: ["@opencode/browse", "agy-byom"],
  }
  const diffB = computeDiff(localB, opts, lastSeenB)
  // Must classify deleted items as removedRemotely, NEVER as extra!
  assert.deepEqual(diffB.formulae.removedRemotely, ["ripgrep"])
  assert.deepEqual(diffB.npm.removedRemotely, ["@opencode/browse"])
  assert.deepEqual(diffB.formulae.extra, ["fd"])
  assert.deepEqual(diffB.npm.extra, [])

  // Step 3: Mac B auto-pushes its new package `fd` while NOT resurrecting ripgrep/@opencode/browse
  const manifestAfterB = buildManifest(localB, opts, {
    mode: "sync",
    host: "Mac-B",
    removedLocally: {
      taps: diffB.taps.removedLocally,
      formulae: diffB.formulae.removedLocally,
      casks: diffB.casks.removedLocally,
      npm: diffB.npm.removedLocally,
    },
    removedRemotely: {
      taps: diffB.taps.removedRemotely,
      formulae: diffB.formulae.removedRemotely,
      casks: diffB.casks.removedRemotely,
      npm: diffB.npm.removedRemotely,
    },
  })
  assert.deepEqual(manifestAfterB.formulae, ["fd", "git"])
  assert.deepEqual(manifestAfterB.npm, ["agy-byom"])
  assert.ok(manifestAfterB.deleted.formulae.ripgrep)
  assert.ok(manifestAfterB.deleted.npm["@opencode/browse"])
  opts = normalizeOptions({ ...opts, manifest: manifestAfterB })

  // Step 4: Mac B auto-uninstalls removedRemotely, Mac A auto-installs missing `fd`
  const localBFinal = { taps: [], formulae: ["fd", "git"], allFormulae: ["fd", "git"], casks: ["raycast"], npm: ["agy-byom"] }
  lastSeenB = nextLastSeen(lastSeenB, localBFinal, opts.manifest)
  const diffAFinal = computeDiff(localA, opts, lastSeenA)
  assert.deepEqual(diffAFinal.formulae.missing, ["fd"])
  assert.deepEqual(diffAFinal.formulae.removedRemotely, [])

  const localAFinal = { taps: [], formulae: ["fd", "git"], allFormulae: ["fd", "git"], casks: ["raycast"], npm: ["agy-byom"] }
  lastSeenA = nextLastSeen(lastSeenA, localAFinal, opts.manifest)
  assert.equal(computeDiff(localAFinal, opts, lastSeenA).summary.inSync, true)
  assert.equal(computeDiff(localBFinal, opts, lastSeenB).summary.inSync, true)

  // Step 5: Later, Mac A intentionally re-installs ripgrep -> clears tombstone and syncs to Mac B
  const localAReinstall = { taps: [], formulae: ["fd", "git", "ripgrep"], allFormulae: ["fd", "git", "ripgrep"], casks: ["raycast"], npm: ["agy-byom"] }
  const diffAReinstall = computeDiff(localAReinstall, opts, lastSeenA)
  assert.deepEqual(diffAReinstall.formulae.extra, ["ripgrep"])
  assert.deepEqual(diffAReinstall.formulae.removedRemotely, [])
  const manifestReinstall = buildManifest(localAReinstall, opts, { mode: "sync", host: "Mac-A" })
  assert.deepEqual(manifestReinstall.formulae, ["fd", "git", "ripgrep"])
  assert.equal(manifestReinstall.deleted.formulae.ripgrep, undefined)

  const optsReinstall = normalizeOptions({ ...opts, manifest: manifestReinstall })
  const diffBReinstall = computeDiff(localBFinal, optsReinstall, lastSeenB)
  assert.deepEqual(diffBReinstall.formulae.missing, ["ripgrep"])
})

test("ignored packages are never marked removedRemotely even when tombstoned", () => {
  const opts = normalizeOptions({
    manifest: {
      formulae: ["git"],
      deleted: { formulae: { ripgrep: "2026-12-21T00:00:00.000Z" } },
    },
    ignore: { formulae: ["ripgrep"] },
  })
  const local = { taps: [], formulae: ["git", "ripgrep"], allFormulae: ["git", "ripgrep"], casks: [], npm: [] }
  const lastSeen = { updatedAt: "2026-12-21T00:00:00.000Z", taps: [], formulae: ["git", "ripgrep"], casks: [], npm: [] }
  const diff = computeDiff(local, opts, lastSeen)
  assert.deepEqual(diff.formulae.removedRemotely, [])
  assert.deepEqual(diff.formulae.ignored, ["ripgrep"])
  assert.equal(diff.summary.inSync, true)
})

test("tap-qualified and bare formula/cask names deduplicate cleanly without duplicates", () => {
  // normalizeManifest heals pre-existing duplicates, preferring tap-qualified
  const normalized = normalizeOptions({
    manifest: {
      formulae: ["opencode", "anomalyco/tap/opencode", "git"],
      casks: ["foo", "custom/tap/foo"],
    },
  })
  assert.deepEqual(normalized.manifest.formulae, ["anomalyco/tap/opencode", "git"])
  assert.deepEqual(normalized.manifest.casks, ["custom/tap/foo"])

  // buildManifest merge upgrades bare name in manifest to tap-qualified without duplicating
  const current = normalizeOptions({
    manifest: { formulae: ["git", "opencode"], casks: ["raycast"] },
  })
  const merged = buildManifest(
    { taps: ["anomalyco/tap"], formulae: ["git", "anomalyco/tap/opencode", "jq"], casks: ["raycast"] },
    current,
    { mode: "merge", host: "Mac-A", now: "2026-12-23T00:00:00Z" }
  )
  assert.deepEqual(merged.formulae, ["anomalyco/tap/opencode", "git", "jq"])
})

test("buildManifest merge excludes removedRemotely so manual merge never resurrects tombstones", () => {
  const opts = normalizeOptions({
    manifest: {
      formulae: ["git"],
      deleted: { formulae: { ripgrep: "2026-12-23T00:00:00.000Z" } },
    },
  })
  const local = { taps: [], formulae: ["git", "ripgrep", "fd"], allFormulae: ["git", "ripgrep", "fd"], casks: [], npm: [] }
  const lastSeen = { updatedAt: "2026-12-22T00:00:00.000Z", taps: [], formulae: ["git", "ripgrep"], casks: [], npm: [] }
  const diff = computeDiff(local, opts, lastSeen)
  assert.deepEqual(diff.formulae.removedRemotely, ["ripgrep"])
  assert.deepEqual(diff.formulae.extra, ["fd"])

  const merged = buildManifest(local, opts, {
    mode: "merge",
    host: "Mac-B",
    removedRemotely: {
      taps: diff.taps.removedRemotely,
      formulae: diff.formulae.removedRemotely,
      casks: diff.casks.removedRemotely,
      npm: diff.npm.removedRemotely,
    },
  })
  assert.deepEqual(merged.formulae, ["fd", "git"])
  assert.ok(merged.deleted.formulae.ripgrep)
})

test("ignore list matches tap-qualified and bare package names in both directions", () => {
  // Ignore has tap-qualified name while manifest/local uses bare name (and vice versa)
  const opts = normalizeOptions({
    manifest: {
      formulae: ["opencode", "git"],
      casks: ["nikitabobko/tap/aerospace"],
    },
    ignore: {
      formulae: ["anomalyco/tap/opencode"],
      casks: ["aerospace"],
    },
  })
  const local = {
    taps: [],
    formulae: ["git", "opencode"],
    allFormulae: ["git", "opencode"],
    casks: ["nikitabobko/tap/aerospace"],
    npm: [],
  }
  const diff = computeDiff(local, opts)
  assert.deepEqual(diff.formulae.ignored, ["opencode"])
  assert.deepEqual(diff.formulae.synced, ["git"])
  assert.deepEqual(diff.casks.ignored, ["nikitabobko/tap/aerospace"])
  assert.equal(diff.summary.inSync, true)

  const built = buildManifest(
    local,
    normalizeOptions({ manifest: { formulae: ["git"], casks: [] }, ignore: opts.ignore }),
    { mode: "sync", host: "Mac-A" }
  )
  assert.deepEqual(built.formulae, ["git"])
  assert.deepEqual(built.casks, [])
})

test("installedAt vs tombstone timestamp distinguishes fresh re-install from stale pre-existing copy", () => {
  const opts = normalizeOptions({
    manifest: {
      formulae: ["git"],
      deleted: {
        formulae: {
          "fresh-pkg": "2026-12-20T00:00:00.000Z",
          "stale-pkg": "2026-12-20T00:00:00.000Z",
        },
      },
    },
  })
  // Even if lastSeen falsely contains fresh-pkg (e.g. from a background snapshot) and lacks stale-pkg,
  // hard on-disk install timestamps win:
  const lastSeen = {
    updatedAt: "2026-12-21T00:00:00.000Z",
    taps: [],
    formulae: ["git", "fresh-pkg"],
    casks: [],
    npm: [],
  }
  const local = {
    taps: [],
    formulae: ["git", "fresh-pkg", "stale-pkg"],
    allFormulae: ["git", "fresh-pkg", "stale-pkg"],
    casks: [],
    npm: [],
    installedAt: {
      formulae: {
        git: "2026-12-01T00:00:00.000Z",
        "fresh-pkg": "2026-12-22T00:00:00.000Z", // installed AFTER deletion -> extra
        "stale-pkg": "2026-12-10T00:00:00.000Z", // installed BEFORE deletion -> removedRemotely
      },
    },
  }
  const diff = computeDiff(local, opts, lastSeen)
  assert.deepEqual(diff.formulae.extra, ["fresh-pkg"])
  assert.deepEqual(diff.formulae.removedRemotely, ["stale-pkg"])
})

test("buildManifest replace preserves ignored manifest entries and never tombstones dependency-installed formulae", () => {
  const opts = normalizeOptions({
    manifest: {
      formulae: ["git", "pcre2", "work-only-cli", "truly-removed"],
    },
    ignore: {
      formulae: ["work-only-cli"],
    },
    settings: {
      leavesOnly: true,
    },
  })
  // pcre2 is still installed on this Mac as a dependency (in allFormulae, not leaves),
  // while truly-removed is completely uninstalled from this Mac.
  const local = {
    taps: [],
    formulae: ["git"],
    allFormulae: ["git", "pcre2"],
    casks: [],
    npm: [],
  }
  const replaced = buildManifest(local, opts, { mode: "replace", host: "Mac-A", now: "2026-12-23T00:00:00.000Z" })
  assert.deepEqual(replaced.formulae, ["git", "work-only-cli"])
  assert.equal(replaced.deleted.formulae.pcre2, undefined)
  assert.equal(replaced.deleted.formulae["work-only-cli"], undefined)
  assert.equal(replaced.deleted.formulae["truly-removed"], "2026-12-23T00:00:00.000Z")
})
