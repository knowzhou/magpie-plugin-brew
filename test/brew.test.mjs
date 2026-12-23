import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {
  assertValidNames,
  birthtimeIso,
  inventoryToSyncLists,
  parseBrewConfig,
  parseDoctorOutput,
  parseInstalledInfo,
  parseServicesList,
  resolveTapsDir,
  tapDir,
} from "../lib/brew.mjs"

test("parseInstalledInfo parses Homebrew JSON v2 formulae and casks", () => {
  const sample = {
    formulae: [
      {
        name: "ripgrep",
        full_name: "ripgrep",
        tap: "homebrew/core",
        desc: "Search tool like grep",
        homepage: "https://github.com/BurntSushi/ripgrep",
        versions: { stable: "15.0.0" },
        outdated: true,
        installed: [{ version: "14.1.0", installed_on_request: true }],
      },
      {
        name: "pcre2",
        full_name: "pcre2",
        tap: "homebrew/core",
        desc: "Perl compatible regular expressions",
        versions: { stable: "10.44" },
        outdated: false,
        installed: [{ version: "10.44", installed_on_request: false }],
      },
    ],
    casks: [
      {
        token: "raycast",
        full_token: "raycast",
        tap: "homebrew/cask",
        name: ["Raycast"],
        desc: "Control your tools with a few keystrokes",
        version: "1.90.0",
        installed: "1.89.0",
        outdated: true,
      },
    ],
  }

  const parsed = parseInstalledInfo(sample, new Set(["ripgrep"]))
  assert.equal(parsed.formulae.length, 2)
  assert.equal(parsed.casks.length, 1)

  const rg = parsed.formulae.find((f) => f.name === "ripgrep")
  assert.equal(rg.isLeaf, true)
  assert.equal(rg.outdated, true)
  assert.equal(rg.version, "14.1.0")
  assert.equal(rg.latestVersion, "15.0.0")

  const pcre = parsed.formulae.find((f) => f.name === "pcre2")
  assert.equal(pcre.isLeaf, false)

  const raycast = parsed.casks[0]
  assert.equal(raycast.name, "raycast")
  assert.equal(raycast.displayName, "Raycast")
  assert.equal(raycast.outdated, true)

  const listsLeaves = inventoryToSyncLists({ taps: ["homebrew/services"], leaves: ["ripgrep"], ...parsed }, { leavesOnly: true })
  assert.deepEqual(listsLeaves.formulae, ["ripgrep"])
  assert.deepEqual(listsLeaves.casks, ["raycast"])

  const listsAll = inventoryToSyncLists({ taps: ["homebrew/services"], leaves: ["ripgrep"], ...parsed }, { leavesOnly: false })
  assert.deepEqual(listsAll.formulae, ["pcre2", "ripgrep"])
})

test("assertValidNames rejects shell metacharacters and flags", () => {
  assert.deepEqual(assertValidNames(["git", "raycast", "git"]), ["git", "raycast"])
  assert.throws(() => assertValidNames([]), /non-empty/)
  assert.throws(() => assertValidNames(["--HEAD"]), /Invalid package name/)
  assert.throws(() => assertValidNames(["git;ls"]), /Invalid package name/)
  assert.throws(() => assertValidNames(["not-a-tap"], "tap"), /Invalid tap name/)
})

test("parseServicesList parses brew services JSON and sorts running services first", () => {
  const sample = [
    { name: "xray", status: "none", user: null, file: "/opt/homebrew/opt/xray/sh.brew.xray.plist", exit_code: null },
    { name: "redis", status: "started", user: "alice", file: "/opt/homebrew/opt/redis/sh.brew.redis.plist", exit_code: 0 },
    { name: "colima", status: "error", user: "alice", file: "/opt/homebrew/opt/colima/sh.brew.colima.plist", exit_code: 1 },
  ]
  const list = parseServicesList(sample)
  assert.deepEqual(list.map((s) => s.name), ["redis", "colima", "xray"])
  assert.equal(list[0].status, "started")
  assert.equal(list[1].exitCode, 1)
  assert.equal(list[2].user, "")
})

