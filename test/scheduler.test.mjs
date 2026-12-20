import assert from "node:assert/strict"
import test from "node:test"
import { TaskScheduler } from "../lib/scheduler.mjs"

test("TaskScheduler configures intervals, executes tasks on demand, and stops cleanly", async () => {
  const ran = []
  const sched = new TaskScheduler({
    runners: {
      syncMissing: async () => { ran.push("syncMissing"); return { triggered: true, job: { id: "j1" } } },
      brewUpdate: async () => { ran.push("brewUpdate"); return { triggered: false, reason: "skipped" } },
      brewUpgrade: async () => ({ triggered: false, reason: "skipped" }),
      npmUpgrade: async () => ({ triggered: true, job: { id: "j2" } }),
    },
  })

  sched.configure({ enabled: true, syncMissingHours: 6, brewUpdateHours: 24, brewUpgradeHours: 0, npmUpgradeHours: 168 })
  const st1 = sched.status()
  assert.equal(st1.config.enabled, true)
  const syncTask = st1.tasks.find((t) => t.id === "syncMissing")
  assert.equal(syncTask.intervalHours, 6)
  assert.ok(syncTask.nextRunAt)

  const upgradeTask = st1.tasks.find((t) => t.id === "brewUpgrade")
  assert.equal(upgradeTask.intervalHours, 0)
  assert.equal(upgradeTask.nextRunAt, "")

  await sched.runNow("syncMissing")
  assert.deepEqual(ran, ["syncMissing"])
  const st2 = sched.status()
  assert.equal(st2.tasks.find((t) => t.id === "syncMissing").lastStatus, "triggered")
  assert.equal(st2.tasks.find((t) => t.id === "syncMissing").lastJobId, "j1")

  sched.stop()
  assert.equal(sched.status().tasks.every((t) => t.nextRunAt === ""), true)
})
