// Brew Sync & Package Manager UI
// Communicates with Magpie's parent window via the postMessage bridge (theme, options, busy, copy)
// and with the local Homebrew service over relative ./api/* endpoints (works in both Desktop & magpie web).

(() => {
  const $ = (id) => document.getElementById(id)

  // --- Lightweight Magpie parent-window bridge (with standalone fallback for `npm run dev`) ---
  const inIframe = window.parent && window.parent !== window
  let msgSeq = 1
  const pending = new Map()
  const themeListeners = []
  let bridgeConnected = false

  function applyTheme(t) {
    if (!t || typeof t !== "object") return
    const root = document.documentElement
    if (t.dark !== undefined) root.dataset.theme = t.dark ? "dark" : "light"
    root.classList.toggle("wall", Boolean(t.wall))
    if (t.tokens && typeof t.tokens === "object") {
      for (const [k, v] of Object.entries(t.tokens)) {
        if (v) root.style.setProperty(`--magpie-${k}`, v)
      }
    }
    if (t.lang) state.lang = t.lang
    for (const fn of themeListeners) fn(t)
  }

  if (inIframe) {
    window.addEventListener("message", (ev) => {
      const m = ev.data
      if (!m || typeof m !== "object" || m.magpie !== 1) return
      if (m.event === "theme") {
        applyTheme(m.data)
        return
      }
      if (m.id && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id)
        pending.delete(m.id)
        if (m.error) {
          const err = new Error(m.error)
          if (m.code) err.code = m.code
          reject(err)
        } else {
          resolve(m.result)
        }
      }
    })
  }

  function callParent(method, params) {
    if (!inIframe) return Promise.reject(new Error("standalone"))
    return new Promise((resolve, reject) => {
      const id = `brew-${msgSeq++}`
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Bridge timeout: ${method}`))
      }, 5000)
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      window.parent.postMessage({ magpie: 1, id, method, params }, "*")
    })
  }

  function setBusy(busy) {
    if (!inIframe || !bridgeConnected) return
    window.parent.postMessage({ magpie: 1, method: "busy", params: { busy: Boolean(busy) } }, "*")
  }

  const STORAGE_KEY = "magpie-plugin-brew.options"

  async function readOptions() {
    if (bridgeConnected) {
      try {
        return (await callParent("options.get")) || {}
      } catch {}
    }
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}")
    } catch {
      return {}
    }
  }

  async function writeOptions(opts) {
    if (bridgeConnected) {
      await callParent("options.set", { options: opts })
      // Magpie restarts the plugin host when options change on a service plugin;
      // give it a brief moment before subsequent API calls.
      return opts
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(opts))
    return opts
  }

  async function copyText(text) {
    const str = String(text || "")
    if (!str) return false
    if (bridgeConnected) {
      try {
        await callParent("text.copy", { text: str })
        return true
      } catch {}
    }
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(str)
        return true
      } catch {}
    }
    try {
      const ta = document.createElement("textarea")
      ta.value = str
      ta.style.position = "fixed"
      ta.style.opacity = "0"
      document.body.append(ta)
      ta.focus()
      ta.select()
      const ok = document.execCommand("copy")
      ta.remove()
      return ok
    } catch {
      return false
    }
  }

  // --- API helper with automatic retry across brief plugin-host restarts ---
  async function api(path, { method = "GET", body = null, retries = 5 } = {}) {
    let lastErr
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(path, {
          method,
          headers: body !== null ? { "Content-Type": "application/json" } : undefined,
          body: body !== null ? JSON.stringify(body) : undefined,
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          throw new Error(data.error || `HTTP ${res.status}`)
        }
        return data
      } catch (err) {
        lastErr = err
        const transient = err instanceof TypeError || /Failed to fetch|NetworkError|502|503/i.test(String(err.message))
        if (!transient || attempt === retries) break
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
      }
    }
    throw lastErr
  }

  // --- Bilingual i18n (zh / en) ---
  const I18N = {
    en: {
      title: "Brew Sync",
      refresh: "Refresh",
      refreshing: "Refreshing…",
      refreshedServices: "Services list refreshed.",
      brewUpdate: "brew update",
      upgradeAll: (n) => `Upgrade all (${n})`,
      tabSync: "Sync",
      tabPackages: "Packages",
      tabServices: "Services",
      tabSearch: "Search & Install",
      tabSchedule: "Schedule",
      tabDoctor: "Doctor",
      tabConfig: "Config",
      tabBrewfile: "Brewfile",
      manifestTitle: "Magpie Synced Brew Manifest",
      pullMissing: "Install Missing",
      pullSelected: (n) => `Install Selected (${n})`,
      pushMerge: "Merge Local → Manifest",
      pushReplace: "Overwrite Manifest",
      prefAutoInstall: "Auto-install missing packages",
      prefAutoUninstall: "Auto-uninstall packages removed on other Macs",
      prefAutoPush: "Auto-add newly installed packages",
      prefLeavesOnly: "Leaves only (top-level formulae)",
      taps: "Taps",
      formulae: "Formulae",
      casks: "Casks",
      npmGlobal: "npm (-g)",
      filterMissing: "Missing",
      filterSynced: "Synced",
      filterIgnored: "Ignored",
      all: "All",
      outdated: "Outdated",
      search: "Search",
      brewfileTitle: "Brewfile Import & Export",
      brewfileHint: "Export your Magpie-synced manifest as a standard Brewfile, or paste a Brewfile to import into your synced manifest.",
      fromManifest: "From Manifest",
      fromLocal: "From This Mac",
      copy: "Copy",
      importToManifest: "Import → Manifest",
      cancel: "Cancel",
      close: "Close",
      tileFormulae: "Formulae",
      tileCasks: "Casks",
      tileTaps: "Taps / npm",
      tileSync: "Sync Status",
      inSync: "In Sync",
      needsSync: (m, e) => `${m} missing · ${e} local-only`,
      leavesSub: (l, t) => `${l} leaves / ${t} total`,
      tapsNpmSub: (t, n) => `${t} taps · ${n} npm -g`,
      outdatedSub: (n) => n > 0 ? `${n} outdated` : "All up to date",
      manifestEmpty: "No synced manifest yet. Click \"Merge Local → Manifest\" or \"Overwrite Manifest\" to save this Mac's packages into Magpie Sync.",
      manifestInfo: (by, at, t, f, c, n) => `Last updated${by ? ` on ${by}` : ""}${at ? ` at ${at}` : ""} · ${t} taps, ${f} formulae, ${c} casks, ${n} npm`,
      scheduleTitle: "Scheduled Tasks",
      scheduleHint: "Run periodic Homebrew & npm maintenance automatically while Magpie is running. Schedule settings sync across Macs.",
      schedEnabled: "Enable scheduled tasks",
      taskSyncMissing: "Sync missing packages",
      taskBrewUpdate: "brew update",
      taskBrewUpgrade: "brew upgrade",
      taskNpmUpgrade: "npm update -g",
      schedFormulaeOnly: "Formulae only (skip GUI casks)",
      off: "Off",
      every1h: "Every 1 hour",
      every6h: "Every 6 hours",
      every24h: "Daily",
      every7d: "Weekly",
      runNow: "Run Now",
      schedLine: (last, next, status) => `${last ? `Last: ${last}` : "Never run"}${next ? ` · Next: ${next}` : ""}${status && status !== "idle" ? ` (${status})` : ""}`,
      servicesTitle: "Homebrew Services",
      servicesMeta: (running, total) => `${running} running / ${total} managed services`,
      noServices: "No Homebrew background services found.",
      svcStart: "Start",
      svcRun: "Run Once",
      svcRestart: "Restart",
      svcStop: "Stop",
      restartAll: "Restart All",
      stopAll: "Stop All",
      svcStarted: "Running",
      svcStopped: "Stopped",
      svcError: (code) => code !== null ? `Error (${code})` : "Error",
      doctorTitle: "Homebrew Diagnostics (brew doctor)",
      doctorIdle: "Click \"Run Diagnostics\" to check your Homebrew environment for potential issues.",
      runDoctor: "Run Diagnostics",
      runningDoctor: "Running brew doctor…",
      doctorHealthy: "Your system is ready to brew — no issues found.",
      doctorWarnings: (n) => `Found ${n} warning(s)`,
      doctorCheckedAt: (at) => `Checked at ${at}`,
      configTitle: "Homebrew Configuration",
      configSub: "Homebrew environment and system configuration",
      copyReport: "Copy Report",
      configEnvNote: "Homebrew user settings can be configured in ~/.homebrew/brew.env (shell profiles may not apply to GUI apps).",
      configGroupHomebrew: "Homebrew",
      configGroupSystem: "System",
      refreshedConfig: "Configuration refreshed.",
      missingTitle: (n) => `Missing on This Mac (${n})`,
      removedTitle: (n) => `Uninstalled Locally (${n})`,
      removedRemotelyTitle: (n) => `Removed on Another Mac (${n})`,
      extraTitle: (n) => `Only on This Mac (${n})`,
      syncedTitle: (n) => `Synced (${n})`,
      ignoredTitle: (n) => `Ignored (${n})`,
      install: "Install",
      uninstall: "Uninstall",
      upgrade: "Upgrade",
      addToManifest: "+ Manifest",
      removeFromManifest: "− Manifest",
      ignore: "Ignore",
      unignore: "Restore",
      syncedBadge: "Synced",
      missingBadge: "Missing",
      ignoredBadge: "Ignored",
      allSyncedMsg: (n) => `Everything is in sync (${n} synced). View all synced & ignored items in Packages.`,
      noPackages: "No matching packages.",
      noBrew: "Homebrew was not found on this machine. Install Homebrew from https://brew.sh to manage and sync packages.",
      savedToast: "Saved to Magpie Sync manifest.",
      autoAddedToast: (a, r) => r > 0 && a > 0
        ? `Auto-synced local changes: +${a} added, -${r} removed from manifest.`
        : r > 0
          ? `Auto-removed ${r} locally uninstalled package(s) from synced manifest.`
          : `Auto-added ${a} newly installed package(s) to synced manifest.`,
      copiedToast: "Copied to clipboard.",
      copyFailedToast: "Nothing to copy or clipboard blocked.",
      exportedBfToast: (n) => `Generated Brewfile (${n} lines).`,
      emptyBfToast: "No tap, brew, or cask entries found in Brewfile.",
      importedToast: (n) => `Imported ${n} item(s) into synced manifest.`,
      confirmOverwrite: "Overwrite the synced manifest with this Mac's current Homebrew packages? Packages only on other Macs will be removed from the manifest.",
      confirmUninstall: (name) => `Uninstall "${name}" from this Mac?`,
      alsoRemoveManifest: "Also remove from synced manifest (prevents auto-reinstall)",
      confirmTitle: "Confirm Action",
      searchPlaceholder: "Search Homebrew formulae & casks (e.g. ripgrep, raycast)…",
      filterPlaceholder: "Filter installed packages…",
      searching: "Searching Homebrew…",
      noSearchResults: "No matching formulae or casks found.",
      installedTag: "Installed",
    },
    zh: {
      title: "Brew 同步",
      refresh: "刷新",
      refreshing: "刷新中…",
      refreshedServices: "服务列表已刷新。",
      brewUpdate: "brew update",
      upgradeAll: (n) => `全部更新 (${n})`,
      tabSync: "同步",
      tabPackages: "包管理",
      tabServices: "服务",
      tabSearch: "搜索安装",
      tabSchedule: "定时任务",
      tabDoctor: "诊断",
      tabConfig: "配置",
      tabBrewfile: "Brewfile",
      manifestTitle: "Magpie 同步清单",
      pullMissing: "一键安装缺失包",
      pullSelected: (n) => `安装所选 (${n})`,
      pushMerge: "合并本机 → 清单",
      pushReplace: "用本机覆盖清单",
      prefAutoInstall: "自动安装缺失包",
      prefAutoUninstall: "自动卸载其他 Mac 已删除的包",
      prefAutoPush: "新安装自动加入清单",
      prefLeavesOnly: "仅同步顶层显式安装的 Formula（Leaves）",
      taps: "Taps",
      formulae: "Formulae",
      casks: "Casks",
      npmGlobal: "npm (-g)",
      filterMissing: "缺失包",
      filterSynced: "已同步",
      filterIgnored: "已忽略",
      all: "全部",
      outdated: "可更新",
      search: "搜索",
      brewfileTitle: "Brewfile 导入与导出",
      brewfileHint: "可将 Magpie 同步清单导出为标准 Brewfile，或粘贴 Brewfile 导入到同步清单中（将通过 Magpie 同步到其他 Mac）。",
      fromManifest: "导出同步清单",
      fromLocal: "导出本机列表",
      copy: "复制",
      importToManifest: "导入 → 同步清单",
      cancel: "取消",
      close: "关闭",
      tileFormulae: "Formulae",
      tileCasks: "Casks (应用)",
      tileTaps: "Taps / npm",
      tileSync: "同步状态",
      inSync: "已同步",
      needsSync: (m, e) => `缺失 ${m} · 仅本机 ${e}`,
      leavesSub: (l, t) => `顶层 ${l} / 共 ${t}`,
      tapsNpmSub: (t, n) => `${t} taps · ${n} 个 npm 全局包`,
      outdatedSub: (n) => n > 0 ? `${n} 个可更新` : "均为最新",
      manifestEmpty: "尚未创建同步清单。点击「合并本机 → 清单」或「用本机覆盖清单」，即可通过 Magpie 同步到你的其他 Mac。",
      manifestInfo: (by, at, t, f, c, n) => `上次更新${by ? `于 ${by}` : ""}${at ? ` (${at})` : ""} · ${t} taps, ${f} formulae, ${c} casks, ${n} npm`,
      scheduleTitle: "定时任务",
      scheduleHint: "Magpie 运行期间自动按周期执行 Homebrew 与 npm 全局包维护；定时配置同样会随 Magpie 同步到所有 Mac。",
      schedEnabled: "启用定时任务",
      taskSyncMissing: "自动同步安装缺失包",
      taskBrewUpdate: "brew update（刷新索引）",
      taskBrewUpgrade: "brew upgrade（自动升级）",
      taskNpmUpgrade: "npm update -g（全局包更新）",
      schedFormulaeOnly: "仅升级 Formula（跳过 GUI Cask）",
      off: "关闭",
      every1h: "每 1 小时",
      every6h: "每 6 小时",
      every24h: "每天",
      every7d: "每周",
      runNow: "立即执行",
      schedLine: (last, next, status) => `${last ? `上次: ${last}` : "尚未运行"}${next ? ` · 下次: ${next}` : ""}${status && status !== "idle" ? ` (${status})` : ""}`,
      servicesTitle: "Homebrew 后台服务",
      servicesMeta: (running, total) => `运行中 ${running} / 共 ${total} 个服务`,
      noServices: "未检测到 Homebrew 后台服务。",
      svcStart: "启动 (自启)",
      svcRun: "单次运行",
      svcRestart: "重启",
      svcStop: "停止",
      restartAll: "全部重启",
      stopAll: "全部停止",
      svcStarted: "运行中",
      svcStopped: "已停止",
      svcError: (code) => code !== null ? `异常 (${code})` : "异常",
      doctorTitle: "Homebrew 环境诊断（brew doctor）",
      doctorIdle: "点击「运行诊断」检查本机 Homebrew 配置、路径与依赖健康状态。",
      runDoctor: "运行诊断",
      runningDoctor: "正在运行 brew doctor…",
      doctorHealthy: "环境健康，一切就绪（Your system is ready to brew）。",
      doctorWarnings: (n) => `发现 ${n} 条警告`,
      doctorCheckedAt: (at) => `诊断时间：${at}`,
      configTitle: "配置",
      configSub: "Homebrew 环境与系统配置信息（brew config）",
      copyReport: "复制报告",
      configEnvNote: "Homebrew 用户设置建议写入 ~/.homebrew/brew.env（桌面应用环境可能不读取 Shell 配置文件）。",
      configGroupHomebrew: "Homebrew",
      configGroupSystem: "系统",
      refreshedConfig: "配置信息已刷新。",
      missingTitle: (n) => `本机缺失，待安装 (${n})`,
      removedTitle: (n) => `本机已卸载，待从清单移除 (${n})`,
      removedRemotelyTitle: (n) => `其他 Mac 已卸载，待清理 (${n})`,
      extraTitle: (n) => `仅本机存在，未入清单 (${n})`,
      syncedTitle: (n) => `已同步 (${n})`,
      ignoredTitle: (n) => `已忽略 (${n})`,
      install: "安装",
      uninstall: "卸载",
      upgrade: "更新",
      addToManifest: "加入清单",
      removeFromManifest: "移出清单",
      ignore: "忽略",
      unignore: "取消忽略",
      syncedBadge: "已同步",
      missingBadge: "缺失",
      ignoredBadge: "已忽略",
      allSyncedMsg: (n) => `全部已同步（共 ${n} 项）。可在「包管理」中查看已同步和已忽略的包。`,
      noPackages: "没有匹配的包。",
      noBrew: "当前电脑未检测到 Homebrew，请先安装 Homebrew (https://brew.sh)。",
      savedToast: "已保存到 Magpie 同步清单。",
      autoAddedToast: (a, r) => r > 0 && a > 0
        ? `已自动同步本机变更：新增 ${a} 项，移出 ${r} 项。`
        : r > 0
          ? `已自动将本机卸载的 ${r} 个包从同步清单移除。`
          : `已自动将 ${a} 个新安装包加入同步清单。`,
      copiedToast: "已复制到剪贴板。",
      copyFailedToast: "无可复制内容或剪贴板受限。",
      exportedBfToast: (n) => `已生成 Brewfile（共 ${n} 行）。`,
      emptyBfToast: "未在 Brewfile 中解析到 tap / brew / cask 条目。",
      importedToast: (n) => `已导入 ${n} 项到同步清单。`,
      confirmOverwrite: "确定用当前 Mac 的 Homebrew 列表覆盖同步清单吗？其他 Mac 独有的包将从清单中移除。",
      confirmUninstall: (name) => `确定从当前 Mac 卸载「${name}」吗？`,
      alsoRemoveManifest: "同时从同步清单中移除（避免被自动重新安装）",
      confirmTitle: "确认操作",
      searchPlaceholder: "搜索 Homebrew formula 或 cask（如 ripgrep、raycast）…",
      filterPlaceholder: "筛选已安装的包…",
      searching: "正在搜索 Homebrew…",
      noSearchResults: "未找到匹配的 formula 或 cask。",
      installedTag: "已安装",
    },
    "zh-TW": {
      title: "Brew 同步",
      refresh: "重新整理",
      refreshing: "重新整理中…",
      refreshedServices: "服務清單已重新整理。",
      brewUpdate: "brew update",
      upgradeAll: (n) => `全部更新 (${n})`,
      tabSync: "同步",
      tabPackages: "套件管理",
      tabServices: "服務",
      tabSearch: "搜尋安裝",
      tabSchedule: "排程任務",
      tabDoctor: "診斷",
      tabConfig: "設定",
      tabBrewfile: "Brewfile",
      manifestTitle: "Magpie 同步清單",
      pullMissing: "一鍵安裝缺少套件",
      pullSelected: (n) => `安裝所選 (${n})`,
      pushMerge: "合併本機 → 清單",
      pushReplace: "以本機覆蓋清單",
      prefAutoInstall: "自動安裝缺少套件",
      prefAutoUninstall: "自動解除安裝其他 Mac 已刪除的套件",
      prefAutoPush: "新安裝自動加入清單",
      prefLeavesOnly: "僅同步頂層明確安裝的 Formula（Leaves）",
      taps: "Taps",
      formulae: "Formulae",
      casks: "Casks",
      npmGlobal: "npm (-g)",
      filterMissing: "缺少套件",
      filterSynced: "已同步",
      filterIgnored: "已忽略",
      all: "全部",
      outdated: "可更新",
      search: "搜尋",
      brewfileTitle: "Brewfile 匯入與匯出",
      brewfileHint: "可將 Magpie 同步清單匯出為標準 Brewfile，或貼上 Brewfile 匯入至同步清單（將透過 Magpie 同步到其他 Mac）。",
      fromManifest: "匯出同步清單",
      fromLocal: "匯出本機清單",
      copy: "複製",
      importToManifest: "匯入 → 同步清單",
      cancel: "取消",
      close: "關閉",
      tileFormulae: "Formulae",
      tileCasks: "Casks (應用程式)",
      tileTaps: "Taps / npm",
      tileSync: "同步狀態",
      inSync: "已同步",
      needsSync: (m, e) => `缺少 ${m} · 僅本機 ${e}`,
      leavesSub: (l, t) => `頂層 ${l} / 共 ${t}`,
      tapsNpmSub: (t, n) => `${t} taps · ${n} 個 npm 全域套件`,
      outdatedSub: (n) => n > 0 ? `${n} 個可更新` : "皆為最新",
      manifestEmpty: "尚未建立同步清單。點擊「合併本機 → 清單」或「以本機覆蓋清單」，即可透過 Magpie 同步到你的其他 Mac。",
      manifestInfo: (by, at, t, f, c, n) => `上次更新${by ? `於 ${by}` : ""}${at ? ` (${at})` : ""} · ${t} taps, ${f} formulae, ${c} casks, ${n} npm`,
      scheduleTitle: "排程任務",
      scheduleHint: "Magpie 執行期間自動依週期維護 Homebrew 與 npm 全域套件；排程設定會隨 Magpie 同步到所有 Mac。",
      schedEnabled: "啟用排程任務",
      taskSyncMissing: "自動同步安裝缺少套件",
      taskBrewUpdate: "brew update（重新整理索引）",
      taskBrewUpgrade: "brew upgrade（自動升級）",
      taskNpmUpgrade: "npm update -g（全域套件更新）",
      schedFormulaeOnly: "僅升級 Formula（略過 GUI Cask）",
      off: "關閉",
      every1h: "每 1 小時",
      every6h: "每 6 小時",
      every24h: "每天",
      every7d: "每週",
      runNow: "立即執行",
      schedLine: (last, next, status) => `${last ? `上次: ${last}` : "尚未執行"}${next ? ` · 下次: ${next}` : ""}${status && status !== "idle" ? ` (${status})` : ""}`,
      servicesTitle: "Homebrew 背景服務",
      servicesMeta: (running, total) => `執行中 ${running} / 共 ${total} 個服務`,
      noServices: "未偵測到 Homebrew 背景服務。",
      svcStart: "啟動 (開機自啟)",
      svcRun: "單次執行",
      svcRestart: "重啟",
      svcStop: "停止",
      restartAll: "全部重啟",
      stopAll: "全部停止",
      svcStarted: "執行中",
      svcStopped: "已停止",
      svcError: (code) => code !== null ? `錯誤 (${code})` : "錯誤",
      doctorTitle: "Homebrew 環境診斷（brew doctor）",
      doctorIdle: "點擊「執行診斷」檢查本機 Homebrew 設定、路徑與相依健康狀態。",
      runDoctor: "執行診斷",
      runningDoctor: "正在執行 brew doctor…",
      doctorHealthy: "環境健康，一切就緒（Your system is ready to brew）。",
      doctorWarnings: (n) => `發現 ${n} 則警告`,
      doctorCheckedAt: (at) => `診斷時間：${at}`,
      configTitle: "設定",
      configSub: "Homebrew 環境與系統設定資訊（brew config）",
      copyReport: "複製報告",
      configEnvNote: "Homebrew 使用者設定建議寫入 ~/.homebrew/brew.env（桌面應用程式可能不會讀取 Shell 設定檔）。",
      configGroupHomebrew: "Homebrew",
      configGroupSystem: "系統",
      refreshedConfig: "設定資訊已重新整理。",
      missingTitle: (n) => `本機缺少，待安裝 (${n})`,
      removedTitle: (n) => `本機已解除安裝，待從清單移除 (${n})`,
      removedRemotelyTitle: (n) => `其他 Mac 已解除安裝，待清理 (${n})`,
      extraTitle: (n) => `僅本機存在，未入清單 (${n})`,
      syncedTitle: (n) => `已同步 (${n})`,
      ignoredTitle: (n) => `已忽略 (${n})`,
      install: "安裝",
      uninstall: "解除安裝",
      upgrade: "更新",
      addToManifest: "加入清單",
      removeFromManifest: "移出清單",
      ignore: "忽略",
      unignore: "取消忽略",
      syncedBadge: "已同步",
      missingBadge: "缺少",
      ignoredBadge: "已忽略",
      allSyncedMsg: (n) => `已全部同步（共 ${n} 項）。可在「套件管理」中檢視已同步與已忽略的套件。`,
      noPackages: "沒有符合的套件。",
      noBrew: "目前電腦未偵測到 Homebrew，請先安裝 Homebrew (https://brew.sh)。",
      savedToast: "已儲存至 Magpie 同步清單。",
      autoAddedToast: (a, r) => r > 0 && a > 0
        ? `已自動同步本機變更：新增 ${a} 項，移出 ${r} 項。`
        : r > 0
          ? `已自動將本機解除安裝的 ${r} 個套件從同步清單移除。`
          : `已自動將 ${a} 個新安裝套件加入同步清單。`,
      copiedToast: "已複製到剪貼簿。",
      copyFailedToast: "無可複製內容或剪貼簿受限。",
      exportedBfToast: (n) => `已產生 Brewfile（共 ${n} 行）。`,
      emptyBfToast: "未在 Brewfile 中解析到 tap / brew / cask 項目。",
      importedToast: (n) => `已匯入 ${n} 個項目至同步清單。`,
      confirmOverwrite: "確定以目前 Mac 的 Homebrew 清單覆蓋同步清單嗎？其他 Mac 獨有的套件將從清單中移除。",
      confirmUninstall: (name) => `確定從目前 Mac 解除安裝「${name}」嗎？`,
      alsoRemoveManifest: "同時從同步清單中移除（避免被自動重新安裝）",
      confirmTitle: "確認操作",
      searchPlaceholder: "搜尋 Homebrew formula 或 cask（如 ripgrep、raycast）…",
      filterPlaceholder: "篩選已安裝的套件…",
      searching: "正在搜尋 Homebrew…",
      noSearchResults: "找不到符合的 formula 或 cask。",
      installedTag: "已安裝",
    },
    ja: {
      title: "Brew 同期",
      refresh: "更新",
      refreshing: "更新中…",
      refreshedServices: "サービス一覧を更新しました。",
      brewUpdate: "brew update",
      upgradeAll: (n) => `すべて更新 (${n})`,
      tabSync: "同期",
      tabPackages: "パッケージ管理",
      tabServices: "サービス",
      tabSearch: "検索して導入",
      tabSchedule: "スケジュール",
      tabDoctor: "診断",
      tabConfig: "設定",
      tabBrewfile: "Brewfile",
      manifestTitle: "Magpie 同期マニフェスト",
      pullMissing: "未インストールを一括導入",
      pullSelected: (n) => `選択項目を導入 (${n})`,
      pushMerge: "ローカル → マニフェストへマージ",
      pushReplace: "ローカルで上書き",
      prefAutoInstall: "未インストールを自動導入",
      prefAutoUninstall: "他の Mac で削除されたパッケージを自動削除",
      prefAutoPush: "新規導入を自動でマニフェストへ追加",
      prefLeavesOnly: "トップレベルの Formula のみ同期（Leaves）",
      taps: "Taps",
      formulae: "Formulae",
      casks: "Casks",
      npmGlobal: "npm (-g)",
      filterMissing: "未導入",
      filterSynced: "同期済み",
      filterIgnored: "無視済み",
      all: "すべて",
      outdated: "更新あり",
      search: "検索",
      brewfileTitle: "Brewfile のインポート / エクスポート",
      brewfileHint: "Magpie の同期マニフェストを標準 Brewfile として出力するか、Brewfile を貼り付けて同期マニフェストへ取り込めます。",
      fromManifest: "マニフェストから出力",
      fromLocal: "この Mac から出力",
      copy: "コピー",
      importToManifest: "マニフェストへ取込",
      cancel: "キャンセル",
      close: "閉じる",
      tileFormulae: "Formulae",
      tileCasks: "Casks (アプリ)",
      tileTaps: "Taps / npm",
      tileSync: "同期状態",
      inSync: "同期済み",
      needsSync: (m, e) => `未導入 ${m} · ローカルのみ ${e}`,
      leavesSub: (l, t) => `Leaves ${l} / 合計 ${t}`,
      tapsNpmSub: (t, n) => `${t} taps · ${n} npm -g`,
      outdatedSub: (n) => n > 0 ? `${n} 件の更新あり` : "すべて最新",
      manifestEmpty: "同期マニフェストはまだありません。「ローカル → マニフェストへマージ」または「ローカルで上書き」をクリックして Magpie 同期へ保存してください。",
      manifestInfo: (by, at, t, f, c, n) => `最終更新${by ? ` (${by})` : ""}${at ? ` ${at}` : ""} · ${t} taps, ${f} formulae, ${c} casks, ${n} npm`,
      scheduleTitle: "定期タスク",
      scheduleHint: "Magpie 実行中に Homebrew と npm グローバルパッケージを自動メンテナンスします。設定は Mac 間で同期されます。",
      schedEnabled: "定期タスクを有効にする",
      taskSyncMissing: "未インストールを自動同期",
      taskBrewUpdate: "brew update（インデックス更新）",
      taskBrewUpgrade: "brew upgrade（自動アップグレード）",
      taskNpmUpgrade: "npm update -g（グローバル更新）",
      schedFormulaeOnly: "Formula のみ（GUI Cask を除外）",
      off: "オフ",
      every1h: "1 時間ごと",
      every6h: "6 時間ごと",
      every24h: "毎日",
      every7d: "毎週",
      runNow: "今すぐ実行",
      schedLine: (last, next, status) => `${last ? `前回: ${last}` : "未実行"}${next ? ` · 次回: ${next}` : ""}${status && status !== "idle" ? ` (${status})` : ""}`,
      servicesTitle: "Homebrew バックグラウンドサービス",
      servicesMeta: (running, total) => `実行中 ${running} / 全 ${total} サービス`,
      noServices: "Homebrew のバックグラウンドサービスは見つかりませんでした。",
      svcStart: "開始 (自動起動)",
      svcRun: "1回実行",
      svcRestart: "再起動",
      svcStop: "停止",
      restartAll: "すべて再起動",
      stopAll: "すべて停止",
      svcStarted: "実行中",
      svcStopped: "停止",
      svcError: (code) => code !== null ? `エラー (${code})` : "エラー",
      doctorTitle: "Homebrew 診断（brew doctor）",
      doctorIdle: "「診断を実行」をクリックして Homebrew 環境の問題をチェックします。",
      runDoctor: "診断を実行",
      runningDoctor: "brew doctor を実行中…",
      doctorHealthy: "問題は見つかりませんでした（Your system is ready to brew）。",
      doctorWarnings: (n) => `${n} 件の警告が見つかりました`,
      doctorCheckedAt: (at) => `診断時刻: ${at}`,
      configTitle: "設定",
      configSub: "Homebrew 環境とシステム構成情報（brew config）",
      copyReport: "レポートをコピー",
      configEnvNote: "Homebrew のユーザー設定は ~/.homebrew/brew.env に記述できます（GUI アプリではシェル設定が読み込まれない場合があります）。",
      configGroupHomebrew: "Homebrew",
      configGroupSystem: "システム",
      refreshedConfig: "設定情報を更新しました。",
      missingTitle: (n) => `この Mac に未インストール (${n})`,
      removedTitle: (n) => `ローカルで削除済み (${n})`,
      removedRemotelyTitle: (n) => `他の Mac で削除済み (${n})`,
      extraTitle: (n) => `この Mac のみに存在 (${n})`,
      syncedTitle: (n) => `同期済み (${n})`,
      ignoredTitle: (n) => `無視リスト (${n})`,
      install: "導入",
      uninstall: "削除",
      upgrade: "更新",
      addToManifest: "+ マニフェスト",
      removeFromManifest: "− マニフェスト",
      ignore: "無視",
      unignore: "無視解除",
      syncedBadge: "同期済み",
      missingBadge: "未導入",
      ignoredBadge: "無視済み",
      allSyncedMsg: (n) => `すべて同期済みです（${n} 件）。同期済み・無視済みの一覧は「パッケージ管理」で確認できます。`,
      noPackages: "一致するパッケージがありません。",
      noBrew: "この Mac に Homebrew が見つかりません。https://brew.sh からインストールしてください。",
      savedToast: "Magpie 同期マニフェストに保存しました。",
      autoAddedToast: (a, r) => r > 0 && a > 0
        ? `ローカル変更を自動同期しました（+${a} 追加 / -${r} 削除）。`
        : r > 0
          ? `ローカルで削除された ${r} 件を同期マニフェストから自動削除しました。`
          : `新規導入された ${a} 件を自動で同期マニフェストに追加しました。`,
      copiedToast: "クリップボードにコピーしました。",
      copyFailedToast: "コピー対象が空か、クリップボードへのアクセスが制限されています。",
      exportedBfToast: (n) => `Brewfile を生成しました（${n} 行）。`,
      emptyBfToast: "Brewfile に tap / brew / cask の項目が見つかりませんでした。",
      importedToast: (n) => `${n} 件を同期マニフェストに取り込みました。`,
      confirmOverwrite: "この Mac の Homebrew 一覧で同期マニフェストを上書きしますか？他の Mac にのみあるパッケージはマニフェストから削除されます。",
      confirmUninstall: (name) => `この Mac から「${name}」をアンインストールしますか？`,
      alsoRemoveManifest: "同期マニフェストからも削除（自動再導入を防ぐ）",
      confirmTitle: "操作の確認",
      searchPlaceholder: "Homebrew の formula / cask を検索（例: ripgrep, raycast）…",
      filterPlaceholder: "インストール済みパッケージを絞り込み…",
      searching: "Homebrew を検索中…",
      noSearchResults: "一致する formula または cask が見つかりませんでした。",
      installedTag: "導入済み",
    },
  }

  function resolveLang(raw) {
    const l = String(raw || "").toLowerCase()
    if (l.startsWith("zh-tw") || l.startsWith("zh-hk") || l.startsWith("zh-mo") || l.includes("hant")) return "zh-TW"
    if (l.startsWith("zh")) return "zh"
    if (l.startsWith("ja")) return "ja"
    return "en"
  }

  function L() {
    return I18N[resolveLang(state.lang)] || I18N.en
  }

  const state = {
    lang: navigator.language || "en",
    tab: "sync",
    kindFilter: "all",
    filterText: "",
    options: null,
    inventory: null,
    diff: null,
    services: null,
    servicesUpdatedAt: "",
    doctor: null,
    config: null,
    configUpdatedAt: "",
    scheduleStatus: null,
    selectedMissing: new Set(), // "tap:name" | "formula:name" | "cask:name"
    activeJobId: null,
    eventSource: null,
    toastTimer: null,
    lastAutoPushKey: "",
    autoPushing: false,
    uiVersion: "",
    onJobDone: null,
  }

  function showError(msg) {
    const el = $("errBanner")
    if (!msg) { el.hidden = true; return }
    el.textContent = msg
    el.hidden = false
  }

  function showToast(msg) {
    const el = $("toastBanner")
    clearTimeout(state.toastTimer)
    el.textContent = msg
    el.hidden = false
    state.toastTimer = setTimeout(() => { el.hidden = true }, 3200)
  }

  function applyStaticWords() {
    const t = L()
    document.querySelectorAll("[data-t]").forEach((el) => {
      const val = t[el.dataset.t]
      if (typeof val === "string") el.textContent = val
    })
    $("searchInput").placeholder = t.searchPlaceholder
    $("installedSearch").placeholder = t.filterPlaceholder
  }

  function formatTime(iso) {
    if (!iso) return ""
    try {
      return new Date(iso).toLocaleString(state.lang || undefined, {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
      })
    } catch {
      return iso
    }
  }

  function renderHeaderAndTiles() {
    const t = L()
    const inv = state.inventory
    if (!inv) return

    const env = inv.env || {}
    $("hostBadge").textContent = env.hostname || "macOS"
    const npmVer = inv.npm?.installed ? ` · npm ${inv.npm.version || ""}` : ""
    $("subtitle").textContent = env.installed
      ? `Homebrew ${env.version || ""}${npmVer} · ${env.prefix || ""} · ${env.platform}/${env.arch}`
      : `${env.platform || ""}/${env.arch || ""}${npmVer}`

    const warn = $("envWarning")
    if (!env.installed) {
      warn.textContent = t.noBrew
      warn.hidden = false
    } else {
      warn.hidden = true
    }

    const outdated = inv.summary?.outdated || 0
    const upBtn = $("btnUpgradeAll")
    upBtn.hidden = outdated === 0
    if (outdated > 0) upBtn.textContent = t.upgradeAll(outdated)

    const diffSum = state.diff?.summary || { missingCount: 0, extraCount: 0, syncedCount: 0, inSync: true }
    const tiles = [
      { k: t.tileFormulae, v: String(inv.summary?.leaves ?? 0), s: t.leavesSub(inv.summary?.leaves ?? 0, inv.summary?.formulae ?? 0) },
      { k: t.tileCasks, v: String(inv.summary?.casks ?? 0), s: t.outdatedSub(inv.casks?.filter((c) => c.outdated).length || 0) },
      { k: t.tileTaps, v: String((inv.summary?.taps ?? 0) + (inv.summary?.npm ?? 0)), s: t.tapsNpmSub(inv.summary?.taps ?? 0, inv.summary?.npm ?? 0) },
      {
        k: t.tileSync,
        v: diffSum.inSync ? t.inSync : `${diffSum.missingCount + diffSum.extraCount}`,
        s: diffSum.inSync ? `${diffSum.syncedCount} ${t.syncedBadge}` : t.needsSync(diffSum.missingCount, diffSum.extraCount),
        cls: diffSum.inSync ? "ok" : "warn",
      },
    ]

    $("tiles").replaceChildren(...tiles.map((item) => {
      const div = document.createElement("div")
      div.className = "tile" + (item.cls ? ` ${item.cls}` : "")
      div.innerHTML = `<div class="k"></div><div class="v"></div><div class="s"></div>`
      div.querySelector(".k").textContent = item.k
      div.querySelector(".v").textContent = item.v
      div.querySelector(".s").textContent = item.s
      return div
    }))
  }

  function renderSyncTab() {
    const t = L()
    const opts = state.options
    const diff = state.diff
    if (!opts || !diff) return

    const m = opts.manifest
    const npmLen = m.npm?.length || 0
    const hasManifest = m.taps.length + m.formulae.length + m.casks.length + npmLen > 0
    $("manifestMeta").textContent = hasManifest
      ? t.manifestInfo(m.updatedBy, formatTime(m.updatedAt), m.taps.length, m.formulae.length, m.casks.length, npmLen)
      : t.manifestEmpty

    $("prefAutoInstall").checked = opts.settings.autoInstallMissing
    $("prefAutoUninstall").checked = opts.settings.autoUninstallRemoved !== false
    $("prefAutoPush").checked = opts.settings.autoPushNew
    $("prefLeavesOnly").checked = opts.settings.leavesOnly
    $("prefTaps").checked = opts.settings.includeTaps
    $("prefFormulae").checked = opts.settings.includeFormulae
    $("prefCasks").checked = opts.settings.includeCasks
    $("prefNpm").checked = opts.settings.includeNpm !== false

    const missingItems = [
      ...diff.taps.missing.map((name) => ({ kind: "tap", name })),
      ...diff.formulae.missing.map((name) => ({ kind: "formula", name })),
      ...diff.casks.missing.map((name) => ({ kind: "cask", name })),
      ...(diff.npm?.missing || []).map((name) => ({ kind: "npm", name })),
    ]
    const removedItems = [
      ...(diff.taps.removedLocally || []).map((name) => ({ kind: "tap", name })),
      ...(diff.formulae.removedLocally || []).map((name) => ({ kind: "formula", name })),
      ...(diff.casks.removedLocally || []).map((name) => ({ kind: "cask", name })),
      ...(diff.npm?.removedLocally || []).map((name) => ({ kind: "npm", name })),
    ]
    const removedRemotelyItems = [
      ...(diff.taps.removedRemotely || []).map((name) => ({ kind: "tap", name })),
      ...(diff.formulae.removedRemotely || []).map((name) => ({ kind: "formula", name })),
      ...(diff.casks.removedRemotely || []).map((name) => ({ kind: "cask", name })),
      ...(diff.npm?.removedRemotely || []).map((name) => ({ kind: "npm", name })),
    ]
    const extraItems = [
      ...diff.taps.extra.map((name) => ({ kind: "tap", name })),
      ...diff.formulae.extra.map((name) => ({ kind: "formula", name })),
      ...diff.casks.extra.map((name) => ({ kind: "cask", name })),
      ...(diff.npm?.extra || []).map((name) => ({ kind: "npm", name })),
    ]
    const syncedItems = [
      ...diff.taps.synced.map((name) => ({ kind: "tap", name })),
      ...diff.formulae.synced.map((name) => ({ kind: "formula", name })),
      ...diff.casks.synced.map((name) => ({ kind: "cask", name })),
      ...(diff.npm?.synced || []).map((name) => ({ kind: "npm", name })),
    ]
    const ignoredItems = [
      ...opts.ignore.taps.map((name) => ({ kind: "tap", name })),
      ...opts.ignore.formulae.map((name) => ({ kind: "formula", name })),
      ...opts.ignore.casks.map((name) => ({ kind: "cask", name })),
      ...(opts.ignore.npm || []).map((name) => ({ kind: "npm", name })),
    ]

    // Keep selectedMissing in sync with current missing items
    const validKeys = new Set(missingItems.map((x) => `${x.kind}:${x.name}`))
    for (const k of [...state.selectedMissing]) {
      if (!validKeys.has(k)) state.selectedMissing.delete(k)
    }

    const pullBtn = $("btnPullMissing")
    pullBtn.disabled = missingItems.length === 0 || (!state.inventory?.env?.installed && !state.inventory?.npm?.installed)
    pullBtn.textContent = state.selectedMissing.size > 0
      ? t.pullSelected(state.selectedMissing.size)
      : t.pullMissing

    const container = $("diffContainer")
    container.replaceChildren()

    const makeSection = (title, items, renderActions, selectable = false) => {
      if (items.length === 0) return
      const card = document.createElement("div")
      card.className = "card diff-section"
      const head = document.createElement("div")
      head.className = "diff-section-head"
      const h3 = document.createElement("h3")
      h3.textContent = title
      head.append(h3)
      card.append(head)

      const ul = document.createElement("ul")
      ul.className = "diff-list"
      for (const item of items) {
        const li = document.createElement("li")
        li.className = "diff-row"
        const left = document.createElement("div")
        left.className = "diff-left"
        if (selectable) {
          const cb = document.createElement("input")
          cb.type = "checkbox"
          const key = `${item.kind}:${item.name}`
          cb.checked = state.selectedMissing.has(key)
          cb.addEventListener("change", () => {
            if (cb.checked) state.selectedMissing.add(key)
            else state.selectedMissing.delete(key)
            renderSyncTab()
          })
          left.append(cb)
        }
        const tag = document.createElement("span")
        tag.className = `kind-tag ${item.kind}`
        tag.textContent = item.kind
        const nameEl = document.createElement("span")
        nameEl.className = "pkg-name"
        nameEl.textContent = item.name
        left.append(tag, nameEl)

        const right = document.createElement("div")
        right.className = "btn-row"
        renderActions(right, item)
        li.append(left, right)
        ul.append(li)
      }
      card.append(ul)
      container.append(card)
    }

    makeSection(t.missingTitle(missingItems.length), missingItems, (right, item) => {
      const b1 = document.createElement("button")
      b1.type = "button"
      b1.className = "btn small primary"
      b1.textContent = t.install
      b1.onclick = () => runJob("/api/install", { packages: [item.name], kind: item.kind })

      const b2 = document.createElement("button")
      b2.type = "button"
      b2.className = "btn small"
      b2.textContent = t.ignore
      b2.onclick = () => toggleIgnore(item.kind, item.name, true)

      const b3 = document.createElement("button")
      b3.type = "button"
      b3.className = "btn small"
      b3.textContent = t.removeFromManifest
      b3.onclick = () => mutateManifest(item.kind, item.name, false)

      right.append(b1, b2, b3)
    }, true)

    makeSection(t.extraTitle(extraItems.length), extraItems, (right, item) => {
      const b1 = document.createElement("button")
      b1.type = "button"
      b1.className = "btn small"
      b1.textContent = t.addToManifest
      b1.onclick = () => mutateManifest(item.kind, item.name, true)

      const b2 = document.createElement("button")
      b2.type = "button"
      b2.className = "btn small"
      b2.textContent = t.ignore
      b2.onclick = () => toggleIgnore(item.kind, item.name, true)

      const b3 = document.createElement("button")
      b3.type = "button"
      b3.className = "btn small danger"
      b3.textContent = t.uninstall
      b3.onclick = () => confirmAndUninstall(item.kind, item.name)

      right.append(b1, b2, b3)
    })

    makeSection(t.removedTitle(removedItems.length), removedItems, (right, item) => {
      const b1 = document.createElement("button")
      b1.type = "button"
      b1.className = "btn small primary"
      b1.textContent = t.removeFromManifest
      b1.onclick = () => mutateManifest(item.kind, item.name, false)

      const b2 = document.createElement("button")
      b2.type = "button"
      b2.className = "btn small"
      b2.textContent = t.install
      b2.onclick = () => runJob("/api/install", { packages: [item.name], kind: item.kind })

      right.append(b1, b2)
    })

    makeSection(t.removedRemotelyTitle(removedRemotelyItems.length), removedRemotelyItems, (right, item) => {
      const b1 = document.createElement("button")
      b1.type = "button"
      b1.className = "btn small danger"
      b1.textContent = t.uninstall
      b1.onclick = () => confirmAndUninstall(item.kind, item.name)

      const b2 = document.createElement("button")
      b2.type = "button"
      b2.className = "btn small"
      b2.textContent = t.addToManifest
      b2.onclick = () => mutateManifest(item.kind, item.name, true)

      const b3 = document.createElement("button")
      b3.type = "button"
      b3.className = "btn small"
      b3.textContent = t.ignore
      b3.onclick = () => toggleIgnore(item.kind, item.name, true)

      right.append(b1, b2, b3)
    })

    if (missingItems.length === 0 && extraItems.length === 0 && removedItems.length === 0 && removedRemotelyItems.length === 0) {
      const card = document.createElement("div")
      card.className = "card"
      const p = document.createElement("p")
      p.className = "empty"
      p.textContent = t.allSyncedMsg(syncedItems.length)
      card.append(p)
      container.append(card)
    }
  }

  function renderInstalledTab() {
    const t = L()
    const inv = state.inventory
    const opts = state.options
    const diff = state.diff
    if (!inv || !opts) return

    const manifestSets = {
      tap: new Set(opts.manifest.taps),
      formula: new Set(opts.manifest.formulae),
      cask: new Set(opts.manifest.casks),
      npm: new Set(opts.manifest.npm || []),
    }
    const ignoreSets = {
      tap: new Set(opts.ignore.taps),
      formula: new Set(opts.ignore.formulae),
      cask: new Set(opts.ignore.casks),
      npm: new Set(opts.ignore.npm || []),
    }
    const syncedSets = {
      tap: new Set(diff?.taps?.synced || []),
      formula: new Set(diff?.formulae?.synced || []),
      cask: new Set(diff?.casks?.synced || []),
      npm: new Set(diff?.npm?.synced || []),
    }

    const q = state.filterText.trim().toLowerCase()
    const k = state.kindFilter

    let rows = []
    if (k === "missing") {
      for (const [kind, list] of [
        ["tap", diff?.taps?.missing || []],
        ["formula", diff?.formulae?.missing || []],
        ["cask", diff?.casks?.missing || []],
        ["npm", diff?.npm?.missing || []],
      ]) {
        for (const name of list) {
          rows.push({
            kind,
            name,
            version: "",
            latest: "",
            outdated: false,
            desc: "",
            installedLocally: false,
            missing: true,
          })
        }
      }
    } else if (k === "ignored") {
      const localMap = new Map()
      for (const f of inv.formulae || []) localMap.set(`formula:${f.name}`, { version: f.version, latest: f.latestVersion, outdated: f.outdated, desc: f.desc })
      for (const c of inv.casks || []) localMap.set(`cask:${c.name}`, { displayName: c.displayName, version: c.version, latest: c.latestVersion, outdated: c.outdated, desc: c.desc })
      for (const p of inv.npm?.packages || []) localMap.set(`npm:${p.name}`, { version: p.version, latest: p.latestVersion || "", outdated: Boolean(p.outdated), desc: p.desc || "" })
      for (const tap of inv.taps || []) localMap.set(`tap:${tap}`, { version: "", latest: "", outdated: false, desc: "" })

      for (const [kind, list] of [
        ["tap", opts.ignore.taps || []],
        ["formula", opts.ignore.formulae || []],
        ["cask", opts.ignore.casks || []],
        ["npm", opts.ignore.npm || []],
      ]) {
        for (const name of list) {
          const meta = localMap.get(`${kind}:${name}`)
          rows.push({
            kind,
            name,
            displayName: meta?.displayName || "",
            version: meta?.version || "",
            latest: meta?.latest || "",
            outdated: Boolean(meta?.outdated),
            desc: meta?.desc || "",
            installedLocally: Boolean(meta),
            ignored: true,
          })
        }
      }
    } else {
      if (k === "all" || k === "formula" || k === "outdated" || k === "synced") {
        const list = (opts.settings.leavesOnly && k !== "synced")
          ? inv.formulae.filter((f) => f.isLeaf || f.installedOnRequest)
          : inv.formulae
        for (const f of list) {
          if (k === "outdated" && !f.outdated) continue
          if (k === "synced" && !syncedSets.formula.has(f.name) && !syncedSets.formula.has(f.shortName)) continue
          rows.push({ kind: "formula", name: f.name, version: f.version, latest: f.latestVersion, outdated: f.outdated, desc: f.desc, tap: f.tap, installedLocally: true })
        }
      }
      if (k === "all" || k === "cask" || k === "outdated" || k === "synced") {
        for (const c of inv.casks) {
          if (k === "outdated" && !c.outdated) continue
          if (k === "synced" && !syncedSets.cask.has(c.name) && !syncedSets.cask.has(c.shortName)) continue
          rows.push({ kind: "cask", name: c.name, displayName: c.displayName, version: c.version, latest: c.latestVersion, outdated: c.outdated, desc: c.desc, tap: c.tap, installedLocally: true })
        }
      }
      if (k === "all" || k === "tap" || k === "synced") {
        for (const tap of inv.taps) {
          if (k === "synced" && !syncedSets.tap.has(tap)) continue
          rows.push({ kind: "tap", name: tap, version: "", latest: "", outdated: false, desc: "", installedLocally: true })
        }
      }
      if (k === "all" || k === "npm" || k === "outdated" || k === "synced") {
        for (const pkg of inv.npm?.packages || []) {
          if (k === "outdated" && !pkg.outdated) continue
          if (k === "synced" && !syncedSets.npm.has(pkg.name)) continue
          rows.push({ kind: "npm", name: pkg.name, version: pkg.version, latest: pkg.latestVersion || "", outdated: Boolean(pkg.outdated), desc: pkg.desc || "", installedLocally: true })
        }
      }
    }

    if (q) {
      rows = rows.filter((r) =>
        r.name.toLowerCase().includes(q)
        || (r.displayName && r.displayName.toLowerCase().includes(q))
        || (r.desc && r.desc.toLowerCase().includes(q))
      )
    }

    $("kindFilter").querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.kind === k))
    })

    const listEl = $("installedList")
    const emptyEl = $("installedEmpty")
    emptyEl.hidden = rows.length > 0
    emptyEl.textContent = t.noPackages

    listEl.replaceChildren(...rows.map((r) => {
      const li = document.createElement("li")
      li.className = "pkg-row"

      const info = document.createElement("div")
      info.className = "pkg-info"

      const top = document.createElement("div")
      top.className = "pkg-top"
      const tag = document.createElement("span")
      tag.className = `kind-tag ${r.kind}`
      tag.textContent = r.kind
      const nameEl = document.createElement("span")
      nameEl.className = "pkg-name"
      nameEl.textContent = r.name
      top.append(tag, nameEl)

      if (r.version) {
        const ver = document.createElement("span")
        ver.className = "pkg-ver" + (r.outdated ? " outdated" : "")
        ver.textContent = r.outdated && r.latest ? `${r.version} → ${r.latest}` : r.version
        top.append(ver)
      }
      const isIgnored = r.ignored || ignoreSets[r.kind]?.has(r.name)
      const inManifest = manifestSets[r.kind]?.has(r.name)
      if (r.missing) {
        const badge = document.createElement("span")
        badge.className = "pill err"
        badge.textContent = t.missingBadge
        top.append(badge)
      } else if (isIgnored) {
        const badge = document.createElement("span")
        badge.className = "pill warn"
        badge.textContent = t.ignoredBadge
        top.append(badge)
      } else if (inManifest) {
        const badge = document.createElement("span")
        badge.className = "pill ok"
        badge.textContent = t.syncedBadge
        top.append(badge)
      }
      info.append(top)

      if (r.desc) {
        const desc = document.createElement("div")
        desc.className = "pkg-desc"
        desc.textContent = r.desc
        desc.title = r.desc
        info.append(desc)
      }

      const acts = document.createElement("div")
      acts.className = "btn-row"
      if (r.missing) {
        const instBtn = document.createElement("button")
        instBtn.type = "button"
        instBtn.className = "btn small primary"
        instBtn.textContent = t.install
        instBtn.onclick = () => runJob("/api/install", { packages: [r.name], kind: r.kind })

        const igBtn = document.createElement("button")
        igBtn.type = "button"
        igBtn.className = "btn small"
        igBtn.textContent = t.ignore
        igBtn.onclick = () => toggleIgnore(r.kind, r.name, true)

        const rmBtn = document.createElement("button")
        rmBtn.type = "button"
        rmBtn.className = "btn small"
        rmBtn.textContent = t.removeFromManifest
        rmBtn.onclick = () => mutateManifest(r.kind, r.name, false)

        acts.append(instBtn, igBtn, rmBtn)
      } else if (isIgnored) {
        const restoreBtn = document.createElement("button")
        restoreBtn.type = "button"
        restoreBtn.className = "btn small"
        restoreBtn.textContent = t.unignore
        restoreBtn.onclick = () => toggleIgnore(r.kind, r.name, false)
        acts.append(restoreBtn)
      } else {
        if (r.outdated) {
          const up = document.createElement("button")
          up.type = "button"
          up.className = "btn small primary"
          up.textContent = t.upgrade
          up.onclick = () => runJob("/api/upgrade", { packages: [r.name], kind: r.kind })
          acts.append(up)
        }
        const mfBtn = document.createElement("button")
        mfBtn.type = "button"
        mfBtn.className = "btn small"
        mfBtn.textContent = inManifest ? t.removeFromManifest : t.addToManifest
        mfBtn.onclick = () => mutateManifest(r.kind, r.name, !inManifest)
        acts.append(mfBtn)

        const igBtn = document.createElement("button")
        igBtn.type = "button"
        igBtn.className = "btn small"
        igBtn.textContent = t.ignore
        igBtn.onclick = () => toggleIgnore(r.kind, r.name, true)
        acts.append(igBtn)
      }

      if (r.installedLocally) {
        const unBtn = document.createElement("button")
        unBtn.type = "button"
        unBtn.className = "btn small danger"
        unBtn.textContent = t.uninstall
        unBtn.onclick = () => confirmAndUninstall(r.kind, r.name)
        acts.append(unBtn)
      }

      li.append(info, acts)
      return li
    }))
  }

  function renderScheduleTab() {
    const t = L()
    const sched = state.options?.schedule
    if (!sched) return
    $("schedEnabled").checked = sched.enabled !== false
    $("schedSyncMissing").value = String(sched.syncMissingHours ?? 6)
    $("schedBrewUpdate").value = String(sched.brewUpdateHours ?? 24)
    $("schedBrewUpgrade").value = String(sched.brewUpgradeHours ?? 0)
    $("schedFormulaeOnly").checked = sched.upgradeFormulaeOnly !== false
    $("schedNpmUpgrade").value = String(sched.npmUpgradeHours ?? 0)

    const tasks = state.scheduleStatus?.tasks || []
    for (const task of tasks) {
      const el = $(`schedStatus-${task.id}`)
      if (el) {
        el.textContent = t.schedLine(formatTime(task.lastRunAt), formatTime(task.nextRunAt), task.lastStatus)
      }
    }
  }

  function renderServicesTab() {
    const t = L()
    const svcState = state.services
    const listEl = $("servicesList")
    const emptyEl = $("servicesEmpty")
    if (!svcState) return

    const list = svcState.services || []
    const running = list.filter((s) => s.status === "started").length
    const stamp = state.servicesUpdatedAt ? ` · ${state.servicesUpdatedAt}` : ""
    $("servicesMeta").textContent = svcState.error
      ? svcState.error
      : `${t.servicesMeta(running, list.length)}${stamp}`
    $("btnRestartAllServices").disabled = list.length === 0
    $("btnStopAllServices").disabled = running === 0

    emptyEl.hidden = list.length > 0
    emptyEl.textContent = svcState.error || t.noServices

    listEl.replaceChildren(...list.map((s) => {
      const li = document.createElement("li")
      li.className = "pkg-row"

      const info = document.createElement("div")
      info.className = "pkg-info"

      const top = document.createElement("div")
      top.className = "pkg-top"
      const nameEl = document.createElement("span")
      nameEl.className = "pkg-name"
      nameEl.textContent = s.name

      const badge = document.createElement("span")
      if (s.status === "started") {
        badge.className = "pill ok"
        badge.textContent = t.svcStarted
      } else if (s.status === "error") {
        badge.className = "pill err"
        badge.textContent = t.svcError(s.exitCode)
      } else if (s.status === "scheduled") {
        badge.className = "pill accent"
        badge.textContent = s.status
      } else {
        badge.className = "pill"
        badge.textContent = t.svcStopped
      }
      top.append(nameEl, badge)
      if (s.user) {
        const u = document.createElement("span")
        u.className = "pkg-ver"
        u.textContent = s.user
        top.append(u)
      }
      info.append(top)

      if (s.file) {
        const desc = document.createElement("div")
        desc.className = "pkg-desc"
        desc.textContent = s.file
        desc.title = s.file
        info.append(desc)
      }

      const acts = document.createElement("div")
      acts.className = "btn-row"
      const runSvc = (action) => runJob("./api/services/action", { name: s.name, action }, () => loadServices())

      if (s.status === "started") {
        const bRestart = document.createElement("button")
        bRestart.type = "button"
        bRestart.className = "btn small"
        bRestart.textContent = t.svcRestart
        bRestart.onclick = () => runSvc("restart")

        const bStop = document.createElement("button")
        bStop.type = "button"
        bStop.className = "btn small danger"
        bStop.textContent = t.svcStop
        bStop.onclick = () => runSvc("stop")
        acts.append(bRestart, bStop)
      } else {
        const bStart = document.createElement("button")
        bStart.type = "button"
        bStart.className = "btn small primary"
        bStart.textContent = t.svcStart
        bStart.onclick = () => runSvc("start")

        const bRun = document.createElement("button")
        bRun.type = "button"
        bRun.className = "btn small"
        bRun.textContent = t.svcRun
        bRun.onclick = () => runSvc("run")
        acts.append(bStart, bRun)
      }

      li.append(info, acts)
      return li
    }))
  }

  async function loadServices({ manual = false } = {}) {
    const btn = $("btnRefreshServices")
    const t = L()
    if (btn) {
      btn.disabled = true
      btn.textContent = t.refreshing
    }
    try {
      state.services = await api(`./api/services?t=${Date.now()}`)
      state.servicesUpdatedAt = new Date().toLocaleTimeString(state.lang || undefined, {
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      })
      renderServicesTab()
      if (manual) showToast(t.refreshedServices)
    } catch (err) {
      state.services = { supported: false, services: [], error: String(err?.message || err) }
      renderServicesTab()
      if (manual) showError(String(err?.message || err))
    } finally {
      if (btn) {
        btn.disabled = false
        btn.textContent = L().refresh
      }
    }
  }

  function renderDoctorTab() {
    const t = L()
    const d = state.doctor
    const box = $("doctorResult")
    const copyBtn = $("btnCopyDoctor")
    if (!d) {
      $("doctorMeta").textContent = t.doctorIdle
      copyBtn.hidden = true
      box.replaceChildren()
      return
    }
    copyBtn.hidden = !d.raw
    const checked = formatTime(d.checkedAt)
    $("doctorMeta").textContent = d.healthy
      ? `${t.doctorHealthy}${checked ? ` · ${t.doctorCheckedAt(checked)}` : ""}`
      : `${t.doctorWarnings(d.warnings?.length || 1)}${checked ? ` · ${t.doctorCheckedAt(checked)}` : ""}`

    box.replaceChildren()
    if (d.healthy) {
      const card = document.createElement("div")
      card.className = "banner ok"
      card.textContent = t.doctorHealthy
      box.append(card)
      return
    }
    const list = d.warnings?.length ? d.warnings : [{ title: "brew doctor", body: d.raw }]
    for (const w of list) {
      const card = document.createElement("div")
      card.className = "card"
      const head = document.createElement("div")
      head.className = "sync-head"
      const h3 = document.createElement("h3")
      h3.textContent = w.title
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = "btn small"
      btn.textContent = t.copy
      btn.onclick = async () => {
        const text = w.body ? `${w.title}\n${w.body}` : w.title
        if (await copyText(text)) showToast(L().copiedToast)
      }
      head.append(h3, btn)
      card.append(head)
      if (w.body) {
        const pre = document.createElement("pre")
        pre.className = "doctor-pre"
        pre.textContent = w.body
        card.append(pre)
      }
      box.append(card)
    }
  }

  async function runDoctor() {
    const btn = $("btnRunDoctor")
    btn.disabled = true
    btn.textContent = L().runningDoctor
    showError("")
    try {
      state.doctor = await api("./api/doctor", { method: "POST", body: {} })
      renderDoctorTab()
    } catch (err) {
      showError(String(err?.message || err))
    } finally {
      btn.disabled = false
      btn.textContent = L().runDoctor
    }
  }

  function renderConfigTab() {
    const t = L()
    const cfg = state.config
    const box = $("configCards")
    const copyBtn = $("btnCopyConfig")
    if (!cfg) {
      copyBtn.hidden = true
      return
    }
    copyBtn.hidden = !cfg.raw
    const stamp = state.configUpdatedAt ? ` · ${state.configUpdatedAt}` : ""
    $("configMeta").textContent = `${t.configSub}${stamp}`

    box.replaceChildren()
    if (cfg.error) {
      const errEl = document.createElement("div")
      errEl.className = "banner error"
      errEl.textContent = cfg.error
      box.append(errEl)
      return
    }
    const makeCard = (title, entries) => {
      if (!entries || entries.length === 0) return
      const card = document.createElement("div")
      card.className = "card"
      const h3 = document.createElement("h3")
      h3.textContent = title
      const grid = document.createElement("div")
      grid.className = "kv-list"
      for (const { key, value } of entries) {
        const k = document.createElement("div")
        k.className = "kv-k"
        k.textContent = key
        const v = document.createElement("div")
        v.className = "kv-v"
        v.textContent = value
        grid.append(k, v)
      }
      card.append(h3, grid)
      box.append(card)
    }
    makeCard(t.configGroupHomebrew, cfg.homebrew)
    makeCard(t.configGroupSystem, cfg.system)
  }

  async function loadConfig({ manual = false } = {}) {
    const btn = $("btnRefreshConfig")
    const t = L()
    if (btn) {
      btn.disabled = true
      btn.textContent = t.refreshing
    }
    try {
      state.config = await api(`./api/config?t=${Date.now()}`)
      state.configUpdatedAt = new Date().toLocaleTimeString(state.lang || undefined, {
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      })
      renderConfigTab()
      if (manual) showToast(t.refreshedConfig)
    } catch (err) {
      state.config = { error: String(err?.message || err), homebrew: [], system: [], raw: "" }
      renderConfigTab()
      if (manual) showError(String(err?.message || err))
    } finally {
      if (btn) {
        btn.disabled = false
        btn.textContent = L().refresh
      }
    }
  }

  function renderAll() {
    applyStaticWords()
    renderHeaderAndTiles()
    renderSyncTab()
    renderInstalledTab()
    renderServicesTab()
    renderScheduleTab()
    renderDoctorTab()
    renderConfigTab()
  }

  async function maybeAutoPushNew() {
    const opts = state.options
    const diff = state.diff
    if (!opts?.settings?.autoPushNew || !diff || (!state.inventory?.env?.installed && !state.inventory?.npm?.installed)) return
    if (state.autoPushing || state.eventSource) return
    const extraCount = diff.summary?.extraCount || 0
    const removedCount = diff.summary?.removedCount || 0
    if (extraCount === 0 && removedCount === 0) return

    const extraKey = JSON.stringify([
      diff.taps.extra, diff.formulae.extra, diff.casks.extra, diff.npm?.extra || [],
      diff.taps.removedLocally || [], diff.formulae.removedLocally || [], diff.casks.removedLocally || [], diff.npm?.removedLocally || [],
    ])
    if (state.lastAutoPushKey === extraKey) return
    state.lastAutoPushKey = extraKey
    state.autoPushing = true
    try {
      const { manifest } = await api("./api/manifest/build", {
        method: "POST",
        body: { options: opts, mode: "sync" },
      })
      const nextOpts = { ...opts, manifest }
      await writeOptions(nextOpts)
      const data = await api("./api/diff", {
        method: "POST",
        body: { options: nextOpts, refresh: false },
      })
      state.inventory = data.inventory
      state.diff = data.diff
      state.options = data.options
      renderAll()
      showToast(L().autoAddedToast(extraCount, removedCount))
    } catch {
      // keep UI usable; user can still click Merge manually
    } finally {
      state.autoPushing = false
    }
  }

  // --- Data loading & option persistence ---
  async function loadAll({ refresh = false, autoPush = true } = {}) {
    showError("")
    try {
      const savedOpts = await readOptions()
      const data = await api("./api/diff", {
        method: "POST",
        body: { options: savedOpts, refresh },
      })
      if (data.uiVersion) {
        if (state.uiVersion && state.uiVersion !== data.uiVersion) {
          window.location.reload()
          return
        }
        state.uiVersion = data.uiVersion
      }
      state.inventory = data.inventory
      state.diff = data.diff
      state.options = data.options
      renderAll()
      if (autoPush) await maybeAutoPushNew()
    } catch (err) {
      showError(String(err?.message || err))
    }
  }

  async function saveOptions(nextOpts) {
    state.options = nextOpts
    await writeOptions(nextOpts)
    showToast(L().savedToast)
    await loadAll({ refresh: false })
  }

  function keyForKind(kind) {
    if (kind === "tap") return "taps"
    if (kind === "cask") return "casks"
    if (kind === "npm") return "npm"
    return "formulae"
  }

  async function mutateManifest(kind, name, add) {
    const key = keyForKind(kind)
    const next = structuredClone(state.options)
    const set = new Set(next.manifest[key])
    const now = new Date().toISOString()
    if (!next.manifest.deleted || typeof next.manifest.deleted !== "object") {
      next.manifest.deleted = { taps: {}, formulae: {}, casks: {}, npm: {} }
    }
    if (!next.manifest.deleted[key] || typeof next.manifest.deleted[key] !== "object") {
      next.manifest.deleted[key] = {}
    }
    if (add) {
      set.add(name)
      delete next.manifest.deleted[key][name]
    } else {
      set.delete(name)
      const localInstalled = kind === "tap"
        ? (state.inventory?.taps || []).includes(name)
        : kind === "cask"
          ? (state.inventory?.casks || []).some((c) => c.name === name)
          : kind === "npm"
            ? (state.inventory?.npm?.packages || []).some((p) => p.name === name)
            : (state.inventory?.formulae || []).some((f) => f.name === name)
      // When autoPushNew is enabled and the package is installed locally, ignore it (keep local-only)
      // so auto-add does not immediately re-add it on the next refresh.
      if (next.settings?.autoPushNew && localInstalled) {
        const ig = new Set(next.ignore[key])
        ig.add(name)
        next.ignore[key] = [...ig].sort((a, b) => a.localeCompare(b))
      } else {
        next.manifest.deleted[key][name] = now
      }
    }
    next.manifest[key] = [...set].sort((a, b) => a.localeCompare(b))
    next.manifest.updatedAt = now
    next.manifest.updatedBy = state.inventory?.env?.hostname || next.manifest.updatedBy
    await saveOptions(next)
  }

  async function toggleIgnore(kind, name, add) {
    const key = keyForKind(kind)
    const next = structuredClone(state.options)
    const set = new Set(next.ignore[key])
    if (add) set.add(name)
    else set.delete(name)
    next.ignore[key] = [...set].sort((a, b) => a.localeCompare(b))
    await saveOptions(next)
  }

  function openConfirm({ title, message, okText, extraLabel = "", extraChecked = false }) {
    return new Promise((resolve) => {
      const modal = $("confirmModal")
      const okBtn = $("confirmOk")
      const cancelBtn = $("confirmCancel")
      const extraWrap = $("confirmExtraWrap")
      const extraChk = $("confirmExtraChk")

      $("confirmTitle").textContent = title || L().confirmTitle
      $("confirmMsg").textContent = message
      okBtn.textContent = okText
      cancelBtn.textContent = L().cancel
      if (extraLabel) {
        extraWrap.hidden = false
        $("confirmExtraLabel").textContent = extraLabel
        extraChk.checked = Boolean(extraChecked)
      } else {
        extraWrap.hidden = true
        extraChk.checked = false
      }

      const close = (confirmed) => {
        modal.hidden = true
        okBtn.onclick = null
        cancelBtn.onclick = null
        modal.onclick = null
        window.removeEventListener("keydown", onKey)
        resolve({ confirmed, extraChecked: extraChk.checked })
      }
      const onKey = (e) => {
        if (e.key === "Escape") close(false)
      }

      okBtn.onclick = () => close(true)
      cancelBtn.onclick = () => close(false)
      modal.onclick = (e) => { if (e.target === modal) close(false) }
      window.addEventListener("keydown", onKey)

      modal.hidden = false
      cancelBtn.focus()
    })
  }

  async function confirmAndUninstall(kind, name) {
    const key = keyForKind(kind)
    const inManifest = (state.options?.manifest?.[key] || []).includes(name)
    const { confirmed, extraChecked } = await openConfirm({
      title: L().uninstall,
      message: L().confirmUninstall(name),
      okText: L().uninstall,
      extraLabel: inManifest ? L().alsoRemoveManifest : "",
      extraChecked: inManifest,
    })
    if (!confirmed) return
    const onDone = (inManifest && extraChecked)
      ? async (job) => {
        if (job?.status !== "succeeded") return
        const next = structuredClone(state.options)
        const now = new Date().toISOString()
        next.manifest[key] = (next.manifest[key] || []).filter((x) => x !== name)
        if (!next.manifest.deleted || typeof next.manifest.deleted !== "object") {
          next.manifest.deleted = { taps: {}, formulae: {}, casks: {}, npm: {} }
        }
        if (!next.manifest.deleted[key] || typeof next.manifest.deleted[key] !== "object") {
          next.manifest.deleted[key] = {}
        }
        next.manifest.deleted[key][name] = now
        next.manifest.updatedAt = now
        next.manifest.updatedBy = state.inventory?.env?.hostname || next.manifest.updatedBy
        await writeOptions(next)
      }
      : null
    await runJob("./api/uninstall", { packages: [name], kind }, onDone)
  }

  // --- Job runner + SSE streaming ---
  function appendLogLine(entry) {
    const pre = $("jobLog")
    const span = document.createElement("span")
    if (entry.stream === "cmd") span.className = "log-cmd"
    else if (entry.stream === "stderr") span.className = "log-err"
    else if (entry.stream === "system") span.className = "log-sys"
    span.textContent = `${entry.line}\n`
    pre.append(span)
    pre.scrollTop = pre.scrollHeight
  }

  function updateJobHeader(job) {
    $("jobTitle").textContent = job.title
    $("jobStep").textContent = job.currentStep ? `· ${job.currentStep}` : ""
    const dot = $("jobDot")
    dot.className = "dot" + (job.status === "succeeded" ? " ok" : job.status === "failed" || job.status === "cancelled" ? " err" : "")
    const running = job.status === "queued" || job.status === "running"
    $("btnCancelJob").hidden = !running
    setBusy(running)
  }

  async function runJob(endpoint, payload, onDone = null) {
    showError("")
    try {
      const path = endpoint.startsWith("./") ? endpoint : `.${endpoint}`
      const { job } = await api(path, { method: "POST", body: payload })
      watchJob(job, onDone)
    } catch (err) {
      showError(String(err?.message || err))
    }
  }

  async function finishJob(jobData, onDone) {
    setBusy(false)
    if (onDone) {
      try { await onDone(jobData) } catch {}
    }
    await loadAll({ refresh: true })
    if (jobData?.status === "succeeded") {
      clearTimeout(state.jobCloseTimer)
      state.jobCloseTimer = setTimeout(() => {
        state.jobCloseTimer = null
        if (!state.eventSource) $("jobDrawer").hidden = true
      }, 1200)
    }
  }

  function watchJob(job, onDone = null) {
    clearTimeout(state.jobCloseTimer)
    state.jobCloseTimer = null
    if (state.eventSource) {
      state.eventSource.close()
      state.eventSource = null
    }
    state.activeJobId = job.id
    state.onJobDone = onDone
    $("jobDrawer").hidden = false
    $("jobLog").replaceChildren()
    updateJobHeader(job)

    let finished = false
    const es = new EventSource(`./api/jobs/${job.id}/stream`)
    state.eventSource = es

    es.addEventListener("init", (ev) => {
      const data = JSON.parse(ev.data)
      $("jobLog").replaceChildren()
      for (const entry of data.logs || []) appendLogLine(entry)
      updateJobHeader(data)
    })
    es.addEventListener("status", (ev) => {
      updateJobHeader(JSON.parse(ev.data))
    })
    es.addEventListener("log", (ev) => {
      appendLogLine(JSON.parse(ev.data))
    })
    es.addEventListener("done", (ev) => {
      if (finished) return
      finished = true
      const data = JSON.parse(ev.data)
      updateJobHeader(data)
      es.close()
      state.eventSource = null
      finishJob(data, onDone)
    })
    es.onerror = async () => {
      es.close()
      state.eventSource = null
      if (finished) return
      // SSE dropped (e.g. brief reconnect or stream ended right at completion):
      // poll job status until terminal, then always refresh UI.
      try {
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 1000))
          const cur = await api(`./api/jobs/${job.id}`, { retries: 2 })
          updateJobHeader(cur)
          $("jobLog").replaceChildren()
          for (const entry of cur.logs || []) appendLogLine(entry)
          if (cur.status === "succeeded" || cur.status === "failed" || cur.status === "cancelled") {
            finished = true
            await finishJob(cur, onDone)
            return
          }
        }
      } catch {}
      finished = true
      await finishJob(null, null)
    }
  }

  // --- Event bindings ---
  $("mainTabs").addEventListener("click", (e) => {
    const tab = e.target.closest("button")?.dataset.tab
    if (!tab || tab === state.tab) return
    state.tab = tab
    $("mainTabs").querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)))
    for (const id of ["sync", "installed", "services", "search", "schedule", "doctor", "config", "brewfile"]) {
      $(`panel-${id}`).hidden = id !== tab
    }
    if (tab === "services") {
      loadServices()
    }
    if (tab === "config") {
      loadConfig()
    }
    if (tab === "schedule") {
      api("./api/schedule").then((s) => { state.scheduleStatus = s; renderScheduleTab() }).catch(() => {})
    }
    if (tab === "brewfile" && !$("brewfileText").value.trim()) {
      generateBrewfile("manifest")
    }
  })

  $("btnRefresh").onclick = async () => {
    const btn = $("btnRefresh")
    btn.disabled = true
    btn.textContent = L().refreshing
    try {
      await loadAll({ refresh: true })
      if (state.tab === "services") await loadServices({ manual: true })
      if (state.tab === "config") await loadConfig({ manual: true })
    } finally {
      btn.disabled = false
      btn.textContent = L().refresh
    }
  }
  $("btnRefreshServices").onclick = () => loadServices({ manual: true })
  $("btnRefreshConfig").onclick = () => loadConfig({ manual: true })
  $("btnCopyConfig").onclick = async () => {
    if (state.config?.raw && await copyText(state.config.raw)) showToast(L().copiedToast)
  }
  $("btnRunDoctor").onclick = () => runDoctor()
  $("btnCopyDoctor").onclick = async () => {
    if (state.doctor?.raw && await copyText(state.doctor.raw)) showToast(L().copiedToast)
  }
  $("btnRestartAllServices").onclick = () => runJob("./api/services/action", { all: true, action: "restart" }, () => loadServices())
  $("btnStopAllServices").onclick = () => runJob("./api/services/action", { all: true, action: "stop" }, () => loadServices())
  $("btnUpdate").onclick = () => runJob("./api/update", {})
  $("btnUpgradeAll").onclick = () => runJob("./api/upgrade", { all: true })

  $("btnPullMissing").onclick = () => {
    const diff = state.diff
    if (!diff) return
    let taps = [], formulae = [], casks = [], npm = []
    if (state.selectedMissing.size > 0) {
      for (const key of state.selectedMissing) {
        const idx = key.indexOf(":")
        const kind = key.slice(0, idx)
        const name = key.slice(idx + 1)
        if (kind === "tap") taps.push(name)
        else if (kind === "cask") casks.push(name)
        else if (kind === "npm") npm.push(name)
        else formulae.push(name)
      }
    } else {
      taps = diff.taps.missing
      formulae = diff.formulae.missing
      casks = diff.casks.missing
      npm = diff.npm?.missing || []
    }
    runJob("./api/sync/apply", { taps, formulae, casks, npm })
  }

  $("btnPushMerge").onclick = async () => {
    try {
      const { manifest } = await api("./api/manifest/build", {
        method: "POST",
        body: { options: state.options, mode: "merge" },
      })
      await saveOptions({ ...state.options, manifest })
    } catch (err) {
      showError(String(err?.message || err))
    }
  }

  $("btnPushReplace").onclick = async () => {
    const { confirmed } = await openConfirm({
      title: L().pushReplace,
      message: L().confirmOverwrite,
      okText: L().pushReplace,
    })
    if (!confirmed) return
    try {
      const { manifest } = await api("./api/manifest/build", {
        method: "POST",
        body: { options: state.options, mode: "replace" },
      })
      await saveOptions({ ...state.options, manifest })
    } catch (err) {
      showError(String(err?.message || err))
    }
  }

  $("syncPrefs").addEventListener("change", async () => {
    const wasAutoInstall = Boolean(state.options?.settings?.autoInstallMissing)
    const wasAutoUninstall = state.options?.settings?.autoUninstallRemoved !== false
    const next = structuredClone(state.options)
    next.settings = {
      autoInstallMissing: $("prefAutoInstall").checked,
      autoUninstallRemoved: $("prefAutoUninstall").checked,
      autoPushNew: $("prefAutoPush").checked,
      leavesOnly: $("prefLeavesOnly").checked,
      includeTaps: $("prefTaps").checked,
      includeFormulae: $("prefFormulae").checked,
      includeCasks: $("prefCasks").checked,
      includeNpm: $("prefNpm").checked,
    }
    state.lastAutoPushKey = ""
    await saveOptions(next)
    if ((!wasAutoInstall && next.settings.autoInstallMissing) || (!wasAutoUninstall && next.settings.autoUninstallRemoved)) {
      const res = await api("./api/autosync/check", { method: "POST", body: { options: next } }).catch(() => null)
      if (res?.triggered && res.job) watchJob(res.job)
    }
  })

  $("kindFilter").addEventListener("click", (e) => {
    const k = e.target.closest("button")?.dataset.kind
    if (!k) return
    state.kindFilter = k
    renderInstalledTab()
  })

  $("installedSearch").addEventListener("input", (e) => {
    state.filterText = e.target.value
    renderInstalledTab()
  })

  async function saveSchedule() {
    if (!state.options) return
    const next = structuredClone(state.options)
    next.schedule = {
      enabled: $("schedEnabled").checked,
      syncMissingHours: Number($("schedSyncMissing").value) || 0,
      brewUpdateHours: Number($("schedBrewUpdate").value) || 0,
      brewUpgradeHours: Number($("schedBrewUpgrade").value) || 0,
      upgradeFormulaeOnly: $("schedFormulaeOnly").checked,
      npmUpgradeHours: Number($("schedNpmUpgrade").value) || 0,
    }
    await saveOptions(next)
    api("./api/schedule").then((s) => { state.scheduleStatus = s; renderScheduleTab() }).catch(() => {})
  }

  $("schedEnabled").addEventListener("change", saveSchedule)
  $("schedForm").addEventListener("change", saveSchedule)
  $("schedForm").addEventListener("click", async (e) => {
    const task = e.target.closest("button[data-run-task]")?.dataset.runTask
    if (!task) return
    try {
      const res = await api("./api/schedule/run", { method: "POST", body: { task } })
      if (res.schedule) { state.scheduleStatus = res.schedule; renderScheduleTab() }
      if (res.triggered && res.job) watchJob(res.job)
    } catch (err) {
      showError(String(err?.message || err))
    }
  })

  $("searchForm").addEventListener("submit", async (e) => {
    e.preventDefault()
    const q = $("searchInput").value.trim()
    if (!q) return
    const scope = $("searchScope").value || "all"
    const box = $("searchResults")
    box.innerHTML = `<p class="empty">${L().searching}</p>`
    try {
      const res = await api(`./api/search?q=${encodeURIComponent(q)}&scope=${encodeURIComponent(scope)}`)
      const installedF = new Set((state.inventory?.formulae || []).map((x) => x.name))
      const installedC = new Set((state.inventory?.casks || []).map((x) => x.name))
      const installedN = new Set((state.inventory?.npm?.packages || []).map((x) => x.name))
      box.replaceChildren()
      const makeCol = (title, kind, list, installedSet) => {
        const card = document.createElement("div")
        card.className = "card"
        const h3 = document.createElement("h3")
        h3.textContent = `${title} (${list.length})`
        card.append(h3)
        if (list.length === 0) {
          const p = document.createElement("p")
          p.className = "empty"
          p.textContent = L().noSearchResults
          card.append(p)
        } else {
          const ul = document.createElement("ul")
          ul.className = "diff-list"
          for (const item of list) {
            const name = typeof item === "string" ? item : item.name
            const li = document.createElement("li")
            li.className = "diff-row"
            const span = document.createElement("span")
            span.className = "pkg-name"
            span.textContent = name
            if (typeof item === "object" && item.desc) span.title = item.desc
            const btn = document.createElement("button")
            btn.type = "button"
            if (installedSet.has(name)) {
              btn.className = "btn small"
              btn.disabled = true
              btn.textContent = L().installedTag
            } else {
              btn.className = "btn small primary"
              btn.textContent = L().install
              btn.onclick = () => runJob("./api/install", { packages: [name], kind })
            }
            li.append(span, btn)
            ul.append(li)
          }
          card.append(ul)
        }
        box.append(card)
      }
      if (scope !== "npm") {
        makeCol(L().formulae, "formula", res.formulae || [], installedF)
        makeCol(L().casks, "cask", res.casks || [], installedC)
      }
      if (scope !== "brew") {
        makeCol(L().npmGlobal, "npm", res.npm || [], installedN)
      }
    } catch (err) {
      box.innerHTML = `<p class="empty">${String(err?.message || err)}</p>`
    }
  })

  async function generateBrewfile(source, { manual = false, btn = null } = {}) {
    showError("")
    if (btn) btn.disabled = true
    try {
      let manifest = state.options?.manifest
      if (source === "local") {
        const res = await api("./api/manifest/build", {
          method: "POST",
          body: { options: state.options, mode: "replace", refresh: manual },
        })
        manifest = res.manifest
      }
      const { brewfile } = await api("./api/brewfile/export", {
        method: "POST",
        body: { manifest },
      })
      $("brewfileText").value = brewfile || ""
      if (manual) {
        const lines = (brewfile || "").trim() ? (brewfile || "").trim().split("\n").length : 0
        showToast(L().exportedBfToast(lines))
      }
    } catch (err) {
      showError(String(err?.message || err))
    } finally {
      if (btn) btn.disabled = false
    }
  }

  $("btnGenManifestBf").onclick = () => generateBrewfile("manifest", { manual: true, btn: $("btnGenManifestBf") })
  $("btnGenLocalBf").onclick = () => generateBrewfile("local", { manual: true, btn: $("btnGenLocalBf") })
  $("btnCopyBf").onclick = async () => {
    const text = $("brewfileText").value
    if (!text.trim()) {
      showError(L().copyFailedToast)
      return
    }
    const ok = await copyText(text)
    if (ok) showToast(L().copiedToast)
    else showError(L().copyFailedToast)
  }
  $("btnImportBf").onclick = async () => {
    showError("")
    const text = $("brewfileText").value
    if (!text.trim()) {
      showError(L().emptyBfToast)
      return
    }
    const btn = $("btnImportBf")
    btn.disabled = true
    try {
      const parsed = await api("./api/brewfile/parse", { method: "POST", body: { text } })
      const count = parsed.taps.length + parsed.formulae.length + parsed.casks.length
      if (count === 0) {
        showError(L().emptyBfToast)
        return
      }
      const next = structuredClone(state.options)
      next.manifest.taps = [...new Set([...next.manifest.taps, ...parsed.taps])].sort()
      next.manifest.formulae = [...new Set([...next.manifest.formulae, ...parsed.formulae])].sort()
      next.manifest.casks = [...new Set([...next.manifest.casks, ...parsed.casks])].sort()
      next.manifest.updatedAt = new Date().toISOString()
      next.manifest.updatedBy = state.inventory?.env?.hostname || next.manifest.updatedBy
      await saveOptions(next)
      showToast(L().importedToast(count))
    } catch (err) {
      showError(String(err?.message || err))
    } finally {
      btn.disabled = false
    }
  }

  $("btnCancelJob").onclick = async () => {
    if (!state.activeJobId) return
    await api(`./api/jobs/${state.activeJobId}/cancel`, { method: "POST" }).catch(() => {})
  }
  $("btnCloseJob").onclick = () => {
    clearTimeout(state.jobCloseTimer)
    state.jobCloseTimer = null
    $("jobDrawer").hidden = true
  }

  themeListeners.push(() => renderAll())

  // --- Boot ---
  ;(async () => {
    if (inIframe) {
      try {
        const info = await callParent("hello")
        bridgeConnected = true
        applyTheme(info)
        setBusy(false)
      } catch {
        bridgeConnected = false
      }
    }
    applyStaticWords()
    await loadAll({ refresh: false })
    try {
      const { jobs } = await api("./api/jobs")
      const active = (jobs || []).find((j) => j.status === "running" || j.status === "queued")
      if (active) watchJob(active)
    } catch {}
    // Subscribe to server-pushed fs.watch events (Cellar / Caskroom / Taps / npm -g)
    // for instant detection of terminal installs/uninstalls with zero periodic polling.
    function connectEvents() {
      let es
      try {
        es = new EventSource("./api/events")
      } catch {
        return
      }
      es.addEventListener("inventory-changed", () => {
        if (!state.eventSource && !state.autoPushing) {
          state.lastAutoPushKey = ""
          loadAll({ refresh: true, autoPush: true })
        }
      })
      es.onerror = () => {
        es.close()
        setTimeout(connectEvents, 3000)
      }
    }
    connectEvents()
  })()
})()
