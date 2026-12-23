// Global npm package manager wrapper (npm -g).
// Resolves npm reliably even when launched from GUI/LaunchAgent with a minimal PATH.

import { execFile, spawn } from "node:child_process"
import { accessSync, constants as fsConstants } from "node:fs"
import { stat } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { isValidNpmPackage } from "./sync.mjs"

const execFileAsync = promisify(execFile)

const EXCLUDED_GLOBALS = new Set(["npm", "corepack"])

const DEFAULT_CANDIDATES = [
  "/opt/homebrew/bin/npm",
  "/usr/local/bin/npm",
  "/usr/bin/npm",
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

export function findNpmBinary() {
  if (process.env.NPM_BIN && isExecutable(process.env.NPM_BIN)) {
    return process.env.NPM_BIN
  }
  for (const candidate of DEFAULT_CANDIDATES) {
    if (isExecutable(candidate)) return candidate
  }
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "npm")
    if (isExecutable(candidate)) return candidate
  }
  return null
}

export function npmEnv(npmBin) {
  const binDir = npmBin ? path.dirname(npmBin) : ""
  const existing = (process.env.PATH || "").split(path.delimiter).filter(Boolean)
  const merged = []
  for (const dir of [binDir, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", ...existing]) {
    if (dir && !merged.includes(dir)) merged.push(dir)
  }
  return {
    ...process.env,
    PATH: merged.join(path.delimiter),
    NO_COLOR: "1",
  }
}

export async function runNpm(args, { timeout = 60_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  const bin = findNpmBinary()
  if (!bin) {
    throw new Error("npm is not installed on this machine")
  }
  const { stdout, stderr } = await execFileAsync(bin, args, {
    env: npmEnv(bin),
    timeout,
    maxBuffer,
  })
  return { stdout, stderr, bin }
}

export function spawnNpm(args) {
  const bin = findNpmBinary()
  if (!bin) {
    throw new Error("npm is not installed on this machine")
  }
  return spawn(bin, args, { env: npmEnv(bin), stdio: ["ignore", "pipe", "pipe"] })
}

/**
 * Compare two SemVer strings. Returns >0 if a > b, <0 if a < b, 0 if equal, or null if non-semver.
 */
function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v || "").trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split(".") : [],
  }
}

export function isVersionNewer(candidate, current) {
  const cand = String(candidate || "").trim()
  const curr = String(current || "").trim()
  if (!cand || cand === curr) return false
  if (!curr) return true

  const a = parseSemver(cand)
  const b = parseSemver(curr)
  if (!a || !b) return cand !== curr

  if (a.major !== b.major) return a.major > b.major
  if (a.minor !== b.minor) return a.minor > b.minor
  if (a.patch !== b.patch) return a.patch > b.patch

  // Release version > prerelease version (SemVer 2.0.0)
  if (a.pre.length === 0 && b.pre.length === 0) return false
  if (a.pre.length === 0) return true
  if (b.pre.length === 0) return false

  const len = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i++) {
    if (i >= a.pre.length) return false
    if (i >= b.pre.length) return true
    const ai = a.pre[i]
    const bi = b.pre[i]
    if (ai === bi) continue
    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) return Number(ai) > Number(bi)
    if (aNum) return false
    if (bNum) return true
    return ai > bi
  }
  return false
}

/**
 * Parse `npm outdated -g --json` output into a Map of package name -> { current, latest }.
 * Safely ignores malformed output or npm error payloads (e.g. offline/registry errors).
 */
