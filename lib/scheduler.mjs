// Lightweight, unref'd periodic task scheduler for Homebrew & global npm maintenance.
// Runs inside Magpie's persistent plugin host and never blocks short-lived CLI or test processes.

import { normalizeSchedule } from "./sync.mjs"

const HOUR_MS = 60 * 60 * 1000

export const TASK_IDS = ["syncMissing", "brewUpdate", "brewUpgrade", "npmUpgrade"]

export class TaskScheduler {
  /**
   * @param {{ runners: Record<string, (ctx?: { manual?: boolean }) => Promise<{ triggered?: boolean, job?: { id: string }, reason?: string }>> }} opts
   */
  constructor({ runners }) {
    this.runners = runners || {}
    this.config = normalizeSchedule({})
    this.timers = new Map()
    this.state = {}
    this.dynamicDefs = []
    this.dynamicRunners = new Map()
    this.dynamicTimers = new Map()
    this.dynamicState = new Map()
    this._startTimers = true
    for (const id of TASK_IDS) {
      this.state[id] = {
        id,
        intervalHours: 0,
        lastRunAt: "",
        nextRunAt: "",
        lastStatus: "idle",
        lastJobId: "",
      }
    }
  }

  _hoursFor(id) {
    if (!this.config.enabled) return 0
    switch (id) {
      case "syncMissing": return this.config.syncMissingHours
      case "brewUpdate": return this.config.brewUpdateHours
      case "brewUpgrade": return this.config.brewUpgradeHours
      case "npmUpgrade": return this.config.npmUpgradeHours
      default: return 0
    }
  }

  configure(rawSchedule, { startTimers = true } = {}) {
    this.stop()
    this._startTimers = startTimers
    this.config = normalizeSchedule(rawSchedule)
    for (const id of TASK_IDS) {
      const hours = this._hoursFor(id)
      this.state[id].intervalHours = hours
      if (startTimers && hours > 0) {
        this._arm(id, hours * HOUR_MS)
      } else {
        this.state[id].nextRunAt = ""
      }
    }
    this._rearmDynamicTimers(startTimers)
  }

  configureDynamicTasks(defs, { startTimers = this._startTimers } = {}) {
    this._stopDynamicTimers()
    const list = Array.isArray(defs) ? defs : []
    this.dynamicDefs = list
    const nextIds = new Set(list.map((d) => d.id))
    for (const id of [...this.dynamicState.keys()]) {
      if (!nextIds.has(id)) this.dynamicState.delete(id)
    }
    this.dynamicRunners.clear()
    for (const def of list) {
      this.dynamicRunners.set(def.id, def.run)
      const prev = this.dynamicState.get(def.id)
      this.dynamicState.set(def.id, {
        id: def.id,
        name: def.name || def.id,
        provider: def.provider || "opencode",
        agent: def.agent || "",
        intervalHours: Number(def.intervalHours) || 0,
        lastRunAt: prev?.lastRunAt || "",
        nextRunAt: "",
        lastStatus: prev?.lastStatus || "idle",
        lastJobId: prev?.lastJobId || "",
      })
    }
    this._rearmDynamicTimers(startTimers)
  }

  _rearmDynamicTimers(startTimers) {
    this._stopDynamicTimers()
    for (const def of this.dynamicDefs) {
      const rec = this.dynamicState.get(def.id)
      if (!rec) continue
      const hours = this.config.enabled ? (Number(def.intervalHours) || 0) : 0
      rec.intervalHours = Number(def.intervalHours) || 0
      if (startTimers && hours > 0) {
        this._armDynamic(def.id, hours * HOUR_MS)
      } else {
        rec.nextRunAt = ""
      }
    }
  }

  _armDynamic(id, delayMs) {
    const prev = this.dynamicTimers.get(id)
    if (prev) clearTimeout(prev)
    const rec = this.dynamicState.get(id)
    if (!rec) return
    rec.nextRunAt = new Date(Date.now() + delayMs).toISOString()
    const timer = setTimeout(async () => {
      this.dynamicTimers.delete(id)
      await this.runNow(id, { manual: false }).catch(() => {})
      const cur = this.dynamicState.get(id)
      const hours = this.config.enabled && cur ? (Number(cur.intervalHours) || 0) : 0
      if (hours > 0) this._armDynamic(id, hours * HOUR_MS)
      else if (cur) cur.nextRunAt = ""
    }, delayMs)
    timer.unref?.()
    this.dynamicTimers.set(id, timer)
  }

  _stopDynamicTimers() {
    for (const timer of this.dynamicTimers.values()) {
      clearTimeout(timer)
    }
    this.dynamicTimers.clear()
    for (const rec of this.dynamicState.values()) {
      rec.nextRunAt = ""
    }
  }

  _arm(id, delayMs) {
    const prev = this.timers.get(id)
    if (prev) clearTimeout(prev)
    const nextAt = new Date(Date.now() + delayMs).toISOString()
    this.state[id].nextRunAt = nextAt
    const timer = setTimeout(async () => {
      this.timers.delete(id)
      await this.runNow(id, { manual: false }).catch(() => {})
      const hours = this._hoursFor(id)
      if (hours > 0) this._arm(id, hours * HOUR_MS)
      else this.state[id].nextRunAt = ""
    }, delayMs)
    timer.unref?.()
    this.timers.set(id, timer)
  }

  async runNow(id, { manual = true } = {}) {
    const fn = this.runners[id] || this.dynamicRunners.get(id)
    if (!fn) throw new Error(`Unknown scheduled task: ${id}`)
    const rec = this.state[id] || this.dynamicState.get(id)
    rec.lastRunAt = new Date().toISOString()
    rec.lastStatus = "running"
    try {
      const res = await fn({ manual })
      if (res?.triggered && res.job) {
        rec.lastStatus = "triggered"
        rec.lastJobId = res.job.id || ""
      } else {
        rec.lastStatus = res?.reason || "skipped"
      }
      return res
    } catch (err) {
      rec.lastStatus = `error: ${err?.message || err}`
      throw err
    }
  }

  status() {
    return {
      config: { ...this.config },
      tasks: TASK_IDS.map((id) => ({ ...this.state[id] })),
      aiTasks: this.dynamicDefs.map((d) => ({ ...(this.dynamicState.get(d.id) || {}) })),
    }
  }

  stop() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
    for (const id of TASK_IDS) {
      this.state[id].nextRunAt = ""
    }
    this._stopDynamicTimers()
  }
}
