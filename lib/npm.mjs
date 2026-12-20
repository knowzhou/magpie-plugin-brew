// Global npm package manager wrapper (npm -g).
// Resolves npm reliably even when launched from GUI/LaunchAgent with a minimal PATH.

import { execFile, spawn } from "node:child_process"
import { accessSync, constants as fsConstants } from "node:fs"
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
 * Parse `npm list -g --depth=0 --json` output into normalized package records.
 */
export function parseGlobalNpmList(rawJson) {
  const data = typeof rawJson === "string" ? JSON.parse(rawJson || "{}") : (rawJson || {})
  const deps = data?.dependencies && typeof data.dependencies === "object" ? data.dependencies : {}
  const packages = []
  for (const [name, meta] of Object.entries(deps)) {
    if (EXCLUDED_GLOBALS.has(name)) continue
    if (!isValidNpmPackage(name)) continue
    packages.push({
      name,
      version: typeof meta?.version === "string" ? meta.version : "",
      latestVersion: "",
      outdated: false,
      desc: "",
      kind: "npm",
    })
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Load local global npm environment and installed packages.
 */
export async function getNpmInventory() {
  const bin = findNpmBinary()
  if (!bin) {
    return { installed: false, npmPath: "", version: "", packages: [] }
  }
  let version = ""
  let packages = []
  try {
    const [verRes, listRes] = await Promise.all([
      runNpm(["--version"], { timeout: 10_000 }).catch(() => ({ stdout: "" })),
      runNpm(["list", "-g", "--depth=0", "--json"], { timeout: 25_000 }).catch((err) => ({
        stdout: err?.stdout || "{}",
      })),
    ])
    version = verRes.stdout.trim()
    packages = parseGlobalNpmList(listRes.stdout)
  } catch {}
  return {
    installed: true,
    npmPath: bin,
    version,
    packages,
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
