// AI CLI runner for Homebrew & npm maintenance tasks.
// Primary runner is OpenCode (`opencode`), with selectable support for Claude Code (`claude`)
// and Codex CLI (`codex`), plus dynamic OpenCode sub-agent discovery and multi-turn sessions.

import { execFile, spawn } from "node:child_process"
import { accessSync, constants as fsConstants } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export const AI_PROVIDER_IDS = Object.freeze(["opencode", "claude", "codex"])

const PROVIDER_CANDIDATES = {
  opencode: [
    () => process.env.OPENCODE_BIN,
    () => "/opt/homebrew/bin/opencode",
    () => "/usr/local/bin/opencode",
    () => path.join(os.homedir(), ".opencode", "bin", "opencode"),
    () => path.join(os.homedir(), ".local", "bin", "opencode"),
  ],
  claude: [
    () => process.env.CLAUDE_BIN,
    () => "/opt/homebrew/bin/claude",
    () => "/usr/local/bin/claude",
    () => path.join(os.homedir(), ".claude", "local", "claude"),
    () => path.join(os.homedir(), ".local", "bin", "claude"),
  ],
  codex: [
    () => process.env.CODEX_BIN,
    () => "/opt/homebrew/bin/codex",
    () => "/usr/local/bin/codex",
    () => path.join(os.homedir(), ".local", "bin", "codex"),
  ],
}

