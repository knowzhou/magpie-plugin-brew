import assert from "node:assert/strict"
import test from "node:test"
import { assertValidNames, inventoryToSyncLists, parseInstalledInfo, parseServicesList } from "../lib/brew.mjs"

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
