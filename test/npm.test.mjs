import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { assertValidNpmNames, attachNpmInstallTimes, isVersionNewer, parseGlobalNpmList, parseGlobalNpmOutdated } from "../lib/npm.mjs"
import { computeDiff, normalizeOptions } from "../lib/sync.mjs"

test("parseGlobalNpmList parses scoped and unscoped globals while excluding npm and corepack", () => {
  const sample = {
    name: "lib",
    dependencies: {
      "@opencode/browse": { version: "0.5.1" },
      "agy-byom": { version: "1.5.11" },
      "npm": { version: "12.2.3" },
      "corepack": { version: "0.31.0" },
    },
  }
  const list = parseGlobalNpmList(sample)
  assert.deepEqual(list.map((p) => p.name), ["@opencode/browse", "agy-byom"])
  assert.equal(list[0].version, "0.5.1")
  assert.equal(list[0].kind, "npm")
})

test("assertValidNpmNames validates scoped names and rejects unsafe inputs", () => {
  assert.deepEqual(assertValidNpmNames(["typescript", "@openai/codex", "typescript"]), ["typescript", "@openai/codex"])
  assert.throws(() => assertValidNpmNames(["npm"]), /Invalid npm package/)
  assert.throws(() => assertValidNpmNames(["--global"]), /Invalid npm package/)
  assert.throws(() => assertValidNpmNames(["pkg;whoami"]), /Invalid npm package/)
})

test("isVersionNewer compares SemVer versions accurately", () => {
  assert.equal(isVersionNewer("1.5.13", "1.5.11"), true)
  assert.equal(isVersionNewer("2.0.0", "1.9.9"), true)
  assert.equal(isVersionNewer("1.5.13", "1.5.13"), false)
  assert.equal(isVersionNewer("1.5.11", "1.5.13"), false)
  assert.equal(isVersionNewer("1.6.0", "1.6.0-beta.1"), true)
  assert.equal(isVersionNewer("1.6.0-beta.1", "1.6.0"), false)
  assert.equal(isVersionNewer("1.6.0-beta.2", "1.6.0-beta.1"), true)
  assert.equal(isVersionNewer("1.5.11", "1.6.0-beta.1"), false)
  assert.equal(isVersionNewer("", "1.0.0"), false)
})

test("parseGlobalNpmOutdated handles valid, error, and malformed outputs safely", () => {
  const valid = JSON.stringify({
    "agy-byom": { current: "1.5.11", wanted: "1.5.13", latest: "1.5.13", dependent: "global" },
    npm: { current: "12.0.0", wanted: "12.2.3", latest: "12.2.3" },
  })
  const map = parseGlobalNpmOutdated(valid)
  assert.equal(map.size, 1)
  assert.deepEqual(map.get("agy-byom"), { current: "1.5.11", latest: "1.5.13" })

  // npm error JSON payload (e.g. offline) should yield empty map
  const errPayload = JSON.stringify({ error: { code: "ENOTFOUND", summary: "network error" } })
  assert.equal(parseGlobalNpmOutdated(errPayload).size, 0)
  assert.equal(parseGlobalNpmOutdated("not json").size, 0)
  assert.equal(parseGlobalNpmOutdated("").size, 0)
})

test("parseGlobalNpmList only marks packages outdated when latest is strictly newer", () => {
  const installed = {
    name: "lib",
    dependencies: {
      "@opencode/browse": { version: "0.5.1" },
      "agy-byom": { version: "1.5.13" },
      "context-mode": { version: "2.2.20" },
      "canary-pkg": { version: "2.0.0-beta.1" },
    },
  }
  const outdated = {
    "@opencode/browse": { current: "0.5.1", latest: "0.5.1" },
    "context-mode": { current: "2.2.20", latest: "2.2.23" },
    "canary-pkg": { current: "2.0.0-beta.1", latest: "1.9.0" },
  }
  const list = parseGlobalNpmList(installed, outdated)
  const byName = Object.fromEntries(list.map((p) => [p.name, p]))
  assert.equal(byName["@opencode/browse"].outdated, false)
  assert.equal(byName["@opencode/browse"].latestVersion, "")
  assert.equal(byName["agy-byom"].outdated, false)
  assert.equal(byName["agy-byom"].latestVersion, "")
  assert.equal(byName["context-mode"].outdated, true)
  assert.equal(byName["context-mode"].latestVersion, "2.2.23")
  assert.equal(byName["canary-pkg"].outdated, false)
  assert.equal(byName["canary-pkg"].latestVersion, "")
})

test("computeDiff syncs global npm packages and respects ignore list", () => {
  const local = { taps: [], formulae: [], casks: [], npm: ["agy-byom", "tsx", "local-only"] }
  const opts = normalizeOptions({
    manifest: { npm: ["agy-byom", "@openai/codex"] },
    ignore: { npm: ["local-only"] },
  })
  const diff = computeDiff(local, opts)
  assert.deepEqual(diff.npm.missing, ["@openai/codex"])
  assert.deepEqual(diff.npm.extra, ["tsx"])
  assert.deepEqual(diff.npm.synced, ["agy-byom"])
  assert.deepEqual(diff.npm.ignored, ["local-only"])
})

test("attachNpmInstallTimes records on-disk install timestamps for scoped and unscoped npm globals", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "brew-sync-npm-ts-"))
  try {
    const fakeBin = path.join(root, "bin", "npm")
    const pkg1Dir = path.join(root, "lib", "node_modules", "ms")
    const pkg2Dir = path.join(root, "lib", "node_modules", "@opencode", "browse")
    await mkdir(path.dirname(fakeBin), { recursive: true })
    await mkdir(pkg1Dir, { recursive: true })
    await mkdir(pkg2Dir, { recursive: true })
    await writeFile(path.join(pkg1Dir, "package.json"), "{}\n")
    await writeFile(path.join(pkg2Dir, "package.json"), "{}\n")

    const pkgs = [{ name: "ms" }, { name: "@opencode/browse" }, { name: "missing-pkg" }]
    await attachNpmInstallTimes(fakeBin, pkgs)
    assert.ok(Number.isFinite(Date.parse(pkgs[0].installedAt)))
    assert.ok(Number.isFinite(Date.parse(pkgs[1].installedAt)))
    assert.equal(pkgs[2].installedAt, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
