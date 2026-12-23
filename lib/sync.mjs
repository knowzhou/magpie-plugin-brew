// Pure Homebrew sync manifest normalization, diffing, merging, and Brewfile conversion.
// Zero I/O so every edge case is deterministic and unit-testable.

export const DEFAULT_PORT = 3488

export const DEFAULT_SETTINGS = Object.freeze({
  autoInstallMissing: true,
  autoUninstallRemoved: true,
  autoPushNew: true,
  leavesOnly: true,
  includeTaps: true,
  includeFormulae: true,
  includeCasks: true,
  includeNpm: true,
})

export const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000 // 90 days

export const DEFAULT_SCHEDULE = Object.freeze({
  enabled: true,
  syncMissingHours: 6,
  brewUpdateHours: 24,
  brewUpgradeHours: 0,
  upgradeFormulaeOnly: true,
  npmUpgradeHours: 0,
})

const VALID_TAP_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/
const VALID_PKG_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9@._+-]*$/
const VALID_NPM_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

export function isValidTap(name) {
  return typeof name === "string" && VALID_TAP_RE.test(name.trim())
}

export function isValidPackageName(name) {
  return typeof name === "string" && VALID_PKG_RE.test(name.trim())
}

export function isValidNpmPackage(name) {
  return typeof name === "string" && VALID_NPM_RE.test(name.trim())
}

export function uniqueSorted(list, validator = null) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  for (const raw of list) {
    if (typeof raw !== "string") continue
    const item = raw.trim()
    if (!item) continue
    if (validator && !validator(item)) continue
    seen.add(item)
  }
  return [...seen].sort((a, b) => a.localeCompare(b))
}

/**
 * Deduplicate package names by shortName when matchShort is true,
 * preferring tap-qualified names (e.g. "user/tap/pkg") over bare names ("pkg").
 */
function dedupeByShort(list, validator, matchShort = false) {
  const clean = uniqueSorted(list, validator)
  if (!matchShort) return clean
  const byShort = new Map()
  for (const item of clean) {
    const s = shortName(item)
    const prev = byShort.get(s)
    if (!prev) {
      byShort.set(s, item)
    } else if (item.includes("/") && !prev.includes("/")) {
      byShort.set(s, item)
    }
  }
  return [...byShort.values()].sort((a, b) => a.localeCompare(b))
}

function mergeUnique(baseList, incomingList, validator, matchShort = false) {
  if (!matchShort) {
    return uniqueSorted([...(baseList || []), ...(incomingList || [])], validator)
  }
  const byShort = new Map()
  for (const item of uniqueSorted(baseList, validator)) {
    const s = shortName(item)
    const prev = byShort.get(s)
    if (!prev || (item.includes("/") && !prev.includes("/"))) {
      byShort.set(s, item)
    }
  }
  for (const item of uniqueSorted(incomingList, validator)) {
    const s = shortName(item)
    const prev = byShort.get(s)
    if (!prev) {
      byShort.set(s, item)
    } else if (item.includes("/")) {
      // Incoming tap-qualified name upgrades a bare name or updates tap qualification
      byShort.set(s, item)
    }
    // If incoming is bare and prev is tap-qualified, keep tap-qualified prev
  }
  return [...byShort.values()].sort((a, b) => a.localeCompare(b))
}

function normalizeDeletedCategory(rawMap, validator, activeList = [], matchShort = false) {
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return {}
  const activeSet = new Set(activeList)
  const activeShorts = matchShort ? new Set(activeList.map(shortName)) : null
  const entries = []
  for (const [rawKey, rawVal] of Object.entries(rawMap)) {
    const key = String(rawKey || "").trim()
    if (!key) continue
    if (validator && !validator(key)) continue
    if (activeSet.has(key) || (activeShorts && activeShorts.has(shortName(key)))) continue
    const ts = typeof rawVal === "string" ? rawVal.trim() : ""
    entries.push([key, ts])
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]))
  return Object.fromEntries(entries)
}

