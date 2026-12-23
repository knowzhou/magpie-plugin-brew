// Per-Mac local snapshot of previously installed packages (NOT synced across Macs).
// Enables 3-way diffing so packages uninstalled locally via `brew remove` / `npm uninstall -g`
// are detected as local removals rather than falsely reported as "missing" and reinstalled.

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { normalizeAiConfig, normalizeAiTasks } from "./opencode.mjs"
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

// Serialize every JSON state write per file and use a unique tmp name per write.
// Concurrent writers (fs.watch snapshot refresh, /api/diff, job completion) previously shared
// `${file}.${pid}.tmp`, which could interleave bytes and leave a corrupt last-seen.json — losing
// the 3-way snapshot made locally-uninstalled packages look "missing" and get reinstalled.
const writeChains = new Map()
let tmpSeq = 0

export function writeJsonAtomic(filePath, data) {
  if (!filePath) return Promise.resolve()
  const prev = writeChains.get(filePath) || Promise.resolve()
  const next = prev.catch(() => {}).then(async () => {
    const dir = path.dirname(filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.${++tmpSeq}.${Math.random().toString(36).slice(2, 8)}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
      await rename(tmp, filePath)
    } catch (err) {
      await unlink(tmp).catch(() => {})
      throw err
    }
  })
  const tracked = next.finally(() => {
    if (writeChains.get(filePath) === tracked) writeChains.delete(filePath)
  })
  tracked.catch(() => {})
  writeChains.set(filePath, tracked)
  return next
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
      ai: parsed.ai && typeof parsed.ai === "object" ? normalizeAiConfig(parsed.ai) : null,
      aiTasks: Array.isArray(parsed.aiTasks) ? normalizeAiTasks(parsed.aiTasks) : [],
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
      ai: prefs?.ai ? normalizeAiConfig(prefs.ai) : null,
      aiTasks: Array.isArray(prefs?.aiTasks) ? normalizeAiTasks(prefs.aiTasks) : [],
    }
    await writeJsonAtomic(filePath, payload)
  } catch {
    // Non-fatal: cache dir may be read-only in restricted environments
  }
}

