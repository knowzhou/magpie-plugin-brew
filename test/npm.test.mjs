import assert from "node:assert/strict"
import test from "node:test"
import { assertValidNpmNames, parseGlobalNpmList } from "../lib/npm.mjs"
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
