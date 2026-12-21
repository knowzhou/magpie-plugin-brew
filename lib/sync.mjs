// Pure Homebrew sync manifest normalization, diffing, merging, and Brewfile conversion.
// Zero I/O so every edge case is deterministic and unit-testable.

export const DEFAULT_PORT = 3488

export const DEFAULT_SETTINGS = Object.freeze({
  autoInstallMissing: true,
  autoPushNew: true,
  leavesOnly: true,
  includeTaps: true,
  includeFormulae: true,
  includeCasks: true,
  includeNpm: true,
})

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

export function normalizeManifest(raw) {
  const m = raw && typeof raw === "object" ? raw : {}
  return {
    version: 1,
    updatedAt: typeof m.updatedAt === "string" ? m.updatedAt : "",
    updatedBy: typeof m.updatedBy === "string" ? m.updatedBy : "",
    taps: uniqueSorted(m.taps, isValidTap),
    formulae: uniqueSorted(m.formulae, isValidPackageName),
    casks: uniqueSorted(m.casks, isValidPackageName),
    npm: uniqueSorted(m.npm, isValidNpmPackage),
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

function diffCategory(localItems, remoteItems, ignoreItems, enabled, { matchShort = true, installedItems = null, prevItems = null } = {}) {
  if (!enabled) {
    return { missing: [], removedLocally: [], extra: [], synced: [], ignored: [] }
  }
  const ignoreSet = new Set(ignoreItems)
  const isIgnored = (x) => ignoreSet.has(x) || (matchShort && ignoreSet.has(shortName(x)))
  const localFiltered = localItems.filter((x) => !isIgnored(x))
  const remoteFiltered = remoteItems.filter((x) => !isIgnored(x))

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
  for (const item of localFiltered) {
    if (!remoteSet.has(item) && !(remoteShorts && remoteShorts.has(shortName(item)))) {
      extra.push(item)
    }
  }

  const ignored = uniqueSorted([
    ...localItems.filter(isIgnored),
    ...remoteItems.filter(isIgnored),
  ])

  return { missing, removedLocally, extra, synced, ignored }
}

/**
 * Compute diff between this Mac's local inventory and the synced Magpie manifest.
 * @param {{ taps: string[], formulae: string[], allFormulae?: string[], casks: string[], npm?: string[] }} local
 * @param {object} options
 * @param {{ taps?: string[], formulae?: string[], casks?: string[], npm?: string[] } | null} lastSeen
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

  const taps = diffCategory(loc.taps, opts.manifest.taps, opts.ignore.taps, opts.settings.includeTaps, {
    matchShort: false,
    prevItems: lastSeen?.taps,
  })
  const formulae = diffCategory(loc.formulae, opts.manifest.formulae, opts.ignore.formulae, opts.settings.includeFormulae, {
    matchShort: true,
    installedItems: loc.allFormulae,
    prevItems: lastSeen?.formulae,
  })
  const casks = diffCategory(loc.casks, opts.manifest.casks, opts.ignore.casks, opts.settings.includeCasks, {
    matchShort: true,
    prevItems: lastSeen?.casks,
  })
  const npm = diffCategory(loc.npm, opts.manifest.npm, opts.ignore.npm, opts.settings.includeNpm, {
    matchShort: false,
    prevItems: lastSeen?.npm,
  })

  const missingCount = taps.missing.length + formulae.missing.length + casks.missing.length + npm.missing.length
  const removedCount = taps.removedLocally.length + formulae.removedLocally.length + casks.removedLocally.length + npm.removedLocally.length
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
      extraCount,
      syncedCount,
      inSync: missingCount === 0 && extraCount === 0 && removedCount === 0,
    },
  }
}

/**
 * Build a new manifest from local inventory.
 * mode:
 *   "replace" overwrites the manifest with local packages;
 *   "merge"   unions local packages with the existing synced manifest;
 *   "sync"    unions local packages AND drops items detected as removedLocally.
 */
export function buildManifest(local, currentOptions, { mode = "replace", host = "", now = new Date().toISOString(), removedLocally = null } = {}) {
  const opts = normalizeOptions(currentOptions)
  const igTaps = new Set(opts.ignore.taps)
  const igForm = new Set(opts.ignore.formulae)
  const igCask = new Set(opts.ignore.casks)
  const igNpm = new Set(opts.ignore.npm)

  const locTaps = uniqueSorted(local?.taps, isValidTap).filter((x) => !igTaps.has(x))
  const locForm = uniqueSorted(local?.formulae, isValidPackageName).filter((x) => !igForm.has(x) && !igForm.has(shortName(x)))
  const locCask = uniqueSorted(local?.casks, isValidPackageName).filter((x) => !igCask.has(x) && !igCask.has(shortName(x)))
  const locNpm = uniqueSorted(local?.npm, isValidNpmPackage).filter((x) => !igNpm.has(x))

  const prev = opts.manifest
  const isMerge = mode === "merge" || mode === "sync"
  const drop = (list, rem, matchShort = false) => {
    if (mode !== "sync" || !Array.isArray(rem) || rem.length === 0) return list
    const remSet = new Set(rem)
    const remShort = matchShort ? new Set(rem.map(shortName)) : null
    return list.filter((x) => !remSet.has(x) && !(remShort && remShort.has(shortName(x))))
  }

  return {
    version: 1,
    updatedAt: now,
    updatedBy: host || prev.updatedBy || "",
    taps: opts.settings.includeTaps
      ? uniqueSorted(isMerge ? [...drop(prev.taps, removedLocally?.taps, false), ...locTaps] : locTaps, isValidTap)
      : prev.taps,
    formulae: opts.settings.includeFormulae
      ? uniqueSorted(isMerge ? [...drop(prev.formulae, removedLocally?.formulae, true), ...locForm] : locForm, isValidPackageName)
      : prev.formulae,
    casks: opts.settings.includeCasks
      ? uniqueSorted(isMerge ? [...drop(prev.casks, removedLocally?.casks, true), ...locCask] : locCask, isValidPackageName)
      : prev.casks,
    npm: opts.settings.includeNpm
      ? uniqueSorted(isMerge ? [...drop(prev.npm, removedLocally?.npm, false), ...locNpm] : locNpm, isValidNpmPackage)
      : prev.npm,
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
