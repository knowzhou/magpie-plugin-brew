// Zero-polling filesystem watcher for Homebrew (Cellar, Caskroom, Taps) and global npm node_modules.
// Uses macOS native fs.watch with debouncing so terminal `brew install` / `brew remove` / `npm -g`
// changes are detected within ~1.5s with 0 idle CPU usage.

import { existsSync, readdirSync, watch } from "node:fs"
import path from "node:path"
import { findBrewBinary, resolveTapsDir } from "./brew.mjs"
import { findNpmBinary } from "./npm.mjs"

/**
 * Resolve existing directories to watch for Homebrew and global npm package changes.
 */
export function resolveWatchDirs() {
  const dirs = []
  const addIfExists = (dir, label) => {
    if (!dir) return
    const resolved = path.resolve(dir)
    if (!dirs.some((d) => d.dir === resolved) && existsSync(resolved)) {
      dirs.push({ dir: resolved, label })
    }
  }

  const brewBin = findBrewBinary()
  const brewPrefix = brewBin ? path.resolve(path.dirname(brewBin), "..") : ""
  if (brewPrefix) {
    addIfExists(path.join(brewPrefix, "Cellar"), "Cellar")
    addIfExists(path.join(brewPrefix, "Caskroom"), "Caskroom")
    addIfExists(resolveTapsDir(brewPrefix), "Taps")
  } else {
    addIfExists("/opt/homebrew/Cellar", "Cellar")
    addIfExists("/opt/homebrew/Caskroom", "Caskroom")
    addIfExists(resolveTapsDir("/opt/homebrew"), "Taps")
    addIfExists("/usr/local/Cellar", "Cellar")
    addIfExists("/usr/local/Caskroom", "Caskroom")
    addIfExists(resolveTapsDir("/usr/local"), "Taps")
  }

  if (process.env.NPM_CONFIG_PREFIX) {
    addIfExists(path.join(process.env.NPM_CONFIG_PREFIX, "lib", "node_modules"), "npm")
  }
  const npmBin = findNpmBinary()
  if (npmBin) {
    const npmPrefix = path.resolve(path.dirname(npmBin), "..")
    addIfExists(path.join(npmPrefix, "lib", "node_modules"), "npm")
  }

  return dirs
}

export class PackageWatcher {
  constructor({ dirs = null, debounceMs = 1500, onChange = null } = {}) {
    this.dirs = dirs
    this.debounceMs = debounceMs
    this.onChange = onChange
    this.watchers = []
    this.watchedDirs = new Set()
    this.timer = null
    this.pendingLabels = new Set()
    this.closed = false
    this.watched = []
  }

  _watchSubdirs(parentDir, label, filterFn) {
    try {
      for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        if (filterFn && !filterFn(entry.name)) continue
        this._attachWatcher(path.join(parentDir, entry.name), label, false)
      }
    } catch {}
  }

  _attachWatcher(dir, label, watchChildren) {
    const resolved = path.resolve(dir)
    if (this.closed || !resolved || this.watchedDirs.has(resolved) || !existsSync(resolved)) return
    try {
      const w = watch(resolved, { persistent: false }, (_eventType, filename) => {
        if (this.closed) return
        const name = filename ? String(filename) : ""
        if (name.startsWith(".")) return
        // Dynamically watch newly created @scope dirs in node_modules or user dirs in Taps
        if (watchChildren && name) {
          if (label === "npm" && name.startsWith("@")) {
            this._attachWatcher(path.join(resolved, name), label, false)
          } else if (label === "Taps") {
            this._attachWatcher(path.join(resolved, name), label, false)
          }
        }
        this.pendingLabels.add(label)
        this._scheduleFlush()
      })
      w.on("error", () => {})
      w.unref?.()
      this.watchers.push(w)
      this.watchedDirs.add(resolved)
      this.watched.push({ dir: resolved, label })
      if (watchChildren) {
        if (label === "npm") {
          this._watchSubdirs(resolved, label, (n) => n.startsWith("@"))
        } else if (label === "Taps") {
          this._watchSubdirs(resolved, label, (n) => !n.startsWith("."))
        }
      }
    } catch {
      // Ignore directories that cannot be watched in restricted environments
    }
  }

  start() {
    if (this.closed) return this.watched
    const targets = Array.isArray(this.dirs) ? this.dirs : resolveWatchDirs()
    for (const item of targets) {
      const dir = typeof item === "string" ? item : item.dir
      const label = typeof item === "string" ? path.basename(item) : (item.label || path.basename(dir))
      this._attachWatcher(dir, label, label === "npm" || label === "Taps")
    }
    return this.watched
  }

  _scheduleFlush() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.closed) return
      const sources = [...this.pendingLabels]
      this.pendingLabels.clear()
      if (this.onChange) {
        try {
          this.onChange({ at: new Date().toISOString(), sources })
        } catch {}
      }
    }, this.debounceMs)
    this.timer.unref?.()
  }

  stop() {
    this.closed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    for (const w of this.watchers) {
      try {
        w.close()
      } catch {}
    }
    this.watchers = []
    this.watchedDirs.clear()
    this.pendingLabels.clear()
  }
}