export function parseGlobalNpmOutdated(rawJson) {
  const map = new Map()
  if (!rawJson) return map
  if (rawJson instanceof Map) return rawJson
  let data = rawJson
  if (typeof rawJson === "string") {
    const trimmed = rawJson.trim()
    if (!trimmed) return map
    try {
      data = JSON.parse(trimmed)
    } catch {
      return map
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return map
  for (const [name, meta] of Object.entries(data)) {
    if (EXCLUDED_GLOBALS.has(name)) continue
    if (!isValidNpmPackage(name)) continue
    if (!meta || typeof meta !== "object") continue
    const latest = typeof meta.latest === "string" ? meta.latest.trim() : ""
    if (!latest) continue
    const current = typeof meta.current === "string" ? meta.current.trim() : ""
    map.set(name, { current, latest })
  }
  return map
}

/**
 * Parse `npm list -g --depth=0 --json` output into normalized package records,
 * optionally enriched with `npm outdated -g --json` data.
 */
export function parseGlobalNpmList(rawJson, outdatedJson = null) {
  const data = typeof rawJson === "string" ? JSON.parse(rawJson || "{}") : (rawJson || {})
  const deps = data?.dependencies && typeof data.dependencies === "object" ? data.dependencies : {}
  const outdatedMap = parseGlobalNpmOutdated(outdatedJson)
  const packages = []
  for (const [name, meta] of Object.entries(deps)) {
    if (EXCLUDED_GLOBALS.has(name)) continue
    if (!isValidNpmPackage(name)) continue
    const version = typeof meta?.version === "string" ? meta.version.trim() : ""
    const out = outdatedMap.get(name)
    const isOutdated = Boolean(out?.latest && isVersionNewer(out.latest, version))
    packages.push({
      name,
      version,
      latestVersion: isOutdated ? out.latest : "",
      outdated: isOutdated,
      desc: "",
      kind: "npm",
    })
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name))
}

async function dirMtimeIso(dirPath) {
  try {
    const st = await stat(dirPath)
    const ms = Math.max(st.birthtimeMs || 0, st.mtimeMs || 0)
    return ms > 0 ? new Date(ms).toISOString() : ""
  } catch {
    return ""
  }
}

/**
 * Attach best-effort on-disk install timestamps (`installedAt`) to global npm packages
 * by inspecting `<npmPrefix>/lib/node_modules/<pkg>/package.json` (or package dir).
 * Enables timestamp comparison against remote tombstones so fresh re-installs are never
 * mistaken for stale pre-existing copies.
 */
export async function attachNpmInstallTimes(npmBin, packages) {
  if (!npmBin || !Array.isArray(packages) || packages.length === 0) return
  const npmPrefix = path.resolve(path.dirname(npmBin), "..")
  const rootDir = path.join(npmPrefix, "lib", "node_modules")
  await Promise.all(
    packages.map(async (pkg) => {
      if (!pkg?.name) return
      const pkgDir = path.join(rootDir, ...pkg.name.split("/"))
      const at = (await dirMtimeIso(path.join(pkgDir, "package.json"))) || (await dirMtimeIso(pkgDir))
      if (at) pkg.installedAt = at
    })
  )
}

/**
 * Load local global npm environment and installed packages (including outdated status).
 */
export async function getNpmInventory() {
  const bin = findNpmBinary()
  if (!bin) {
    return { installed: false, npmPath: "", version: "", packages: [] }
  }
  let version = ""
  let packages = []
  let listFailed = false
  let error = ""
  try {
    const [verRes, listRes, outdatedRes] = await Promise.all([
      runNpm(["--version"], { timeout: 10_000 }).catch(() => ({ stdout: "" })),
      runNpm(["list", "-g", "--depth=0", "--json"], { timeout: 25_000 })
        .then((r) => ({ stdout: r.stdout, failed: false, error: "" }))
        .catch((err) => ({
          stdout: err?.stdout || "",
          failed: true,
          error: String(err?.message || err),
        })),
      // `npm outdated -g --json` exits with code 1 whenever any package is outdated,
      // so err.stdout still holds the valid JSON report. Offline/timeout falls back to {}.
      runNpm(["outdated", "-g", "--json"], { timeout: 15_000 }).catch((err) => ({
        stdout: err?.stdout || "{}",
      })),
    ])
    version = verRes.stdout.trim()
    const rawList = String(listRes.stdout || "").trim()
    if (!rawList) {
      listFailed = true
      error = listRes.error || "npm list returned empty output"
    } else {
      try {
        const parsed = JSON.parse(rawList)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          listFailed = true
          error = listRes.error || "npm list returned invalid JSON"
        } else {
          packages = parseGlobalNpmList(parsed, outdatedRes.stdout)
          await attachNpmInstallTimes(bin, packages).catch(() => {})
        }
      } catch (parseErr) {
        listFailed = true
        error = listRes.error || String(parseErr?.message || parseErr)
      }
    }
  } catch (err) {
    listFailed = true
    error = String(err?.message || err)
  }
  return {
    installed: true,
    npmPath: bin,
    version,
    packages,
    ...(listFailed ? { listFailed: true, error } : {}),
  }
}

/**
 * Search npm registry packages via `npm search --json`.
 */
export async function searchNpmPackages(query) {
  const q = String(query || "").trim()
  if (!q) return []
  if (q.length > 80 || /[^\w@./+-]/.test(q)) {
    throw new Error("Search query may only contain letters, digits, and @ . / + - _")
  }
  const { stdout } = await runNpm(["search", "--json", "--long=false", q], { timeout: 25_000 })
  const items = JSON.parse(stdout || "[]")
  if (!Array.isArray(items)) return []
  return items
    .filter((x) => x && typeof x.name === "string" && isValidNpmPackage(x.name))
    .slice(0, 30)
    .map((x) => ({
      name: x.name,
      version: typeof x.version === "string" ? x.version : "",
      desc: typeof x.description === "string" ? x.description : "",
    }))
}

export function assertValidNpmNames(names) {
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error("Expected a non-empty list of npm package names")
  }
  const clean = []
  for (const raw of names) {
    const n = String(raw || "").trim()
    if (!isValidNpmPackage(n) || EXCLUDED_GLOBALS.has(n)) {
      throw new Error(`Invalid npm package name: ${JSON.stringify(raw)}`)
    }
    if (!clean.includes(n)) clean.push(n)
  }
  return clean
}