const VALID_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/#@-]{0,127}$/
const VALID_AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const VALID_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const VALID_TASK_ID_RE = /^ai-[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export const DEFAULT_AI_CONFIG = Object.freeze({
  provider: "opencode",
  model: "",
  agent: "",
  autoApprove: true,
  archived: false,
})

export const AI_TASK_PRESETS = Object.freeze([
  {
    id: "smart-upgrade",
    title: {
      en: "AI Smart Upgrade (32-Segment + Quarantine Fix + Doctor + npm)",
      zh: "AI 智能全面更新（32 段并行 + 隔离修复 + Doctor + npm）",
      "zh-TW": "AI 智慧全面更新（32 段並行 + 隔離修復 + Doctor + npm）",
      ja: "AI スマート一括更新（32分割DL + 隔離解除 + Doctor + npm）",
    },
    description: {
      en: "Upgrade all Homebrew formulae & casks with 32-segment Range parallel downloads + SHA-256 verification, pipeline cask upgrades as each finishes downloading, clear macOS quarantine flags, run brew doctor, and upgrade all global npm packages.",
      zh: "更新全部 Homebrew（含 Cask）与全局 npm 包；慢速包改用 32 段 Range 并行下载 + SHA-256 校验放入缓存；Cask 边下边装无需全等；自动修复 macOS 不安全/隔离标记；最后执行 brew doctor 巡检。",
      "zh-TW": "更新全部 Homebrew（含 Cask）與全域 npm 套件；慢速套件改用 32 段 Range 並行下載 + SHA-256 校驗放入快取；Cask 邊下邊裝無需全等；自動修復 macOS 不安全/隔離標記；最後執行 brew doctor 巡檢。",
      ja: "Homebrew（Cask含む）とグローバル npm を一括更新。遅いパッケージは32分割 Range 並列DL + SHA-256 検証でキャッシュ投入し、Cask はDL完了順に並列更新、macOS 隔離属性を修復し、最後に brew doctor を実行します。",
    },
    prompt: [
      "Perform a complete, fast, and safe Homebrew + global npm upgrade on this Mac following all 6 requirements below:",
      "",
      "1. Update Homebrew metadata (`brew update`) and inspect all outdated formulae and casks (`brew outdated --verbose` and `brew outdated --cask --greedy-auto-updates --verbose` / `brew outdated --cask --verbose`). Upgrade both formulae and casks.",
      "2. For packages or casks whose single-connection download is slow or large (>20MB), accelerate downloads using 32-segment HTTP Range parallel downloading (use `aria2c -x 16 -s 32` if available, or a clean Python 32-part Range downloader script), verify the downloaded file's SHA-256 checksum against the formula/cask metadata, place it at the exact Homebrew cache path (`brew --cache <pkg>` / `$(brew --cache)/downloads/...`), and then run `brew upgrade` so Homebrew uses the verified cached file directly.",
      "3. For cask packages, pipeline downloading and upgrading: as soon as one cask finishes downloading and passes SHA-256 verification, immediately run `brew upgrade --cask <name>` for it while continuing to download the remaining casks in parallel — do NOT wait for all casks to finish downloading before upgrading.",
      "4. After installing/upgrading casks, check newly updated apps in `/Applications` for macOS Gatekeeper / quarantine flags (`com.apple.quarantine`) that cause macOS to mark apps as unsafe or damaged, and clear them safely with `xattr -dr com.apple.quarantine <app>`.",
      "5. Once Homebrew upgrades complete, run `brew doctor`, review all warnings, fix safe/obvious issues if any, and report any warnings that require manual attention.",
      "6. Upgrade all outdated global npm packages (`npm outdated -g --json` -> `npm install -g <pkg>@latest`, excluding `npm` and `corepack`).",
      "",
      "Finally, print a clear concise summary of: upgraded formulae, upgraded casks (noting which used 32-segment parallel download), quarantine fixes applied, `brew doctor` result, and upgraded global npm packages.",
    ].join("\n"),
  },
  {
    id: "fix-quarantine",
    title: {
      en: "Fix macOS Unsafe / Quarantine Apps",
      zh: "修复 macOS 应用不安全 / 隔离标记",
      "zh-TW": "修復 macOS 應用程式不安全 / 隔離標記",
      ja: "macOS 隔離・未確認アプリの修復",
    },
    description: {
      en: "Scan Homebrew-managed cask apps in /Applications for com.apple.quarantine attributes and repair Gatekeeper launch blocks safely.",
      zh: "扫描 /Applications 中由 Homebrew Cask 安装的应用，清理 com.apple.quarantine 隔离标记并修复无法打开的问题。",
      "zh-TW": "掃描 /Applications 中由 Homebrew Cask 安裝的應用程式，清理 com.apple.quarantine 隔離標記並修復無法開啟的問題。",
      ja: "/Applications 内の Homebrew Cask アプリの com.apple.quarantine 属性を検査し、起動ブロックを安全に修復します。",
    },
    prompt: [
      "Inspect all Homebrew Cask installed apps in `/Applications` (and `~/Applications` if present) for macOS `com.apple.quarantine` extended attributes.",
      "For each Homebrew-managed app that has `com.apple.quarantine`, safely remove the quarantine attribute using `xattr -dr com.apple.quarantine <app_path>` and verify with `xattr -l`.",
      "Print a concise summary listing every app checked and fixed.",
    ].join("\n"),
  },
  {
    id: "doctor-fix",
    title: {
      en: "Diagnose & Repair (brew doctor)",
      zh: "深度诊断与自动修复（brew doctor）",
      "zh-TW": "深度診斷與自動修復（brew doctor）",
      ja: "診断と自動修復（brew doctor）",
    },
    description: {
      en: "Run brew doctor, analyze every warning, safely fix resolvable issues (broken symlinks, unlinked kegs, stale files), and report remaining items.",
      zh: "运行 brew doctor 并逐条分析警告，自动修复安全可处理项（断链、未链接 keg、过期缓存等），其余项给出清晰建议。",
      "zh-TW": "執行 brew doctor 並逐條分析警告，自動修復安全可處理項目（斷鏈、未連結 keg、過期快取等），其餘項目提供清楚建議。",
      ja: "brew doctor を実行して各警告を分析し、安全に修復できる問題（壊れたシンボリックリンクやキャッシュ等）を修復して結果を報告します。",
    },
    prompt: [
      "Run `brew doctor` and carefully analyze every warning reported.",
      "Safely fix straightforward, non-destructive issues (such as broken symlinks via `brew cleanup`, unlinked formulae if safe, or stale cask/download files).",
      "Do NOT delete user data or forcefully remove packages required by other software.",
      "Re-run `brew doctor` after fixes and summarize what was fixed and what (if anything) remains.",
    ].join("\n"),
  },
  {
    id: "cleanup-audit",
    title: {
      en: "Cleanup & Disk Space Audit",
      zh: "空间清理与冗余包巡检",
      "zh-TW": "空間清理與冗餘套件巡檢",
      ja: "クリーンアップとディスク使用量監査",
    },
    description: {
      en: "Clean outdated Homebrew downloads/versions, check unused orphan dependencies, and report reclaimed disk space.",
      zh: "清理 Homebrew 旧版本与下载缓存、检查未使用的孤立依赖并报告释放的磁盘空间。",
      "zh-TW": "清理 Homebrew 舊版本與下載快取、檢查未使用的孤立相依並報告釋放的磁碟空間。",
      ja: "古い Homebrew バージョンやキャッシュを整理し、不要な依存関係を確認して解放された容量を報告します。",
    },
    prompt: [
      "Audit Homebrew disk usage (`du -sh $(brew --cache)` and `brew cleanup --dry-run`), then run `brew cleanup --prune=all` to remove old versions and stale downloads.",
      "Also run `brew autoremove --dry-run` to list any orphaned dependencies (do NOT remove anything that looks actively needed without verifying).",
      "Report the disk space reclaimed and any recommended follow-up actions.",
    ].join("\n"),
  },
])

function isExecutable(filePath) {
  if (!filePath) return false
  try {
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findAiBinary(provider = "opencode") {
  const id = AI_PROVIDER_IDS.includes(provider) ? provider : "opencode"
  for (const getCandidate of PROVIDER_CANDIDATES[id] || []) {
    const c = getCandidate()
    if (c && isExecutable(c)) return c
  }
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const candidate = path.join(dir, id)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

export function findOpenCodeBinary() {
  return findAiBinary("opencode")
}

export function aiEnv(binPath) {
  const binDir = binPath ? path.dirname(binPath) : ""
  const existing = (process.env.PATH || "").split(path.delimiter).filter(Boolean)
  const merged = []
  for (const dir of [
    binDir,
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    path.join(os.homedir(), ".opencode", "bin"),
    path.join(os.homedir(), ".local", "bin"),
    "/usr/bin",
    "/bin",
    ...existing,
  ]) {
    if (dir && !merged.includes(dir)) merged.push(dir)
  }
  return {
    ...process.env,
    PATH: merged.join(path.delimiter),
    NO_COLOR: "1",
    HOMEBREW_NO_ENV_HINTS: "1",
  }
}

export function normalizeAiConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {}
  const provider = AI_PROVIDER_IDS.includes(c.provider) ? c.provider : DEFAULT_AI_CONFIG.provider
  const model = typeof c.model === "string" ? c.model.trim() : ""
  const agent = typeof c.agent === "string" ? c.agent.trim() : ""
  return {
    provider,
    model: VALID_MODEL_RE.test(model) ? model : "",
    agent: VALID_AGENT_RE.test(agent) ? agent : "",
    autoApprove: c.autoApprove !== false,
    archived: Boolean(c.archived),
  }
}

function clampTaskHours(val) {
  if (val === undefined || val === null || val === "") return 0
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.min(Math.round(n), 720)
}

export function normalizeAiTask(raw) {
  if (!raw || typeof raw !== "object") return null
  const id = typeof raw.id === "string" ? raw.id.trim() : ""
  const name = typeof raw.name === "string" ? raw.name.replace(/[\r\n]+/g, " ").trim().slice(0, 80) : ""
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim().slice(0, 32_000) : ""
  if (!VALID_TASK_ID_RE.test(id) || !name || !prompt) return null
  const cfg = normalizeAiConfig(raw)
  return {
    id,
    name,
    prompt,
    provider: cfg.provider,
    agent: cfg.agent,
    model: cfg.model,
    autoApprove: cfg.autoApprove,
    archived: cfg.archived,
    intervalHours: clampTaskHours(raw.intervalHours),
    createdAt: typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : new Date().toISOString(),
  }
}

export function normalizeAiTasks(rawList) {
  if (!Array.isArray(rawList)) return []
  const seen = new Set()
  const out = []
  for (const item of rawList) {
    const clean = normalizeAiTask(item)
    if (!clean || seen.has(clean.id)) continue
    seen.add(clean.id)
    out.push(clean)
    if (out.length >= 30) break
  }
  return out
}

export function getPresetById(id) {
  if (typeof id !== "string" || !id.trim()) return null
  return AI_TASK_PRESETS.find((p) => p.id === id.trim()) || null
}

/**
 * Parse `opencode debug agents` JSON output into selectable primary agents.
 */
export function parseOpenCodeAgents(rawJson) {
  let list
  try {
    list = typeof rawJson === "string" ? JSON.parse(rawJson || "[]") : rawJson
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list
    .filter((a) => a && typeof a.id === "string" && VALID_AGENT_RE.test(a.id) && !a.hidden && a.mode !== "subagent")
    .map((a) => ({
      id: a.id,
      name: typeof a.name === "string" && a.name.trim() ? a.name.trim() : a.id,
      description: typeof a.description === "string" ? a.description.trim() : "",
    }))
}

export function buildOpenCodeArgs({
  prompt,
  model = "",
  agent = "",
  title = "",
  autoApprove = true,
  archived = false,
  sessionId = "",
  continueSession = false,
} = {}) {
  const cleanPrompt = String(prompt || "").trim()
  if (!cleanPrompt) {
    throw new Error("AI task prompt cannot be empty")
  }
  if (cleanPrompt.length > 32_000) {
    throw new Error("AI task prompt is too long (max 32,000 characters)")
  }
  const args = ["run"]
  if (autoApprove !== false) args.push("--auto")
  if (archived) args.push("--archived")
  const cleanSession = String(sessionId || "").trim()
  if (cleanSession) {
    if (!VALID_SESSION_RE.test(cleanSession)) {
      throw new Error(`Invalid session ID: ${JSON.stringify(cleanSession)}`)
    }
    args.push("--session", cleanSession)
  } else if (continueSession) {
    args.push("--continue")
  }
  const cleanModel = String(model || "").trim()
  if (cleanModel) {
    if (!VALID_MODEL_RE.test(cleanModel)) {
      throw new Error(`Invalid OpenCode model name: ${JSON.stringify(cleanModel)}`)
    }
    args.push("--model", cleanModel)
  }
  const cleanAgent = String(agent || "").trim()
  if (cleanAgent) {
    if (!VALID_AGENT_RE.test(cleanAgent)) {
      throw new Error(`Invalid OpenCode agent name: ${JSON.stringify(cleanAgent)}`)
    }
    args.push("--agent", cleanAgent)
  }
  const cleanTitle = String(title || "").replace(/[\r\n]+/g, " ").trim().slice(0, 120)
  if (cleanTitle && !continueSession && !cleanSession) {
    args.push("--title", cleanTitle)
  }
  args.push(cleanPrompt)
  return args
}

export function buildAiArgs({
  provider = "opencode",
  prompt,
  model = "",
  agent = "",
  title = "",
  autoApprove = true,
  archived = false,
  sessionId = "",
  continueSession = false,
} = {}) {
  const id = AI_PROVIDER_IDS.includes(provider) ? provider : "opencode"
  const cleanPrompt = String(prompt || "").trim()
  if (!cleanPrompt) {
    throw new Error("AI task prompt cannot be empty")
  }
  if (cleanPrompt.length > 32_000) {
    throw new Error("AI task prompt is too long (max 32,000 characters)")
  }
  const cleanModel = String(model || "").trim()
  if (cleanModel && !VALID_MODEL_RE.test(cleanModel)) {
    throw new Error(`Invalid model name: ${JSON.stringify(cleanModel)}`)
  }
  const cleanSession = String(sessionId || "").trim()
  if (cleanSession && !VALID_SESSION_RE.test(cleanSession)) {
    throw new Error(`Invalid session ID: ${JSON.stringify(cleanSession)}`)
  }

  if (id === "opencode") {
    return {
      provider: "opencode",
      args: buildOpenCodeArgs({ prompt: cleanPrompt, model: cleanModel, agent, title, autoApprove, archived, sessionId: cleanSession, continueSession }),
    }
  }

  if (id === "claude") {
    const args = ["-p"]
    if (autoApprove !== false) args.push("--dangerously-skip-permissions")
    if (cleanModel) args.push("--model", cleanModel)
    if (cleanSession) args.push("--resume", cleanSession)
    else if (continueSession) args.push("--continue")
    args.push(cleanPrompt)
    return { provider: "claude", args }
  }

  // codex
  const args = ["exec"]
  if (continueSession) {
    args.push("resume", "--last")
  } else {
    if (autoApprove !== false) args.push("--full-auto")
  }
  if (cleanModel) args.push("--model", cleanModel)
  args.push(cleanPrompt)
  return { provider: "codex", args }
}

async function probeProvider(id) {
  const bin = findAiBinary(id)
  const displayNames = { opencode: "OpenCode", claude: "Claude Code", codex: "Codex CLI" }
  if (!bin) {
    return { id, name: displayNames[id] || id, installed: false, path: "", version: "", agents: [] }
  }
  let version = ""
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], { env: aiEnv(bin), timeout: 6_000 })
    version = String(stdout || "").trim().split(/\r?\n/)[0].replace(/^(opencode|codex-cli)\s+/i, "").trim()
  } catch {}

  let agents = []
  if (id === "opencode") {
    try {
      const { stdout } = await execFileAsync(bin, ["debug", "agents"], { env: aiEnv(bin), timeout: 6_000 })
      agents = parseOpenCodeAgents(stdout)
    } catch {}
    if (agents.length === 0) {
      agents = [
        { id: "build", name: "Build", description: "Default execution agent" },
        { id: "plan", name: "Plan", description: "Read-only planning agent" },
      ]
    }
  }

  return { id, name: displayNames[id] || id, installed: true, path: bin, version, agents }
}

export async function getAiInfo() {
  const providers = await Promise.all(AI_PROVIDER_IDS.map((id) => probeProvider(id)))
  const opencode = providers.find((p) => p.id === "opencode")
  const firstInstalled = providers.find((p) => p.installed)
  return {
    opencode,
    providers,
    defaultProvider: opencode?.installed ? "opencode" : (firstInstalled?.id || "opencode"),
  }
}

export async function runAiTask({ provider = "opencode", args }, { timeout = 30 * 60 * 1000, maxBuffer = 32 * 1024 * 1024, cwd = os.homedir() } = {}) {
  const id = AI_PROVIDER_IDS.includes(provider) ? provider : "opencode"
  const bin = findAiBinary(id)
  if (!bin) {
    throw new Error(`${id} CLI is not installed on this machine`)
  }
  const { stdout, stderr } = await execFileAsync(bin, args, {
    cwd,
    env: aiEnv(bin),
    timeout,
    maxBuffer,
  })
  return { stdout, stderr, bin, provider: id }
}

export function spawnAi(args, { provider = "opencode", cwd = os.homedir() } = {}) {
  const id = AI_PROVIDER_IDS.includes(provider) ? provider : "opencode"
  const bin = findAiBinary(id)
  if (!bin) {
    throw new Error(`${id} CLI is not installed on this machine`)
  }
  return spawn(bin, args, { cwd, env: aiEnv(bin), stdio: ["ignore", "pipe", "pipe"] })
}