export function mergeLocalPrefs(opts, localPrefs) {
  const ai = localPrefs?.ai ? normalizeAiConfig(localPrefs.ai) : normalizeAiConfig(opts?.ai)
  const aiTasks = Array.isArray(localPrefs?.aiTasks) ? normalizeAiTasks(localPrefs.aiTasks) : normalizeAiTasks(opts?.aiTasks)
  if (!localPrefs) return { ...opts, ai, aiTasks }
  return {
    ...opts,
    settings: localPrefs.settings ? normalizeSettings(localPrefs.settings) : opts.settings,
    schedule: localPrefs.schedule ? normalizeSchedule(localPrefs.schedule) : opts.schedule,
    ai,
    aiTasks,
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
 * - Records everything currently installed on this Mac, EXCEPT packages that are tombstoned in
 *   the manifest and were not already in the snapshot. Those are fresh re-installs of a package
 *   another Mac deleted; recording them would make the next diff treat them as stale copies
 *   (removedRemotely) and auto-uninstall what the user just installed.
 * - Retains previously-seen items that are still in `manifest` (so a local uninstall
 *   continues to be recognized as `removedLocally` until the removal is written to `manifest`).
 * - Prunes items that are neither installed locally nor in `manifest` anymore.
 */
export function nextLastSeen(prev, currentInstalled, manifest) {
  const prevState = prev || emptyLastSeen()
  const hasPrevSnapshot = Boolean(
    prevState.updatedAt
    || (prevState.taps?.length || 0) > 0
    || (prevState.formulae?.length || 0) > 0
    || (prevState.casks?.length || 0) > 0
    || (prevState.npm?.length || 0) > 0
  )
  const deleted = manifest?.deleted && typeof manifest.deleted === "object" ? manifest.deleted : {}
  const mergeCat = (prevList, curList, manifestList, deletedMap, validator, matchShort = false) => {
    const manifestSet = new Set(manifestList || [])
    const manifestShorts = matchShort ? new Set((manifestList || []).map(shortName)) : null
    const prevSet = new Set(prevList || [])
    const prevShorts = matchShort ? new Set((prevList || []).map(shortName)) : null
    const delKeys = deletedMap && typeof deletedMap === "object" ? Object.keys(deletedMap) : []
    const delSet = new Set(delKeys)
    const delShorts = matchShort ? new Set(delKeys.map(shortName)) : null
    const kept = (prevList || []).filter((x) => manifestSet.has(x) || (manifestShorts && manifestShorts.has(shortName(x))))
    const current = (curList || []).filter((x) => {
      if (!hasPrevSnapshot) return true
      const tomb = delSet.has(x) || Boolean(delShorts && delShorts.has(shortName(x)))
      if (!tomb) return true
      return prevSet.has(x) || Boolean(prevShorts && prevShorts.has(shortName(x)))
    })
    return uniqueSorted([...current, ...kept], validator)
  }

  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    taps: mergeCat(prevState.taps, currentInstalled?.taps, manifest?.taps, deleted.taps, isValidTap, false),
    formulae: mergeCat(prevState.formulae, currentInstalled?.allFormulae || currentInstalled?.formulae, manifest?.formulae, deleted.formulae, isValidPackageName, true),
    casks: mergeCat(prevState.casks, currentInstalled?.casks, manifest?.casks, deleted.casks, isValidPackageName, true),
    npm: mergeCat(prevState.npm, currentInstalled?.npm, manifest?.npm, deleted.npm, isValidNpmPackage, false),
  }
}

export async function saveLastSeen(state, filePath = defaultStatePath()) {
  try {
    await writeJsonAtomic(filePath, state)
  } catch {
    // Non-fatal: cache dir may be read-only in restricted environments
  }
}

// --- Auto-sync failure backoff (per Mac, not synced) ---
// A package whose automatic install/uninstall keeps failing (e.g. a cask whose app already exists,
// or a formula another formula depends on) would otherwise be retried on every host restart and
// every scheduler tick, spamming failing jobs. Failed items are skipped by *automatic* runs for
// AUTO_FAILURE_BACKOFF_MS; manual "Install Missing" / "Run Now" always retry.
export const AUTO_FAILURE_BACKOFF_MS = 12 * 60 * 60 * 1000

export function failuresPathFor(statePath) {
  return statePath ? path.join(path.dirname(statePath), "auto-failures.json") : null
}

export async function loadAutoFailures(filePath) {
  if (!filePath) return {}
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"))
    const items = parsed?.items && typeof parsed.items === "object" ? parsed.items : {}
    const out = {}
    for (const [k, v] of Object.entries(items)) {
      if (typeof k !== "string" || !v || typeof v !== "object") continue
      out[k] = { at: typeof v.at === "string" ? v.at : "", count: Number(v.count) || 1 }
    }
    return out
  } catch {
    return {}
  }
}

export async function saveAutoFailures(items, filePath) {
  if (!filePath) return
  try {
    await writeJsonAtomic(filePath, { version: 1, items })
  } catch {}
}

export function isBackedOff(failures, key, nowMs = Date.now()) {
  const rec = failures?.[key]
  if (!rec) return false
  const at = Date.parse(rec.at)
  return Number.isFinite(at) && nowMs - at < AUTO_FAILURE_BACKOFF_MS
}

/**
 * Remove explicitly kept-in-manifest uninstalled packages from this Mac's `last-seen` snapshot so
 * 3-way diffing treats them as `missing` on this Mac rather than `removedLocally` (preventing
 * `autoPushNew` from deleting them out of the shared manifest when the user unchecked
 * "Also remove from synced manifest").
 */
export function forgetLastSeenItems(prev, kind, names) {
  const base = prev || emptyLastSeen()
  if (!Array.isArray(names) || names.length === 0) return base
  const key = kind === "tap" ? "taps" : kind === "cask" ? "casks" : kind === "npm" ? "npm" : "formulae"
  const matchShort = kind === "formula" || kind === "cask"
  const dropSet = new Set(names)
  const dropShorts = matchShort ? new Set(names.map(shortName)) : null
  return {
    ...base,
    updatedAt: new Date().toISOString(),
    [key]: (base[key] || []).filter((x) => !dropSet.has(x) && !(dropShorts && dropShorts.has(shortName(x)))),
  }
}
