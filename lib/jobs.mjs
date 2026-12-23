// Serialized Homebrew job queue with live SSE log streaming and cancellation.
// Ensures only one mutating brew command runs at a time so Homebrew locks never collide.

import { randomUUID } from "node:crypto"
import { spawnBrew } from "./brew.mjs"
import { spawnNpm } from "./npm.mjs"

const MAX_HISTORY = 25
const MAX_LOGS = 2000

export class JobManager {
  constructor({ spawnFn = spawnBrew, spawnNpmFn = spawnNpm, onComplete = null } = {}) {
    this.spawnFn = spawnFn
    this.spawnNpmFn = spawnNpmFn
    this.onComplete = onComplete
    this.jobs = new Map()
    this.order = []
    this.queue = []
    this.running = null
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
  enqueue({ title, steps }) {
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
      logs: [],
      listeners: new Set(),
      child: null,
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
      this._appendLog(job, "system", "Cancelling running brew process…")
      try {
        job.child.kill("SIGTERM")
      } catch {}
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
    if (this.running) return
    while (this.queue.length > 0) {
      const next = this.queue.shift()
      if (!next || next.cancelled) continue
      this.running = next
      await this._run(next)
      this.running = null
    }
  }

  async _run(job) {
    job.status = "running"
    job.startedAt = new Date().toISOString()
    this._emit(job, "status", this._publicView(job))

    const stepErrors = []
    try {
      for (let i = 0; i < job.steps.length; i++) {
        if (job.cancelled) break
        const step = job.steps[i]
        const cmdName = step.runner === "npm" ? "npm" : "brew"
        job.stepIndex = i
        job.currentStep = step.label || `${cmdName} ${step.args.join(" ")}`
        this._appendLog(job, "cmd", `$ ${cmdName} ${step.args.join(" ")}`)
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
          if (step.continueOnError) {
            stepErrors.push(stepErr)
            this._appendLog(job, "stderr", stepErr)
          } else {
            throw new Error(stepErr)
          }
        }
      }

      if (job.cancelled) {
        job.status = "cancelled"
        this._appendLog(job, "system", "Cancelled.")
      } else if (stepErrors.length > 0) {
        job.stepIndex = job.steps.length
        job.status = "failed"
        job.error = stepErrors.join("; ")
      } else {
        job.stepIndex = job.steps.length
        job.status = "succeeded"
        this._appendLog(job, "system", "Completed successfully.")
      }
    } catch (err) {
      job.status = job.cancelled ? "cancelled" : "failed"
      job.error = String(err?.message || err)
      this._appendLog(job, "stderr", job.error)
    } finally {
      job.child = null
      job.endedAt = new Date().toISOString()
      if (this.onComplete) {
        try {
          this.onComplete(job)
        } catch {}
      }
      this._emit(job, "done", this._publicView(job))
    }
  }

  _runStep(job, step) {
    return new Promise((resolve, reject) => {
      let child
      try {
        child = step.runner === "npm"
          ? this.spawnNpmFn(step.args)
          : this.spawnFn(step.args, { envExtra: step.envExtra || null })
      } catch (err) {
        reject(err)
        return
      }
      job.child = child
      child.stdout?.on("data", (buf) => this._appendLog(job, "stdout", buf.toString("utf8")))
      child.stderr?.on("data", (buf) => this._appendLog(job, "stderr", buf.toString("utf8")))
      child.once("error", (err) => reject(err))
      child.once("close", (code) => resolve(code ?? 1))
    })
  }
}