test("parseDoctorOutput parses healthy and warning outputs cleanly", () => {
  const ok = parseDoctorOutput("Your system is ready to brew.\n", "", 0)
  assert.equal(ok.healthy, true)
  assert.deepEqual(ok.warnings, [])

  const warnText = [
    "Please note that these warnings are just used to help the Homebrew maintainers",
    "Warning: Unbrewed header files were found in /usr/local/include.",
    "If you didn't put them there on purpose they could cause problems.",
    "",
    "Warning: Broken symlinks were found. Remove them with `brew cleanup`:",
    "  /opt/homebrew/bin/old-tool",
  ].join("\n")
  const bad = parseDoctorOutput("", warnText, 1)
  assert.equal(bad.healthy, false)
  assert.equal(bad.warnings.length, 2)
  assert.match(bad.warnings[0].title, /Unbrewed header files/)
  assert.match(bad.warnings[1].body, /old-tool/)
})

test("parseBrewConfig splits Homebrew and System key-value pairs cleanly", () => {
  const sample = [
    "HOMEBREW_VERSION: 7.0.21-202-g69cd2e8",
    "ORIGIN: https://github.com/Homebrew/brew",
    "HOMEBREW_PREFIX: /opt/homebrew",
    "Homebrew Ruby: 4.0.10 => /opt/homebrew/Library/Homebrew/vendor/portable-ruby/4.0.10/bin/ruby",
    "CPU: dodeca-core 64-bit arm_blizzard_avalanche",
    "macOS: 27.3-arm64",
    "Rosetta 2: false",
  ].join("\n")
  const cfg = parseBrewConfig(sample)
  assert.deepEqual(cfg.homebrew.map((x) => x.key), ["HOMEBREW_VERSION", "ORIGIN", "HOMEBREW_PREFIX", "Homebrew Ruby"])
  assert.deepEqual(cfg.system.map((x) => x.key), ["CPU", "macOS", "Rosetta 2"])
  assert.equal(cfg.homebrew[2].value, "/opt/homebrew")
})

test("inventoryToSyncLists keeps explicitly requested formulae even when another formula depends on them", () => {
  const sample = {
    formulae: [
      {
        name: "python@3.13",
        full_name: "python@3.13",
        versions: { stable: "3.13.2" },
        installed: [{ version: "3.13.2", installed_on_request: true }],
      },
      {
        name: "yt-dlp",
        full_name: "yt-dlp",
        versions: { stable: "2026.1.1" },
        installed: [{ version: "2026.1.1", installed_on_request: true }],
      },
      {
        name: "pcre2",
        full_name: "pcre2",
        versions: { stable: "10.44" },
        installed: [{ version: "10.44", installed_on_request: false }],
      },
    ],
    casks: [],
  }
  // `brew leaves` omits python@3.13 because yt-dlp depends on it
  const parsed = parseInstalledInfo(sample, new Set(["yt-dlp"]))
  const lists = inventoryToSyncLists({ taps: [], leaves: ["yt-dlp"], ...parsed }, { leavesOnly: true })
  assert.deepEqual(lists.formulae, ["python@3.13", "yt-dlp"])
  assert.deepEqual(lists.allFormulae, ["pcre2", "python@3.13", "yt-dlp"])
})

test("shortName normalization, tap directory resolution, and install timestamps work across layouts", async (t) => {
  const parsed = parseInstalledInfo({
    formulae: [{ full_name: "anomalyco/tap/opencode", installed: [{ version: "1.0.0", installed_on_request: true }] }],
    casks: [{ full_token: "nikitabobko/tap/aerospace", installed: "0.18.0", version: "0.18.0" }],
  })
  assert.equal(parsed.formulae[0].shortName, "opencode")
  assert.equal(parsed.casks[0].shortName, "aerospace")

  const intelRoot = await mkdtemp(path.join(os.tmpdir(), "brew-intel-taps-"))
  t.after(() => rm(intelRoot, { recursive: true, force: true }))
  const tapsRoot = path.join(intelRoot, "Homebrew", "Library", "Taps")
  const sampleTap = tapDir(tapsRoot, "AnomalyCo/Tap")
  await mkdir(sampleTap, { recursive: true })

  assert.equal(resolveTapsDir(intelRoot), tapsRoot)
  const ts = await birthtimeIso(sampleTap)
  assert.ok(ts && Number.isFinite(Date.parse(ts)))
})