export function normalizeManifest(raw) {
  const m = raw && typeof raw === "object" ? raw : {}
  const taps = uniqueSorted(m.taps, isValidTap)
  const formulae = dedupeByShort(m.formulae, isValidPackageName, true)
  const casks = dedupeByShort(m.casks, isValidPackageName, true)
  const npm = uniqueSorted(m.npm, isValidNpmPackage)
  const d = m.deleted && typeof m.deleted === "object" ? m.deleted : {}
  return {
    version: 1,
    updatedAt: typeof m.updatedAt === "string" ? m.updatedAt : "",
    updatedBy: typeof m.updatedBy === "string" ? m.updatedBy : "",
    taps,
    formulae,
    casks,
    npm,
    deleted: {
      taps: normalizeDeletedCategory(d.taps, isValidTap, taps, false),
      formulae: normalizeDeletedCategory(d.formulae, isValidPackageName, formulae, true),
      casks: normalizeDeletedCategory(d.casks, isValidPackageName, casks, true),
      npm: normalizeDeletedCategory(d.npm, isValidNpmPackage, npm, false),
    },
  }
}

export function normalizeIgnore(raw) {
  const g = raw && typeof raw === "object" ? raw : {}
  return {
    taps: uniqueSorted(g.taps, isValidTap),
    formulae: uniqueSorted(g.formulae, isValidPackageName),
    casks: uniqueSorted(g.casks, isValidPackageName),
    npm: uniqueSorted(g.npm, isValidNpmPackage),
  }
}

export function normalizeSettings(raw) {
  const s = raw && typeof raw === "object" ? raw : {}
  return {
    autoInstallMissing: s.autoInstallMissing !== false,
    autoUninstallRemoved: s.autoUninstallRemoved !== false,
    autoPushNew: s.autoPushNew !== false,
    leavesOnly: s.leavesOnly !== false,
    includeTaps: s.includeTaps !== false,
    includeFormulae: s.includeFormulae !== false,
    includeCasks: s.includeCasks !== false,
    includeNpm: s.includeNpm !== false,
  }
}

function clampHours(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.min(Math.round(n), 720)
}

export function normalizeSchedule(raw) {
  const s = raw && typeof raw === "object" ? raw : {}
  return {
    enabled: s.enabled !== false,
    syncMissingHours: clampHours(s.syncMissingHours, DEFAULT_SCHEDULE.syncMissingHours),
    brewUpdateHours: clampHours(s.brewUpdateHours, DEFAULT_SCHEDULE.brewUpdateHours),
    brewUpgradeHours: clampHours(s.brewUpgradeHours, DEFAULT_SCHEDULE.brewUpgradeHours),
    upgradeFormulaeOnly: s.upgradeFormulaeOnly !== false,
    npmUpgradeHours: clampHours(s.npmUpgradeHours, DEFAULT_SCHEDULE.npmUpgradeHours),
  }
}

export function normalizeOptions(raw) {
  const o = raw && typeof raw === "object" ? raw : {}
  const portNum = Number(o.port)
  const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : DEFAULT_PORT
  return {
    port,
    manifest: normalizeManifest(o.manifest),
    ignore: normalizeIgnore(o.ignore),
    settings: normalizeSettings(o.settings),
    schedule: normalizeSchedule(o.schedule),
  }
}

/**
 * Extract the short token from a possibly tap-qualified name (e.g. "foo/bar/baz" -> "baz").
 */
