// Serialized Homebrew job queue with live SSE log streaming and cancellation.
// Ensures only one mutating brew command runs at a time so Homebrew locks never collide.

import { randomUUID } from "node:crypto"
import { spawnBrew } from "./brew.mjs"
import { spawnNpm } from "./npm.mjs"
import { spawnAi } from "./opencode.mjs"

const MAX_HISTORY = 25
const MAX_LOGS = 2000

export class JobManager {
  constructor({ spawnFn = spawnBrew, spawnNpmFn = spawnNpm, spawnAiFn = spawnAi, onStart = null, onComplete = null } = {}) {
    this.spawnFn = spawnFn
    this.spawnNpmFn = spawnNpmFn
    this.spawnAiFn = spawnAiFn
    this.onStart = onStart
    this.onComplete = onComplete
    this.jobs = new Map()
    this.order = []
    this.queue = []
    this.running = null
    this.pumping = false
  }

  isBusy() {
    return Boolean(this.running || this.queue.length > 0)
  }

  list() {
    return this.order
      .slice()
      .reverse()
      .map((id) => this._publicView(this.jobs.get(id)))
      .filter(Boolean)
  }

  get(id) {
    const job = this.jobs.get(id)
    return job ? this._publicView(job) : null
  }

  /**
   * Enqueue a multi-step brew job.
   * Each step: { label: string, args: string[], envExtra?: object }
   */
  enqueue({ title, steps, meta = null }) {
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error("Job requires at least one step")
    }
    const id = randomUUID().slice(0, 12)
    const job = {
      id,
      title: String(title || "brew task"),
      status: "queued", // queued | running | succeeded | failed | cancelled
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      stepIndex: 0,
      stepCount: steps.length,
      currentStep: steps[0].label || "",
      error: "",
      steps,
      meta,
      succeededKeys: [],
      failedKeys: [],
      logs: [],
      listeners: new Set(),
      child: null,
      killTimer: null,
      cancelled: false,
    }
    this.jobs.set(id, job)
    this.order.push(id)
    while (this.order.length > MAX_HISTORY) {
      const oldest = this.order.shift()
      if (oldest && oldest !== this.running?.id) {
        this.jobs.delete(oldest)
      }
    }
    this.queue.push(job)
    this._pump()
    return this._publicView(job)
  }

  subscribe(id, listener) {
    const job = this.jobs.get(id)
    if (!job) return null
    job.listeners.add(listener)
    return () => job.listeners.delete(listener)
  }

  cancel(id) {
    const job = this.jobs.get(id)
    if (!job) return false
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
      return false
    }
    job.cancelled = true
    if (job.status === "queued") {
      job.status = "cancelled"
      job.endedAt = new Date().toISOString()
      this._appendLog(job, "system", "Cancelled before starting.")
      this._emit(job, "done", this._publicView(job))
      return true
    }
    if (job.child && !job.child.killed) {
      const procLabel = job.steps[job.stepIndex]?.runner === "npm" ? "npm" : "brew"
      this._appendLog(job, "system", `Cancelling running ${procLabel} process…`)
      try {
        job.child.kill("SIGTERM")
      } catch {}
      const childRef = job.child
      clearTimeout(job.killTimer)
      job.killTimer = setTimeout(() => {
        try {
          childRef.kill("SIGKILL")
        } catch {}
      }, 5000)
      job.killTimer.unref?.()
    }
    return true
  }

  _publicView(job) {
    if (!job) return null
    return {
      id: job.id,
      title: job.title,
      status: job.status,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      stepIndex: job.stepIndex,
      stepCount: job.stepCount,
      currentStep: job.currentStep,
      error: job.error,
      logs: job.logs,
    }
  }

  _appendLog(job, stream, text) {
    const lines = String(text).replace(/\r\n/g, "\n").split("\n")
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (i === lines.length - 1 && line === "") continue
      const entry = { ts: new Date().toISOString(), stream, line }
      job.logs.push(entry)
      if (job.logs.length > MAX_LOGS) job.logs.shift()
      this._emit(job, "log", entry)
    }
  }

  _emit(job, event, payload) {
    for (const fn of job.listeners) {
      try {
        fn(event, payload)
      } catch {}
    }
  }

  async _pump() {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()
        if (!next || next.cancelled) continue
        this.running = next
        await this._run(next)
      }
    } finally {
      this.running = null
      this.pumping = false
    }
  }

  async _run(job) {
    job.status = "running"
    job.startedAt = new Date().toISOString()
    const startView = this._publicView(job)
    this._emit(job, "status", startView)
    if (this.onStart) {
      try {
        this.onStart(startView)
      } catch {}
    }

    let finalStatus = "succeeded"
    const stepErrors = []
    try {
      for (let i = 0; i < job.steps.length; i++) {
        if (job.cancelled) break
        const step = job.steps[i]
        const isAi = step.runner === "ai" || step.runner === "opencode"
        const cmdName = step.runner === "npm" ? "npm" : isAi ? (step.provider || "opencode") : "brew"
        job.stepIndex = i
        job.currentStep = step.label || `${cmdName} ${step.args.join(" ")}`
        const displayArgs = isAi
          ? step.args.map((a, idx) => (idx === step.args.length - 1 && a.length > 100 ? `${JSON.stringify(a.slice(0, 96) + "…")}` : a))
          : step.args
        this._appendLog(job, "cmd", `$ ${cmdName} ${displayArgs.join(" ")}`)
        this._emit(job, "status", this._publicView(job))

        let stepErr = null
        try {
          const code = await this._runStep(job, step)
          if (job.cancelled) break
          if (code !== 0) {
            stepErr = `Command "${cmdName} ${step.args.join(" ")}" exited with code ${code}`
          }
        } catch (err) {
          if (job.cancelled) break
          stepErr = String(err?.message || err)
        }

        if (stepErr) {
          if (step.itemKey) job.failedKeys.push(step.itemKey)
          if (step.continueOnError) {
            stepErrors.push(stepErr)
            this._appendLog(job, "stderr", stepErr)
          } else {
            throw new Error(stepErr)
          }
        } else if (!job.cancelled && step.itemKey) {
          job.succeededKeys.push(step.itemKey)
        }
      }

      if (job.cancelled) {
        finalStatus = "cancelled"
        this._appendLog(job, "system", "Cancelled.")
      } else if (stepErrors.length > 0) {
        job.stepIndex = job.steps.length
        finalStatus = "failed"
        job.error = stepErrors.join("; ")
      } else {
        job.stepIndex = job.steps.length
        finalStatus = "succeeded"
        this._appendLog(job, "system", "Completed successfully.")
      }
    } catch (err) {
      finalStatus = job.cancelled ? "cancelled" : "failed"
      job.error = String(err?.message || err)
      this._appendLog(job, "stderr", job.error)
    } finally {
      clearTimeout(job.killTimer)
      job.killTimer = null
      job.child = null
      const endedAt = new Date().toISOString()
      if (this.running === job) this.running = null
      if (this.onComplete) {
        try {
          await this.onComplete({ ...job, status: finalStatus, endedAt })
        } catch {}
      }
      job.status = finalStatus
      job.endedAt = endedAt
      this._emit(job, "done", this._publicView(job))
    }
  }

  _runStep(job, step) {
    return new Promise((resolve, reject) => {
      let child
      try {
        child = step.runner === "npm"
          ? this.spawnNpmFn(step.args)
          : (step.runner === "ai" || step.runner === "opencode")
            ? this.spawnAiFn(step.args, { provider: step.provider || "opencode" })
            : this.spawnFn(step.args, { envExtra: step.envExtra || null })
      } catch (err) {
        reject(err)
        return
      }
      job.child = child
      child.stdout?.on("data", (buf) => this._appendLog(job, "stdout", buf.toString("utf8")))
      child.stderr?.on("data", (buf) => this._appendLog(job, "stderr", buf.toString("utf8")))
      const finish = (fn) => (val) => {
        clearTimeout(job.killTimer)
        job.killTimer = null
        fn(val)
      }
      child.once("error", finish(reject))
      child.once("close", finish((code) => resolve(code ?? 1)))
    })
  }
}
