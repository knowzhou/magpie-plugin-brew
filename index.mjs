// Magpie plugin entrypoint:
// 1. Starts the local HTTP service backing the "Brew Sync" page in Magpie's window.
// 2. Exposes Homebrew management & sync MCP tools on /mcp/magpie/tools for AI agents.
// Note: Every exported function in a Magpie plugin module is treated as a plugin factory,
// so keep helpers in ./lib/* and export only BrewSync here.

import {
  assertValidNames,
  getBrewConfig,
  getBrewServices,
  getLocalInventory,
  inventoryToSyncLists,
  runBrew,
  runBrewDoctor,
  searchPackages,
  SERVICE_ACTIONS,
} from "./lib/brew.mjs"
import { assertValidNpmNames, runNpm, searchNpmPackages } from "./lib/npm.mjs"
import { AI_TASK_PRESETS, buildAiArgs, getPresetById, runAiTask } from "./lib/opencode.mjs"
import { createBrewServer, startListeningInBackground } from "./lib/server.mjs"
import {
  loadLastSeen,
  loadLocalPrefs,
  mergeLocalPrefs,
  nextLastSeen,
  saveLastSeen,
} from "./lib/state.mjs"
import {
  buildManifest,
  computeDiff,
  DEFAULT_PORT,
  formatBrewfile,
  normalizeOptions,
} from "./lib/sync.mjs"
import { PackageWatcher } from "./lib/watcher.mjs"

let stopActiveServer = null
let activeScheduler = null
let activeWatcher = null
let autoSyncTimer = null
let activeShutdownHandler = null

const AUTO_SYNC_DELAY_MS = 5_000

function startPageService(opts) {
  if (activeShutdownHandler) {
    process.removeListener("SIGTERM", activeShutdownHandler)
    process.removeListener("SIGINT", activeShutdownHandler)
    process.removeListener("beforeExit", activeShutdownHandler)
    activeShutdownHandler = null
  }
  if (autoSyncTimer) {
    clearTimeout(autoSyncTimer)
    autoSyncTimer = null
  }
  if (activeScheduler) {
    activeScheduler.stop()
    activeScheduler = null
  }
  if (activeWatcher) {
    activeWatcher.stop()
    activeWatcher = null
  }
  if (stopActiveServer) {
    stopActiveServer()
    stopActiveServer = null
  }
  const envPort = Number(process.env.MAGPIE_BREW_PORT)
  const port = Number.isInteger(opts.port) && opts.port > 0
    ? opts.port
    : (Number.isInteger(envPort) && envPort > 0 ? envPort : DEFAULT_PORT)

  const { server, jobManager, scheduler, invalidateCache, syncLastSeen, runAutoInstallCheck, broadcastEvent, closeEvents, syncAiTasksToScheduler } = createBrewServer({
    getInitialOptions: () => opts,
  })
  stopActiveServer = startListeningInBackground(server, port)
  activeScheduler = scheduler
  const startTimers = process.env.MAGPIE_BREW_NO_AUTO_INSTALL !== "1"
  scheduler.configure(opts.schedule, { startTimers })
  syncAiTasksToScheduler(opts.aiTasks || [], { startTimers })

  // Watch Cellar / Caskroom / Taps / global npm for instant terminal install/uninstall detection
  if (process.env.MAGPIE_BREW_NO_WATCH !== "1") {
    activeWatcher = new PackageWatcher({
      onChange: (info) => {
        invalidateCache()
        if (jobManager.isBusy()) return
        broadcastEvent("inventory-changed", info)
        syncLastSeen().catch(() => {})
      },
    })
    activeWatcher.start()
  }

  // Auto-sync missing/removed packages after a short delay (unref'd so short-lived CLI/test processes exit cleanly)
  if ((opts.settings.autoInstallMissing || opts.settings.autoUninstallRemoved) && process.env.MAGPIE_BREW_NO_AUTO_INSTALL !== "1") {
    autoSyncTimer = setTimeout(() => {
      autoSyncTimer = null
      runAutoInstallCheck(opts).catch(() => {})
    }, AUTO_SYNC_DELAY_MS)
    autoSyncTimer.unref?.()
  }

  const shutdown = () => {
    if (autoSyncTimer) {
      clearTimeout(autoSyncTimer)
      autoSyncTimer = null
    }
    if (activeScheduler) {
      activeScheduler.stop()
      activeScheduler = null
    }
    if (activeWatcher) {
      activeWatcher.stop()
      activeWatcher = null
    }
    if (stopActiveServer) {
      closeEvents()
      stopActiveServer()
      stopActiveServer = null
    }
  }
  activeShutdownHandler = shutdown
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
  process.once("beforeExit", shutdown)
  return { scheduler, invalidateCache, syncLastSeen, broadcastEvent }
}

