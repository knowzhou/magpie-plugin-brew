// Homebrew CLI wrapper for macOS (and Linuxbrew fallback).
// Resolves the brew binary reliably even when launched from GUI/LaunchAgent with a minimal PATH.

import { execFile, spawn } from "node:child_process"
import { accessSync, existsSync, constants as fsConstants } from "node:fs"
import { stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { getNpmInventory } from "./npm.mjs"
import { isValidPackageName, isValidTap, shortName, uniqueSorted } from "./sync.mjs"

const execFileAsync = promisify(execFile)

const DEFAULT_CANDIDATES = [
  "/opt/homebrew/bin/brew",
  "/usr/local/bin/brew",
  "/home/linuxbrew/.linuxbrew/bin/brew",
]

function isExecutable(filePath) {
  if (!filePath) return false
  try {
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Locate the Homebrew executable path, or null if not installed.
 */
export function findBrewBinary() {
  if (process.env.HOMEBREW_BIN && isExecutable(process.env.HOMEBREW_BIN)) {
    return process.env.HOMEBREW_BIN
  }
  for (const candidate of DEFAULT_CANDIDATES) {
    if (isExecutable(candidate)) return candidate
  }
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "brew")
    if (isExecutable(candidate)) return candidate
  }
  return null
}

/**
 * Build a clean environment for spawning brew commands.
 */
export function brewEnv(brewBin) {
  const binDir = brewBin ? path.dirname(brewBin) : ""
  const existing = (process.env.PATH || "").split(path.delimiter).filter(Boolean)
  const merged = []
  for (const dir of [binDir, "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", ...existing]) {
    if (dir && !merged.includes(dir)) merged.push(dir)
  }
  return {
    ...process.env,
    PATH: merged.join(path.delimiter),
    HOMEBREW_NO_AUTO_UPDATE: process.env.HOMEBREW_NO_AUTO_UPDATE ?? "1",
    HOMEBREW_NO_ENV_HINTS: "1",
    HOMEBREW_COLOR: "0",
    NONINTERACTIVE: "1",
  }
}

export async function runBrew(args, { timeout = 60_000, maxBuffer = 32 * 1024 * 1024, envExtra = null } = {}) {
  const bin = findBrewBinary()
  if (!bin) {
    throw new Error("Homebrew is not installed on this machine (brew not found in /opt/homebrew/bin, /usr/local/bin, or PATH)")
  }
  const env = envExtra ? { ...brewEnv(bin), ...envExtra } : brewEnv(bin)
  const { stdout, stderr } = await execFileAsync(bin, args, {
    env,
    timeout,
    maxBuffer,
  })
  return { stdout, stderr, bin }
}

/**
 * Spawn a streaming brew command (used by the job runner).
 */
export function spawnBrew(args, { envExtra = null } = {}) {
  const bin = findBrewBinary()
  if (!bin) {
    throw new Error("Homebrew is not installed on this machine")
  }
  const env = envExtra ? { ...brewEnv(bin), ...envExtra } : brewEnv(bin)
  return spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] })
}

/**
 * Parse `brew info --json=v2 --installed` output into clean normalized objects.
 */
export function parseInstalledInfo(rawJson, leavesSet = null) {
  const data = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson
  const rawFormulae = Array.isArray(data?.formulae) ? data.formulae : []
  const rawCasks = Array.isArray(data?.casks) ? data.casks : []

  const formulae = rawFormulae.map((f) => {
    const installedList = Array.isArray(f.installed) ? f.installed : []
    const latestInstalled = installedList[installedList.length - 1] || {}
    const fullName = f.full_name || f.name
    const isLeaf = leavesSet ? (leavesSet.has(fullName) || leavesSet.has(f.name)) : Boolean(latestInstalled.installed_on_request)
    return {
      name: fullName,
      shortName: shortName(f.name || fullName),
      tap: f.tap || "homebrew/core",
      desc: f.desc || "",
      homepage: f.homepage || "",
      version: latestInstalled.version || f.versions?.stable || "",
      latestVersion: f.versions?.stable || "",
      outdated: Boolean(f.outdated),
      installedOnRequest: Boolean(latestInstalled.installed_on_request),
      isLeaf,
      kind: "formula",
    }
  }).sort((a, b) => a.name.localeCompare(b.name))

  const casks = rawCasks.map((c) => {
    const fullToken = c.full_token || c.token
    const displayName = Array.isArray(c.name) && c.name.length > 0 ? c.name[0] : fullToken
    return {
      name: fullToken,
      shortName: shortName(c.token || fullToken),
      displayName,
      tap: c.tap || "homebrew/cask",
      desc: c.desc || "",
      homepage: c.homepage || "",
      version: typeof c.installed === "string" ? c.installed : (c.version || ""),
      latestVersion: c.version || "",
      outdated: Boolean(c.outdated),
      kind: "cask",
    }
  }).sort((a, b) => a.name.localeCompare(b.name))

  return { formulae, casks }
}

