// Lightweight, unref'd periodic task scheduler for Homebrew & global npm maintenance.
// Runs inside Magpie's persistent plugin host and never blocks short-lived CLI or test processes.

import { normalizeSchedule } from "./sync.mjs"

const HOUR_MS = 60 * 60 * 1000

export const TASK_IDS = ["syncMissing", "brewUpdate", "brewUpgrade", "npmUpgrade"]

export class TaskScheduler {
  /**
   * @param {{ runners: Record<string, () => Promise<{ triggered?: boolean, job?: { id: string }, reason?: string }>> }} opts
   */
  constructor({ runners }) {
    this.runners = runners || {}
    this.config = normalizeSchedule({})
    this.timers = new Map()
    this.state = {}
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
    const fn = this.runners[id]
    if (!fn) throw new Error(`Unknown scheduled task: ${id}`)
    const rec = this.state[id]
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
  }
}
