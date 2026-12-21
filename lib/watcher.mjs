// Zero-polling filesystem watcher for Homebrew (Cellar, Caskroom, Taps) and global npm node_modules.
// Uses macOS native fs.watch with debouncing so terminal `brew install` / `brew remove` / `npm -g`
// changes are detected within ~1.5s with 0 idle CPU usage.

import { existsSync, watch } from "node:fs"
import path from "node:path"
import { findBrewBinary } from "./brew.mjs"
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
    addIfExists(path.join(brewPrefix, "Library", "Taps"), "Taps")
  } else {
    addIfExists("/opt/homebrew/Cellar", "Cellar")
    addIfExists("/opt/homebrew/Caskroom", "Caskroom")
    addIfExists("/usr/local/Cellar", "Cellar")
    addIfExists("/usr/local/Caskroom", "Caskroom")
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
    this.timer = null
    this.pendingLabels = new Set()
    this.closed = false
    this.watched = []
  }

  start() {
    if (this.closed) return this.watched
    const targets = Array.isArray(this.dirs) ? this.dirs : resolveWatchDirs()
    for (const item of targets) {
      const dir = typeof item === "string" ? item : item.dir
      const label = typeof item === "string" ? path.basename(item) : (item.label || path.basename(dir))
      if (!dir || !existsSync(dir)) continue
      try {
        const w = watch(dir, { persistent: false }, (_eventType, filename) => {
          if (this.closed) return
          if (filename && String(filename).startsWith(".")) return
          this.pendingLabels.add(label)
          this._scheduleFlush()
        })
        w.on("error", () => {})
        w.unref?.()
        this.watchers.push(w)
        this.watched.push({ dir, label })
      } catch {
        // Ignore directories that cannot be watched in restricted environments
      }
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
    this.pendingLabels.clear()
  }
}