export const BrewSync = async (_input, rawOptions) => {
  // Brew Sync is macOS-only; stay completely inactive on Windows (no server, watcher, scheduler, or tools).
  if (process.platform === "win32") {
    return {}
  }
  const baseOpts = normalizeOptions(rawOptions)
  const localPrefs = await loadLocalPrefs().catch(() => null)
  const opts = mergeLocalPrefs(baseOpts, localPrefs)
  const { scheduler, invalidateCache, syncLastSeen, broadcastEvent } = startPageService(opts)

  async function currentOptions() {
    const freshPrefs = await loadLocalPrefs().catch(() => null)
    return mergeLocalPrefs(baseOpts, freshPrefs)
  }

  async function computeMcpDiff(inv, curOpts) {
    const localLists = inventoryToSyncLists(inv, { leavesOnly: curOpts.settings.leavesOnly })
    const prevSeen = await loadLastSeen().catch(() => null)
    const diffOpts = inv?.npm?.listFailed
      ? { ...curOpts, settings: { ...curOpts.settings, includeNpm: false } }
      : curOpts
    const diff = computeDiff(localLists, diffOpts, prevSeen)
    const effectiveLocal = inv?.npm?.listFailed
      ? { ...localLists, npm: prevSeen?.npm || [] }
      : localLists
    await saveLastSeen(nextLastSeen(prevSeen, effectiveLocal, curOpts.manifest)).catch(() => {})
    return { localLists, diff }
  }

  return {
    tool: {
      status: {
        description:
          "Check macOS Homebrew environment, installed taps/formulae/casks counts, and sync status against Magpie's synced Brew manifest.",
        args: {
          type: "object",
          properties: {},
        },
        async execute() {
          const curOpts = await currentOptions()
          const inv = await getLocalInventory()
          const { diff } = await computeMcpDiff(inv, curOpts)
          return {
            env: inv.env,
            localSummary: inv.summary,
            manifest: {
              updatedAt: curOpts.manifest.updatedAt,
              updatedBy: curOpts.manifest.updatedBy,
              taps: curOpts.manifest.taps.length,
              formulae: curOpts.manifest.formulae.length,
              casks: curOpts.manifest.casks.length,
              npm: curOpts.manifest.npm.length,
            },
            sync: diff.summary,
            schedule: scheduler.status(),
          }
        },
      },

      list: {
        description:
          "List locally installed Homebrew taps, formulae (top-level leaves or all), casks, and global npm packages.",
        args: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              enum: ["all", "formula", "cask", "tap", "npm"],
              description: "Which category to list (default: all)",
            },
            leavesOnly: {
              type: "boolean",
              description: "For formulae, list only top-level leaves installed on request (default: true)",
            },
            outdatedOnly: {
              type: "boolean",
              description: "Return only outdated formulae and casks (default: false)",
            },
            query: {
              type: "string",
              description: "Case-insensitive substring filter on name or description",
            },
          },
        },
        async execute(args = {}) {
          const inv = await getLocalInventory()
          const kind = args.kind || "all"
          const leavesOnly = args.leavesOnly !== false
          const outdatedOnly = Boolean(args.outdatedOnly)
          const q = String(args.query || "").trim().toLowerCase()

          const filterPkg = (p) => {
            if (outdatedOnly && !p.outdated) return false
            if (q && !p.name.toLowerCase().includes(q) && !p.desc.toLowerCase().includes(q)) return false
            return true
          }

          const out = { summary: inv.summary }
          if (kind === "all" || kind === "tap") {
            out.taps = q ? inv.taps.filter((t) => t.toLowerCase().includes(q)) : inv.taps
          }
          if (kind === "all" || kind === "formula") {
            const list = leavesOnly ? inv.formulae.filter((f) => f.isLeaf || f.installedOnRequest) : inv.formulae
            out.formulae = list.filter(filterPkg).map((f) => ({
              name: f.name,
              version: f.version,
              latestVersion: f.latestVersion,
              outdated: f.outdated,
              desc: f.desc,
            }))
          }
          if (kind === "all" || kind === "cask") {
            out.casks = inv.casks.filter(filterPkg).map((c) => ({
              name: c.name,
              displayName: c.displayName,
              version: c.version,
              latestVersion: c.latestVersion,
              outdated: c.outdated,
              desc: c.desc,
            }))
          }
          if (kind === "all" || kind === "npm") {
            out.npm = (inv.npm?.packages || []).filter(filterPkg).map((p) => ({
              name: p.name,
              version: p.version,
              latestVersion: p.latestVersion || "",
              outdated: Boolean(p.outdated),
            }))
          }
          return out
        },
      },

      search: {
        description: "Search Homebrew formulae/casks and/or npm packages by keyword.",
        args: {
          type: "object",
          properties: {
            query: { type: "string", description: "Package name or keyword to search" },
            scope: { type: "string", enum: ["all", "brew", "npm"], description: "Registry to search (default: all)" },
          },
          required: ["query"],
        },
        async execute(args = {}) {
          const scope = args.scope || "all"
          const [brewRes, npmRes] = await Promise.all([
            scope === "npm" ? Promise.resolve({ formulae: [], casks: [] }) : searchPackages(args.query).catch(() => ({ formulae: [], casks: [] })),
            scope === "brew" ? Promise.resolve([]) : searchNpmPackages(args.query).catch(() => []),
          ])
          return { ...brewRes, npm: npmRes }
        },
      },

      diff: {
        description:
          "Compare this Mac's installed Homebrew taps, formulae, and casks against the Magpie-synced manifest.",
        args: {
          type: "object",
          properties: {},
        },
        async execute() {
          const curOpts = await currentOptions()
          const inv = await getLocalInventory()
          if (!inv.env.installed && !inv.npm?.installed) return { installed: false, error: "Homebrew is not installed" }
          const { diff } = await computeMcpDiff(inv, curOpts)
          return {
            hostname: inv.env.hostname,
            manifestUpdatedAt: curOpts.manifest.updatedAt,
            manifestUpdatedBy: curOpts.manifest.updatedBy,
            diff,
          }
        },
      },

      install: {
        description: "Install one or more Homebrew formulae, casks, taps, or global npm packages on this Mac.",
        args: {
          type: "object",
          properties: {
            packages: {
              type: "array",
              items: { type: "string" },
              description: "List of package or tap names to install",
            },
            kind: {
              type: "string",
              enum: ["formula", "cask", "tap", "npm"],
              description: "Package type (default: formula)",
            },
          },
          required: ["packages"],
        },
        async execute(args = {}) {
          const notifyMcpChange = () => {
            invalidateCache()
            broadcastEvent("inventory-changed", { at: new Date().toISOString(), sources: ["mcp"] })
          }
          if (args.kind === "npm") {
            const names = assertValidNpmNames(args.packages)
            const r = await runNpm(["install", "-g", ...names], { timeout: 300_000 })
            await syncLastSeen().catch(() => {})
            notifyMcpChange()
            return { ok: true, kind: "npm", installed: names, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
          }
          const kind = args.kind === "cask" ? "cask" : args.kind === "tap" ? "tap" : "formula"
          const names = assertValidNames(args.packages, kind === "tap" ? "tap" : "package")
          if (kind === "tap") {
            const outputs = []
            for (const t of names) {
              const r = await runBrew(["tap", t], { timeout: 180_000 })
              outputs.push({ tap: t, stdout: r.stdout.trim(), stderr: r.stderr.trim() })
            }
            await syncLastSeen().catch(() => {})
            notifyMcpChange()
            return { ok: true, kind, installed: names, outputs }
          }
          const flag = kind === "cask" ? "--cask" : "--formula"
          const r = await runBrew(["install", flag, ...names], { timeout: 540_000 })
          await syncLastSeen().catch(() => {})
          notifyMcpChange()
          return { ok: true, kind, installed: names, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
        },
      },

      uninstall: {
        description: "Uninstall one or more Homebrew formulae, casks, taps, or global npm packages from this Mac.",
        args: {
          type: "object",
          properties: {
            packages: {
              type: "array",
              items: { type: "string" },
              description: "List of package or tap names to uninstall",
            },
            kind: {
              type: "string",
              enum: ["formula", "cask", "tap", "npm"],
              description: "Package type (default: formula)",
            },
          },
          required: ["packages"],
        },
        async execute(args = {}) {
          const notifyMcpChange = () => {
            invalidateCache()
            broadcastEvent("inventory-changed", { at: new Date().toISOString(), sources: ["mcp"] })
          }
          if (args.kind === "npm") {
            const names = assertValidNpmNames(args.packages)
            const r = await runNpm(["uninstall", "-g", ...names], { timeout: 180_000 })
            notifyMcpChange()
            return { ok: true, kind: "npm", removed: names, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
          }
          const kind = args.kind === "cask" ? "cask" : args.kind === "tap" ? "tap" : "formula"
          const names = assertValidNames(args.packages, kind === "tap" ? "tap" : "package")
          if (kind === "tap") {
            const outputs = []
            for (const t of names) {
              const r = await runBrew(["untap", t], { timeout: 120_000 })
              outputs.push({ tap: t, stdout: r.stdout.trim(), stderr: r.stderr.trim() })
            }
            notifyMcpChange()
            return { ok: true, kind, removed: names, outputs }
          }
          const flag = kind === "cask" ? "--cask" : "--formula"
          const r = await runBrew(["uninstall", flag, ...names], { timeout: 300_000 })
          notifyMcpChange()
          return { ok: true, kind, removed: names, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
        },
      },

      upgrade: {
        description: "Upgrade specified Homebrew formulae/casks, global npm packages, or all outdated packages.",
        args: {
          type: "object",
          properties: {
            all: { type: "boolean", description: "Upgrade all outdated packages" },
            packages: {
              type: "array",
              items: { type: "string" },
              description: "Specific packages to upgrade (ignored when all is true)",
            },
            kind: {
              type: "string",
              enum: ["formula", "cask", "npm"],
              description: "Package type (default: formula)",
            },
          },
        },
        async execute(args = {}) {
          const notifyMcpChange = () => {
            invalidateCache()
            broadcastEvent("inventory-changed", { at: new Date().toISOString(), sources: ["mcp"] })
          }
          if (args.kind === "npm") {
            if (args.all) {
              const r = await runNpm(["update", "-g"], { timeout: 300_000 })
              notifyMcpChange()
              return { ok: true, kind: "npm", all: true, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
            }
            const names = assertValidNpmNames(args.packages)
            const r = await runNpm(["install", "-g", ...names.map((n) => `${n}@latest`)], { timeout: 300_000 })
            notifyMcpChange()
            return { ok: true, kind: "npm", upgraded: names, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
          }
          if (args.all) {
            const r = await runBrew(["upgrade"], { timeout: 540_000 })
            notifyMcpChange()
            return { ok: true, all: true, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
          }
          const kind = args.kind === "cask" ? "cask" : "formula"
          const names = assertValidNames(args.packages, "package")
          const r = await runBrew(["upgrade", kind === "cask" ? "--cask" : "--formula", ...names], { timeout: 540_000 })
          notifyMcpChange()
          return { ok: true, kind, upgraded: names, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
        },
      },

      sync: {
        description:
          "Sync Homebrew and global npm packages using the Magpie-synced manifest: 'pull' installs missing taps/formulae/casks/npm onto this Mac, 'brewfile' exports a Brewfile.",
        args: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["pull", "brewfile"],
              description: "pull: install missing items from synced manifest; brewfile: generate Brewfile text",
            },
            source: {
              type: "string",
              enum: ["manifest", "local"],
              description: "For brewfile action: export from synced manifest or local installed packages (default: manifest)",
            },
            dryRun: {
              type: "boolean",
              description: "For pull action: return what would be installed without installing",
            },
          },
          required: ["action"],
        },
        async execute(args = {}) {
          const curOpts = await currentOptions()
          const inv = await getLocalInventory()
          const { localLists, diff } = await computeMcpDiff(inv, curOpts)

          if (args.action === "brewfile") {
            const manifest = args.source === "local"
              ? buildManifest(localLists, curOpts, { mode: "replace", host: inv.env.hostname })
              : curOpts.manifest
            return { source: args.source === "local" ? "local" : "manifest", brewfile: formatBrewfile(manifest) }
          }

          const plan = {
            taps: inv.env.installed ? diff.taps.missing : [],
            formulae: inv.env.installed ? diff.formulae.missing : [],
            casks: inv.env.installed ? diff.casks.missing : [],
            npm: inv.npm?.installed && !inv.npm?.listFailed ? diff.npm.missing : [],
          }
          if (args.dryRun || (plan.taps.length + plan.formulae.length + plan.casks.length + plan.npm.length === 0)) {
            return { ok: true, dryRun: Boolean(args.dryRun), plan, installed: { taps: [], formulae: [], casks: [], npm: [] } }
          }

          const outputs = []
          for (const t of plan.taps) {
            const r = await runBrew(["tap", t], { timeout: 180_000 })
            outputs.push({ step: `tap ${t}`, stdout: r.stdout.trim(), stderr: r.stderr.trim() })
          }
          if (plan.formulae.length > 0) {
            const r = await runBrew(["install", "--formula", ...plan.formulae], { timeout: 540_000 })
            outputs.push({ step: "install formulae", stdout: r.stdout.trim(), stderr: r.stderr.trim() })
          }
          if (plan.casks.length > 0) {
            const r = await runBrew(["install", "--cask", ...plan.casks], { timeout: 540_000 })
            outputs.push({ step: "install casks", stdout: r.stdout.trim(), stderr: r.stderr.trim() })
          }
          if (plan.npm.length > 0) {
            const r = await runNpm(["install", "-g", ...plan.npm], { timeout: 300_000 })
            outputs.push({ step: "install npm", stdout: r.stdout.trim(), stderr: r.stderr.trim() })
          }
          await syncLastSeen().catch(() => {})
          invalidateCache()
          broadcastEvent("inventory-changed", { at: new Date().toISOString(), sources: ["mcp"] })
          return { ok: true, installed: plan, outputs }
        },
      },

      schedule: {
        description: "Inspect scheduled task status or trigger a scheduled task immediately (syncMissing, brewUpdate, brewUpgrade, npmUpgrade).",
        args: {
          type: "object",
          properties: {
            run: {
              type: "string",
              enum: ["syncMissing", "brewUpdate", "brewUpgrade", "npmUpgrade"],
              description: "Optional task ID to trigger immediately",
            },
          },
        },
        async execute(args = {}) {
          if (args.run) {
            const result = await scheduler.runNow(args.run)
            return { result, schedule: scheduler.status() }
          }
          return scheduler.status()
        },
      },

      services: {
        description: "List or control Homebrew managed background services (brew services list/start/stop/restart/run).",
        args: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "start", "stop", "restart", "run"],
              description: "Action to perform (default: list)",
            },
            name: {
              type: "string",
              description: "Service name (required for start/stop/restart/run unless all is true)",
            },
            all: {
              type: "boolean",
              description: "Apply start/stop/restart to all services",
            },
          },
        },
        async execute(args = {}) {
          const action = args.action || "list"
          if (action === "list") {
            return getBrewServices()
          }
          if (!SERVICE_ACTIONS.has(action)) {
            throw new Error(`Invalid service action: ${action}`)
          }
          if (args.all) {
            if (action === "run") throw new Error("Action 'run' does not support all")
            const r = await runBrew(["services", action, "--all"], { timeout: 60_000 })
            return { ok: true, action, all: true, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
          }
          const [name] = assertValidNames([args.name], "package")
          const r = await runBrew(["services", action, name], { timeout: 60_000 })
          return { ok: true, action, name, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
        },
      },

      doctor: {
        description: "Run `brew doctor` to diagnose potential Homebrew configuration or dependency issues on this Mac.",
        args: {
          type: "object",
          properties: {},
        },
        async execute() {
          return runBrewDoctor()
        },
      },

      config: {
        description: "Inspect Homebrew environment and system configuration (`brew config`).",
        args: {
          type: "object",
          properties: {},
        },
        async execute() {
          return getBrewConfig()
        },
      },

      ai_task: {
        description:
          "Run an AI maintenance task using OpenCode (or selectable claude/codex CLI), e.g. 'smart-upgrade' (32-segment parallel download + SHA-256 + pipelined cask upgrade + quarantine fix + brew doctor + npm -g), 'fix-quarantine', 'doctor-fix', 'cleanup-audit', or a custom conversational prompt.",
        args: {
          type: "object",
          properties: {
            preset: {
              type: "string",
              enum: AI_TASK_PRESETS.map((p) => p.id),
              description: "Built-in AI maintenance task preset",
            },
            prompt: {
              type: "string",
              description: "Custom task prompt (optional if preset is specified)",
            },
            provider: {
              type: "string",
              enum: ["opencode", "claude", "codex"],
              description: "CLI agent runner (default: opencode)",
            },
            agent: {
              type: "string",
              description: "OpenCode agent ID (e.g. build, plan)",
            },
            model: {
              type: "string",
              description: "Optional model override (provider/model#variant)",
            },
            continueSession: {
              type: "boolean",
              description: "Continue the previous conversation session",
            },
          },
        },
        async execute(args = {}) {
          const curOpts = await currentOptions()
          const savedAi = curOpts.ai || {}
          const preset = args.preset ? getPresetById(args.preset) : null
          const prompt = typeof args.prompt === "string" && args.prompt.trim()
            ? args.prompt.trim()
            : (preset ? preset.prompt : "")
          const built = buildAiArgs({
            provider: args.provider || savedAi.provider || "opencode",
            prompt,
            agent: args.agent !== undefined ? args.agent : savedAi.agent,
            model: args.model !== undefined ? args.model : savedAi.model,
            autoApprove: savedAi.autoApprove !== false,
            archived: Boolean(savedAi.archived),
            continueSession: Boolean(args.continueSession),
            title: preset ? `Brew Sync: ${preset.id}` : "Brew Sync: AI Task",
          })
          const r = await runAiTask(built)
          invalidateCache()
          syncLastSeen().catch(() => {})
          return {
            ok: true,
            provider: r.provider,
            stdout: r.stdout.trim(),
            stderr: r.stderr.trim(),
          }
        },
      },
    },
  }
}
