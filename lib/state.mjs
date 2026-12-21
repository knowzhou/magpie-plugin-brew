// Per-Mac local snapshot of previously installed packages (NOT synced across Macs).
// Enables 3-way diffing so packages uninstalled locally via `brew remove` / `npm uninstall -g`
// are detected as local removals rather than falsely reported as "missing" and reinstalled.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  isValidNpmPackage,
  isValidPackageName,
  isValidTap,
  normalizeSchedule,
  normalizeSettings,
  shortName,
  uniqueSorted,
} from "./sync.mjs"

export function defaultStatePath() {
  return path.join(os.homedir(), ".cache", "magpie-plugin-brew", "last-seen.json")
}

export function defaultPrefsPath() {
  return path.join(os.homedir(), ".cache", "magpie-plugin-brew", "local-prefs.json")
}

export async function loadLocalPrefs(filePath = defaultPrefsPath()) {
  if (!filePath) return null
  try {
    const raw = await readFile(filePath, "utf8")
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return null
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      settings: parsed.settings && typeof parsed.settings === "object" ? normalizeSettings(parsed.settings) : null,
      schedule: parsed.schedule && typeof parsed.schedule === "object" ? normalizeSchedule(parsed.schedule) : null,
      hiddenServices: Array.isArray(parsed.hiddenServices) ? uniqueSorted(parsed.hiddenServices, isValidPackageName) : [],
    }
  } catch {
    return null
  }
}

export async function saveLocalPrefs(prefs, filePath = defaultPrefsPath()) {
  if (!filePath) return
  try {
    const payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      settings: prefs?.settings ? normalizeSettings(prefs.settings) : null,
      schedule: prefs?.schedule ? normalizeSchedule(prefs.schedule) : null,
      hiddenServices: Array.isArray(prefs?.hiddenServices) ? uniqueSorted(prefs.hiddenServices, isValidPackageName) : [],
    }
    const dir = path.dirname(filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 })
    await rename(tmp, filePath)
  } catch {
    // Non-fatal: cache dir may be read-only in restricted environments
  }
}

export function mergeLocalPrefs(opts, localPrefs) {
  if (!localPrefs) return opts
  return {
    ...opts,
    settings: localPrefs.settings ? normalizeSettings(localPrefs.settings) : opts.settings,
    schedule: localPrefs.schedule ? normalizeSchedule(localPrefs.schedule) : opts.schedule,
  }
}

export function emptyLastSeen() {
  return { version: 1, updatedAt: "", taps: [], formulae: [], casks: [], npm: [] }
}

export async function loadLastSeen(filePath = defaultStatePath()) {
  try {
    const raw = await readFile(filePath, "utf8")
    const parsed = JSON.parse(raw)
    return {
      version: 1,
      updatedAt: typeof parsed?.updatedAt === "string" ? parsed.updatedAt : "",
      taps: uniqueSorted(parsed?.taps, isValidTap),
      formulae: uniqueSorted(parsed?.formulae, isValidPackageName),
      casks: uniqueSorted(parsed?.casks, isValidPackageName),
      npm: uniqueSorted(parsed?.npm, isValidNpmPackage),
    }
  } catch {
    return emptyLastSeen()
  }
}

/**
 * Update this Mac's local snapshot:
 * - Always records everything currently installed on this Mac.
 * - Retains previously-seen items that are still in `manifest` (so a local uninstall
 *   continues to be recognized as `removedLocally` until the removal is written to `manifest`).
 * - Prunes items that are neither installed locally nor in `manifest` anymore.
 */
export function nextLastSeen(prev, currentInstalled, manifest) {
  const prevState = prev || emptyLastSeen()
  const mergeCat = (prevList, curList, manifestList, validator, matchShort = false) => {
    const manifestSet = new Set(manifestList || [])
    const manifestShorts = matchShort ? new Set((manifestList || []).map(shortName)) : null
    const kept = (prevList || []).filter((x) => manifestSet.has(x) || (manifestShorts && manifestShorts.has(shortName(x))))
    return uniqueSorted([...(curList || []), ...kept], validator)
  }

  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    taps: mergeCat(prevState.taps, currentInstalled?.taps, manifest?.taps, isValidTap, false),
    formulae: mergeCat(prevState.formulae, currentInstalled?.allFormulae || currentInstalled?.formulae, manifest?.formulae, isValidPackageName, true),
    casks: mergeCat(prevState.casks, currentInstalled?.casks, manifest?.casks, isValidPackageName, true),
    npm: mergeCat(prevState.npm, currentInstalled?.npm, manifest?.npm, isValidNpmPackage, false),
  }
}

export async function saveLastSeen(state, filePath = defaultStatePath()) {
  try {
    const dir = path.dirname(filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
    await rename(tmp, filePath)
  } catch {
    // Non-fatal: cache dir may be read-only in restricted environments
  }
}