/**
 * Return basic Homebrew environment info.
 */
export async function getEnvironment() {
  const bin = findBrewBinary()
  const host = os.hostname().replace(/\.local$/, "")
  const base = {
    platform: process.platform,
    arch: process.arch,
    hostname: host,
    installed: Boolean(bin),
    brewPath: bin || "",
    version: "",
    prefix: "",
  }
  if (!bin) return base

  try {
    const [verRes, prefixRes] = await Promise.all([
      runBrew(["--version"], { timeout: 10_000 }),
      runBrew(["--prefix"], { timeout: 10_000 }),
    ])
    base.version = (verRes.stdout.split(/\r?\n/)[0] || "").replace(/^Homebrew\s+/i, "").trim()
    base.prefix = prefixRes.stdout.trim()
  } catch (err) {
    base.error = String(err?.message || err)
  }
  return base
}

/**
 * Directory creation time (ISO) or "" when unknown. Directory birthtime survives `brew upgrade`
 * (only version subdirectories change), so it reflects when the package was first installed.
 */
export async function birthtimeIso(dir) {
  if (!dir) return ""
  try {
    const st = await stat(dir)
    const ms = Number(st.birthtimeMs)
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : ""
  } catch {
    return ""
  }
}

/**
 * Resolve Homebrew's Taps directory. Apple Silicon keeps the repository at the prefix
 * (/opt/homebrew/Library/Taps) while Intel installs use /usr/local/Homebrew/Library/Taps.
 */
export function resolveTapsDir(prefix) {
  if (!prefix) return ""
  for (const dir of [path.join(prefix, "Library", "Taps"), path.join(prefix, "Homebrew", "Library", "Taps")]) {
    if (existsSync(dir)) return dir
  }
  return ""
}

export function tapDir(tapsDir, tap) {
  if (!tapsDir || typeof tap !== "string") return ""
  const [user, repo] = tap.split("/")
  if (!user || !repo) return ""
  return path.join(tapsDir, user.toLowerCase(), `homebrew-${repo.toLowerCase()}`)
}

async function attachInstallTimes(prefix, taps, formulae, casks) {
  const tapTimes = {}
  if (!prefix) return tapTimes
  const tapsDir = resolveTapsDir(prefix)
  await Promise.all([
    ...formulae.map(async (f) => {
      f.installedAt = await birthtimeIso(path.join(prefix, "Cellar", f.shortName))
    }),
    ...casks.map(async (c) => {
      c.installedAt = await birthtimeIso(path.join(prefix, "Caskroom", c.shortName))
    }),
    ...taps.map(async (t) => {
      const at = await birthtimeIso(tapDir(tapsDir, t))
      if (at) tapTimes[t] = at
    }),
  ])
  return tapTimes
}

/**
 * Load full local Homebrew inventory (taps, formulae, casks, leaves).
 */
export async function getLocalInventory() {
  const npmPromise = getNpmInventory()
  const env = await getEnvironment()
  if (!env.installed) {
    const npm = await npmPromise
    const npmOutdated = npm.packages.filter((p) => p.outdated).length
    return {
      env,
      npm,
      taps: [],
      formulae: [],
      casks: [],
      leaves: [],
      summary: { taps: 0, formulae: 0, leaves: 0, casks: 0, npm: npm.packages.length, outdated: npmOutdated },
    }
  }

  const [npm, tapRes, leavesRes, infoRes] = await Promise.all([
    npmPromise,
    runBrew(["tap"], { timeout: 15_000 }),
    runBrew(["leaves", "--installed-on-request"], { timeout: 20_000 }).catch(() => runBrew(["leaves"], { timeout: 20_000 })),
    runBrew(["info", "--json=v2", "--installed"], { timeout: 45_000 }),
  ])

  const taps = uniqueSorted(tapRes.stdout.split(/\r?\n/), isValidTap)
  const leaves = uniqueSorted(leavesRes.stdout.split(/\r?\n/), isValidPackageName)
  const leavesSet = new Set(leaves)
  const { formulae, casks } = parseInstalledInfo(infoRes.stdout, leavesSet)
  const brewPrefix = env.prefix || path.resolve(path.dirname(env.brewPath), "..")
  const tapInstalledAt = await attachInstallTimes(brewPrefix, taps, formulae, casks).catch(() => ({}))

  const outdated =
    formulae.filter((f) => f.outdated).length
    + casks.filter((c) => c.outdated).length
    + npm.packages.filter((p) => p.outdated).length

  return {
    env,
    npm,
    taps,
    tapInstalledAt,
    formulae,
    casks,
    leaves,
    summary: {
      taps: taps.length,
      formulae: formulae.length,
      leaves: leaves.length,
      casks: casks.length,
      npm: npm.packages.length,
      outdated,
    },
  }
}