export function shortName(name) {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

function diffCategory(
  localItems,
  remoteItems,
  ignoreItems,
  enabled,
  { matchShort = true, installedItems = null, prevItems = null, deletedMap = null, hasLastSeen = false } = {}
) {
  if (!enabled) {
    return { missing: [], removedLocally: [], removedRemotely: [], extra: [], synced: [], ignored: [] }
  }
  const ignoreSet = new Set(ignoreItems)
  const isIgnored = (x) => ignoreSet.has(x) || (matchShort && ignoreSet.has(shortName(x)))
  const localFiltered = localItems.filter((x) => !isIgnored(x))
  const remoteFiltered = remoteItems.filter((x) => !isIgnored(x))
  const deletedKeys = deletedMap && typeof deletedMap === "object"
    ? Object.keys(deletedMap).filter((x) => !isIgnored(x))
    : []

  // For checking whether a manifest item is already installed on this machine,
  // consider all installed items (e.g. formulae installed as dependencies),
  // while only considering top-level `localItems` (leaves) as candidates for `extra`.
  const presentItems = Array.isArray(installedItems) ? installedItems : localFiltered
  const presentSet = new Set(presentItems)
  const presentShorts = matchShort ? new Set(presentItems.map(shortName)) : null
  const prevSet = Array.isArray(prevItems) ? new Set(prevItems) : null
  const prevShorts = (Array.isArray(prevItems) && matchShort) ? new Set(prevItems.map(shortName)) : null
  const remoteSet = new Set(remoteFiltered)
  const remoteShorts = matchShort ? new Set(remoteFiltered.map(shortName)) : null
  const deletedSet = new Set(deletedKeys)
  const deletedShorts = matchShort ? new Set(deletedKeys.map(shortName)) : null

  const missing = []
  const removedLocally = []
  const synced = []
  for (const item of remoteFiltered) {
    if (presentSet.has(item) || (presentShorts && presentShorts.has(shortName(item)))) {
      synced.push(item)
    } else if (prevSet && (prevSet.has(item) || (prevShorts && prevShorts.has(shortName(item))))) {
      // Previously installed on this Mac, now gone -> local uninstall (do NOT treat as missing)
      removedLocally.push(item)
    } else {
      missing.push(item)
    }
  }

  const extra = []
  const removedRemotely = []
  for (const item of localFiltered) {
    if (remoteSet.has(item) || (remoteShorts && remoteShorts.has(shortName(item)))) continue
    const isDeleted = deletedSet.has(item) || (deletedShorts && deletedShorts.has(shortName(item)))
    const wasPrevSeen = Boolean(prevSet && (prevSet.has(item) || (prevShorts && prevShorts.has(shortName(item)))))
    if (isDeleted && (!hasLastSeen || wasPrevSeen)) {
      // Another Mac explicitly deleted this package from the manifest, and this Mac still has
      // its pre-existing copy (not a fresh re-install) -> classify as removedRemotely so we
      // never resurrect it back into the manifest.
      removedRemotely.push(item)
    } else {
      extra.push(item)
    }
  }

  const ignored = uniqueSorted([
    ...localItems.filter(isIgnored),
    ...remoteItems.filter(isIgnored),
  ])

  return { missing, removedLocally, removedRemotely, extra, synced, ignored }
}

/**
 * Compute diff between this Mac's local inventory and the synced Magpie manifest.
 * @param {{ taps: string[], formulae: string[], allFormulae?: string[], casks: string[], npm?: string[] }} local
 * @param {object} options
 * @param {{ updatedAt?: string, taps?: string[], formulae?: string[], casks?: string[], npm?: string[] } | null} lastSeen
 */
export function computeDiff(local, options, lastSeen = null) {
  const opts = normalizeOptions(options)
  const loc = {
    taps: uniqueSorted(local?.taps, isValidTap),
    formulae: uniqueSorted(local?.formulae, isValidPackageName),
    allFormulae: Array.isArray(local?.allFormulae) ? uniqueSorted(local.allFormulae, isValidPackageName) : null,
    casks: uniqueSorted(local?.casks, isValidPackageName),
    npm: uniqueSorted(local?.npm, isValidNpmPackage),
  }

  const hasLastSeen = Boolean(
    lastSeen && (
      lastSeen.updatedAt
      || (lastSeen.taps?.length || 0) > 0
      || (lastSeen.formulae?.length || 0) > 0
      || (lastSeen.casks?.length || 0) > 0
      || (lastSeen.npm?.length || 0) > 0
    )
  )

  const taps = diffCategory(loc.taps, opts.manifest.taps, opts.ignore.taps, opts.settings.includeTaps, {
    matchShort: false,
    prevItems: lastSeen?.taps,
    deletedMap: opts.manifest.deleted.taps,
    hasLastSeen,
  })
  const formulae = diffCategory(loc.formulae, opts.manifest.formulae, opts.ignore.formulae, opts.settings.includeFormulae, {
    matchShort: true,
    installedItems: loc.allFormulae,
    prevItems: lastSeen?.formulae,
    deletedMap: opts.manifest.deleted.formulae,
    hasLastSeen,
  })
  const casks = diffCategory(loc.casks, opts.manifest.casks, opts.ignore.casks, opts.settings.includeCasks, {
    matchShort: true,
    prevItems: lastSeen?.casks,
    deletedMap: opts.manifest.deleted.casks,
    hasLastSeen,
  })
  const npm = diffCategory(loc.npm, opts.manifest.npm, opts.ignore.npm, opts.settings.includeNpm, {
    matchShort: false,
    prevItems: lastSeen?.npm,
    deletedMap: opts.manifest.deleted.npm,
    hasLastSeen,
  })

  const missingCount = taps.missing.length + formulae.missing.length + casks.missing.length + npm.missing.length
  const removedCount = taps.removedLocally.length + formulae.removedLocally.length + casks.removedLocally.length + npm.removedLocally.length
  const removedRemotelyCount = taps.removedRemotely.length + formulae.removedRemotely.length + casks.removedRemotely.length + npm.removedRemotely.length
  const extraCount = taps.extra.length + formulae.extra.length + casks.extra.length + npm.extra.length
  const syncedCount = taps.synced.length + formulae.synced.length + casks.synced.length + npm.synced.length

  return {
    taps,
    formulae,
    casks,
    npm,
    summary: {
      missingCount,
      removedCount,
      removedRemotelyCount,
      extraCount,
      syncedCount,
      inSync: missingCount === 0 && extraCount === 0 && removedCount === 0 && removedRemotelyCount === 0,
    },
  }
}

/**
 * Build a new manifest from local inventory.
 * mode:
 *   "replace" overwrites the manifest with local packages (tombstoning previously synced items);
 *   "merge"   unions local packages with the existing synced manifest;
 *   "sync"    unions local packages (excluding removedRemotely), drops removedLocally, and updates tombstones.
 */
export function buildManifest(
  local,
  currentOptions,
  { mode = "replace", host = "", now = new Date().toISOString(), removedLocally = null, removedRemotely = null } = {}
) {
  const opts = normalizeOptions(currentOptions)
  const igTaps = new Set(opts.ignore.taps)
  const igForm = new Set(opts.ignore.formulae)
  const igCask = new Set(opts.ignore.casks)
  const igNpm = new Set(opts.ignore.npm)

  const excludeRemotely = (items, rem, matchShort = false) => {
    if ((mode !== "sync" && mode !== "merge") || !Array.isArray(rem) || rem.length === 0) return items
    const remSet = new Set(rem)
    const remShort = matchShort ? new Set(rem.map(shortName)) : null
    return items.filter((x) => !remSet.has(x) && !(remShort && remShort.has(shortName(x))))
  }

  const locTaps = excludeRemotely(
    uniqueSorted(local?.taps, isValidTap).filter((x) => !igTaps.has(x)),
    removedRemotely?.taps,
    false
  )
  const locForm = excludeRemotely(
    uniqueSorted(local?.formulae, isValidPackageName).filter((x) => !igForm.has(x) && !igForm.has(shortName(x))),
    removedRemotely?.formulae,
    true
  )
  const locCask = excludeRemotely(
    uniqueSorted(local?.casks, isValidPackageName).filter((x) => !igCask.has(x) && !igCask.has(shortName(x))),
    removedRemotely?.casks,
    true
  )
  const locNpm = excludeRemotely(
    uniqueSorted(local?.npm, isValidNpmPackage).filter((x) => !igNpm.has(x)),
    removedRemotely?.npm,
    false
  )

  const prev = opts.manifest
  const isMerge = mode === "merge" || mode === "sync"
  const drop = (list, rem, matchShort = false) => {
    if (mode !== "sync" || !Array.isArray(rem) || rem.length === 0) return list
    const remSet = new Set(rem)
    const remShort = matchShort ? new Set(rem.map(shortName)) : null
    return list.filter((x) => !remSet.has(x) && !(remShort && remShort.has(shortName(x))))
  }

  const nextTaps = opts.settings.includeTaps
    ? (isMerge ? mergeUnique(drop(prev.taps, removedLocally?.taps, false), locTaps, isValidTap, false) : locTaps)
    : prev.taps
  const nextFormulae = opts.settings.includeFormulae
    ? (isMerge ? mergeUnique(drop(prev.formulae, removedLocally?.formulae, true), locForm, isValidPackageName, true) : dedupeByShort(locForm, isValidPackageName, true))
    : prev.formulae
  const nextCasks = opts.settings.includeCasks
    ? (isMerge ? mergeUnique(drop(prev.casks, removedLocally?.casks, true), locCask, isValidPackageName, true) : dedupeByShort(locCask, isValidPackageName, true))
    : prev.casks
  const nextNpm = opts.settings.includeNpm
    ? (isMerge ? mergeUnique(drop(prev.npm, removedLocally?.npm, false), locNpm, isValidNpmPackage, false) : locNpm)
    : prev.npm

  const nowMs = Date.parse(now) || Date.now()
  const buildDeleted = (prevDel, prevList, nextList, remLocal, validator, matchShort, enabled) => {
    if (!enabled) return normalizeDeletedCategory(prevDel, validator, nextList, matchShort)
    const nextMap = {}
    // Keep non-expired tombstones
    for (const [k, ts] of Object.entries(prevDel || {})) {
      const parsed = Date.parse(ts)
      if (!Number.isFinite(parsed) || nowMs - parsed <= TOMBSTONE_TTL_MS) {
        nextMap[k] = ts || now
      }
    }
    if (mode === "sync" && Array.isArray(remLocal)) {
      for (const item of remLocal) {
        nextMap[item] = now
      }
    } else if (mode === "replace") {
      const nextSet = new Set(nextList)
      const nextShort = matchShort ? new Set(nextList.map(shortName)) : null
      for (const item of prevList || []) {
        if (!nextSet.has(item) && !(nextShort && nextShort.has(shortName(item)))) {
          nextMap[item] = now
        }
      }
    }
    return normalizeDeletedCategory(nextMap, validator, nextList, matchShort)
  }

  return {
    version: 1,
    updatedAt: now,
    updatedBy: host || prev.updatedBy || "",
    taps: nextTaps,
    formulae: nextFormulae,
    casks: nextCasks,
    npm: nextNpm,
    deleted: {
      taps: buildDeleted(prev.deleted?.taps, prev.taps, nextTaps, removedLocally?.taps, isValidTap, false, opts.settings.includeTaps),
      formulae: buildDeleted(prev.deleted?.formulae, prev.formulae, nextFormulae, removedLocally?.formulae, isValidPackageName, true, opts.settings.includeFormulae),
      casks: buildDeleted(prev.deleted?.casks, prev.casks, nextCasks, removedLocally?.casks, isValidPackageName, true, opts.settings.includeCasks),
      npm: buildDeleted(prev.deleted?.npm, prev.npm, nextNpm, removedLocally?.npm, isValidNpmPackage, false, opts.settings.includeNpm),
    },
  }
}

/**
 * Render a manifest into standard Homebrew Brewfile format.
 */
export function formatBrewfile(manifest) {
  const m = normalizeManifest(manifest)
  const lines = []
  if (m.updatedAt || m.updatedBy) {
    lines.push(`# Generated by magpie-plugin-brew${m.updatedBy ? ` on ${m.updatedBy}` : ""}${m.updatedAt ? ` (${m.updatedAt})` : ""}`)
  }
  if (m.taps.length > 0) {
    if (lines.length) lines.push("")
    for (const t of m.taps) lines.push(`tap "${t}"`)
  }
  if (m.formulae.length > 0) {
    if (lines.length) lines.push("")
    for (const f of m.formulae) lines.push(`brew "${f}"`)
  }
  if (m.casks.length > 0) {
    if (lines.length) lines.push("")
    for (const c of m.casks) lines.push(`cask "${c}"`)
  }
  return lines.join("\n") + (lines.length ? "\n" : "")
}

/**
 * Parse a Homebrew Brewfile text into { taps, formulae, casks }.
 */
export function parseBrewfile(text) {
  const taps = []
  const formulae = []
  const casks = []
  if (typeof text !== "string") return { taps, formulae, casks }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const match = /^(tap|brew|cask)\s+["']([^"']+)["']/.exec(line)
    if (!match) continue
    const [, kind, name] = match
    if (kind === "tap" && isValidTap(name)) taps.push(name.trim())
    else if (kind === "brew" && isValidPackageName(name)) formulae.push(name.trim())
    else if (kind === "cask" && isValidPackageName(name)) casks.push(name.trim())
  }

  return {
    taps: uniqueSorted(taps, isValidTap),
    formulae: uniqueSorted(formulae, isValidPackageName),
    casks: uniqueSorted(casks, isValidPackageName),
  }
}
