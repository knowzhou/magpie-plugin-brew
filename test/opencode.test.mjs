import assert from "node:assert/strict"
import test from "node:test"
import {
  AI_TASK_PRESETS,
  buildAiArgs,
  getPresetById,
  normalizeAiConfig,
  parseOpenCodeAgents,
} from "../lib/opencode.mjs"

test("AI_TASK_PRESETS includes smart-upgrade with 4-language metadata and all 6 workflow requirements", () => {
  const smart = getPresetById("smart-upgrade")
  assert.ok(smart)
  for (const lang of ["en", "zh", "zh-TW", "ja"]) {
    assert.ok(smart.title[lang], `missing title for ${lang}`)
    assert.ok(smart.description[lang], `missing description for ${lang}`)
  }
  assert.match(smart.prompt, /32-segment/i)
  assert.match(smart.prompt, /SHA-256/i)
  assert.match(smart.prompt, /cask/i)
  assert.match(smart.prompt, /quarantine/i)
  assert.match(smart.prompt, /brew doctor/i)
  assert.match(smart.prompt, /npm/i)
  assert.ok(AI_TASK_PRESETS.length >= 4)
})

test("parseOpenCodeAgents extracts visible primary agents and skips hidden/subagent entries", () => {
  const sample = JSON.stringify([
    { id: "build", name: "Build", mode: "primary", hidden: false, description: "Default agent" },
    { id: "plan", name: "Plan", mode: "primary", hidden: false, description: "Planning agent" },
    { id: "explore", name: "Explore", mode: "subagent", hidden: false },
    { id: "internal", name: "Internal", mode: "primary", hidden: true },
  ])
  const agents = parseOpenCodeAgents(sample)
  assert.deepEqual(agents.map((a) => a.id), ["build", "plan"])
  assert.equal(agents[0].name, "Build")
})

test("buildAiArgs constructs valid CLI invocations for opencode, claude, and codex and rejects unsafe inputs", () => {
  const oc = buildAiArgs({
    provider: "opencode",
    prompt: "Update all brew packages",
    agent: "build",
    model: "anthropic/claude-sonnet-4-5",
    title: "Brew Upgrade",
    autoApprove: true,
  })
  assert.equal(oc.provider, "opencode")
  assert.deepEqual(oc.args, [
    "run",
    "--auto",
    "--model",
    "anthropic/claude-sonnet-4-5",
    "--agent",
    "build",
    "--title",
    "Brew Upgrade",
    "Update all brew packages",
  ])

  const ocFollow = buildAiArgs({
    provider: "opencode",
    prompt: "Now run brew doctor",
    continueSession: true,
    autoApprove: true,
  })
  assert.ok(ocFollow.args.includes("--continue"))

  const cl = buildAiArgs({
    provider: "claude",
    prompt: "Fix quarantine",
    continueSession: true,
    autoApprove: true,
  })
  assert.equal(cl.provider, "claude")
  assert.deepEqual(cl.args, ["-p", "--dangerously-skip-permissions", "--continue", "Fix quarantine"])

  const cx = buildAiArgs({
    provider: "codex",
    prompt: "Upgrade npm globals",
    autoApprove: true,
  })
  assert.equal(cx.provider, "codex")
  assert.deepEqual(cx.args, ["exec", "--full-auto", "Upgrade npm globals"])

  const cxFollow = buildAiArgs({
    provider: "codex",
    prompt: "Summarize",
    continueSession: true,
  })
  assert.deepEqual(cxFollow.args, ["exec", "resume", "--last", "Summarize"])

  assert.throws(() => buildAiArgs({ prompt: "   " }), /cannot be empty/)
  assert.throws(() => buildAiArgs({ prompt: "ok", agent: "--evil" }), /Invalid OpenCode agent/)
  assert.throws(() => buildAiArgs({ prompt: "ok", model: "bad;rm -rf /" }), /Invalid model/)
})

test("normalizeAiConfig sanitizes provider, agent, and model safely", () => {
  const clean = normalizeAiConfig({ provider: "claude", agent: "build", model: "openai/gpt-5", autoApprove: false })
  assert.deepEqual(clean, { provider: "claude", agent: "build", model: "openai/gpt-5", autoApprove: false, archived: false })

  const bad = normalizeAiConfig({ provider: "unknown", agent: "../bad", model: "bad model" })
  assert.deepEqual(bad, { provider: "opencode", agent: "", model: "", autoApprove: true, archived: false })
})