/**
 * Extract the local package name lists used for sync diffing.
 */
export function inventoryToSyncLists(inventory, { leavesOnly = true } = {}) {
  const allFormulae = (inventory.formulae || []).map((f) => f.name)
  let formulae
  if (leavesOnly) {
    const requested = (inventory.formulae || [])
      .filter((f) => f.isLeaf || f.installedOnRequest)
      .map((f) => f.name)
    formulae = requested.length > 0 ? requested : (inventory.leaves || [])
  } else {
    formulae = allFormulae
  }
  const casks = (inventory.casks || []).map((c) => c.name)
  const taps = inventory.taps || []
  const npm = (inventory.npm?.packages || []).map((p) => p.name)
  const pick = (list) => {
    const out = {}
    for (const item of list || []) if (item?.installedAt) out[item.name] = item.installedAt
    return out
  }
  const installedAt = {
    taps: inventory.tapInstalledAt && typeof inventory.tapInstalledAt === "object" ? { ...inventory.tapInstalledAt } : {},
    formulae: pick(inventory.formulae),
    casks: pick(inventory.casks),
    npm: pick(inventory.npm?.packages),
  }
  return { taps, formulae, allFormulae, casks, npm, installedAt }
}

/**
 * Search Homebrew formulae and casks.
 */
export async function searchPackages(query) {
  const q = String(query || "").trim()
  if (!q) return { formulae: [], casks: [] }
  if (q.length > 80 || /[^\w@./+-]/.test(q)) {
    throw new Error("Search query may only contain letters, digits, and @ . / + - _")
  }
  const [fRes, cRes] = await Promise.all([
    runBrew(["search", "--formula", q], { timeout: 20_000 }).catch(() => ({ stdout: "" })),
    runBrew(["search", "--cask", q], { timeout: 20_000 }).catch(() => ({ stdout: "" })),
  ])
  const parseLines = (out) =>
    uniqueSorted(
      out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("==>") && !l.startsWith("Warning:") && isValidPackageName(l))
    ).slice(0, 40)

  return {
    formulae: parseLines(fRes.stdout),
    casks: parseLines(cRes.stdout),
  }
}

export const SERVICE_ACTIONS = new Set(["start", "stop", "restart", "run", "cleanup"])

/**
 * Parse `brew services list --json` output into normalized service records.
 */
export function parseServicesList(rawJson) {
  const data = typeof rawJson === "string" ? JSON.parse(rawJson || "[]") : (rawJson || [])
  if (!Array.isArray(data)) return []
  return data
    .filter((s) => s && typeof s.name === "string" && isValidPackageName(s.name))
    .map((s) => ({
      name: s.name,
      status: typeof s.status === "string" ? s.status : "none",
      user: typeof s.user === "string" ? s.user : "",
      file: typeof s.file === "string" ? s.file : "",
      exitCode: typeof s.exit_code === "number" ? s.exit_code : null,
    }))
    .sort((a, b) => {
      const aRun = a.status === "started" ? 0 : 1
      const bRun = b.status === "started" ? 0 : 1
      if (aRun !== bRun) return aRun - bRun
      return a.name.localeCompare(b.name)
    })
}

/**
 * Fetch Homebrew managed services (`brew services list --json`).
 */
export async function getBrewServices() {
  const bin = findBrewBinary()
  if (!bin) {
    return { supported: false, services: [], error: "Homebrew is not installed" }
  }
  try {
    const { stdout } = await runBrew(["services", "list", "--json"], { timeout: 20_000 })
    return { supported: true, services: parseServicesList(stdout) }
  } catch (err) {
    return { supported: false, services: [], error: String(err?.stderr || err?.message || err).trim() }
  }
}

/**
 * Parse `brew doctor` output into structured health status and warning cards.
 */
export function parseDoctorOutput(stdout = "", stderr = "", exitCode = 0) {
  const combined = [String(stdout || "").trim(), String(stderr || "").trim()].filter(Boolean).join("\n").trim()
  const warnings = []
  if (combined) {
    // Split on lines starting with "Warning:"
    const parts = combined.split(/(?=^Warning:\s*)/m)
    for (const part of parts) {
      const text = part.trim()
      if (!text || /^Your system is ready to brew\.?$/i.test(text) || /^Please note that these warnings are just used/i.test(text)) {
        continue
      }
      if (/^Warning:/i.test(text)) {
        const cleaned = text.replace(/^Warning:\s*/i, "")
        const lines = cleaned.split(/\r?\n/)
        const title = lines[0]?.trim() || "Warning"
        const body = lines.slice(1).join("\n").trim()
        warnings.push({ title, body })
      }
    }
  }
  const healthy = exitCode === 0 && warnings.length === 0
  return {
    healthy,
    exitCode: typeof exitCode === "number" ? exitCode : (healthy ? 0 : 1),
    warnings,
    raw: combined,
    checkedAt: new Date().toISOString(),
  }
}

/**
 * Run `brew doctor` diagnostics. Note that brew doctor exits with code 1 when warnings exist.
 */
export async function runBrewDoctor() {
  const bin = findBrewBinary()
  if (!bin) {
    return {
      healthy: false,
      exitCode: -1,
      warnings: [{ title: "Homebrew is not installed", body: "" }],
      raw: "Homebrew is not installed on this machine.",
      checkedAt: new Date().toISOString(),
    }
  }
  try {
    const { stdout, stderr } = await runBrew(["doctor"], { timeout: 60_000 })
    return parseDoctorOutput(stdout, stderr, 0)
  } catch (err) {
    const code = typeof err?.code === "number" ? err.code : 1
    return parseDoctorOutput(err?.stdout || "", err?.stderr || err?.message || "", code)
  }
}

const HOMEBREW_CONFIG_KEYS = new Set([
  "ORIGIN",
  "HEAD",
  "Last commit",
  "Branch",
  "Core tap JSON",
  "Core cask tap JSON",
  "Homebrew Ruby",
])

/**
 * Parse `brew config` output into Homebrew and System key-value groups.
 */
export function parseBrewConfig(stdout = "") {
  const raw = String(stdout || "").trim()
  const homebrew = []
  const system = []

  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(":")
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim()
    if (!key) continue
    if (key.startsWith("HOMEBREW_") || HOMEBREW_CONFIG_KEYS.has(key)) {
      homebrew.push({ key, value })
    } else {
      system.push({ key, value })
    }
  }

  return {
    homebrew,
    system,
    raw,
    checkedAt: new Date().toISOString(),
  }
}

/**
 * Run `brew config` and return structured Homebrew & System environment info.
 */
export async function getBrewConfig() {
  const bin = findBrewBinary()
  const brewEnvPath = path.join(os.homedir(), ".homebrew", "brew.env")
  let brewEnvExists = false
  try {
    accessSync(brewEnvPath, fsConstants.R_OK)
    brewEnvExists = true
  } catch {}

  if (!bin) {
    return {
      installed: false,
      homebrew: [],
      system: [],
      raw: "",
      brewEnvPath,
      brewEnvExists,
      checkedAt: new Date().toISOString(),
      error: "Homebrew is not installed",
    }
  }
  const { stdout } = await runBrew(["config"], { timeout: 20_000 })
  return {
    installed: true,
    ...parseBrewConfig(stdout),
    brewEnvPath,
    brewEnvExists,
  }
}

/**
 * Validate a list of package or tap names before passing them to brew.
 */
export function assertValidNames(names, kind = "package") {
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error(`Expected a non-empty list of ${kind} names`)
  }
  const validator = kind === "tap" ? isValidTap : isValidPackageName
  const clean = []
  for (const raw of names) {
    const n = String(raw || "").trim()
    if (!validator(n)) {
      throw new Error(`Invalid ${kind} name: ${JSON.stringify(raw)}`)
    }
    if (!clean.includes(n)) clean.push(n)
  }
  return clean
}
