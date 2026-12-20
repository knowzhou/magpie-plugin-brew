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
    if (bridgeConnected) {
      try {
        await callParent("text.copy", { text })
        return true
      } catch {}
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
    return false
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
      brewUpdate: "brew update",
      upgradeAll: (n) => `Upgrade all (${n})`,
      tabSync: "Sync",
      tabInstalled: "Installed",
      tabSearch: "Search & Install",
      tabBrewfile: "Brewfile",
      manifestTitle: "Magpie Synced Brew Manifest",
      pullMissing: "Install Missing",
      pullSelected: (n) => `Install Selected (${n})`,
      pushMerge: "Merge Local → Manifest",
      pushReplace: "Overwrite Manifest",
      prefAutoInstall: "Auto-install missing packages",
      prefAutoPush: "Auto-add newly installed packages",
      prefLeavesOnly: "Leaves only (top-level formulae)",
      taps: "Taps",
      formulae: "Formulae",
      casks: "Casks",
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
      tileTaps: "Taps",
      tileSync: "Sync Status",
      inSync: "In Sync",
      needsSync: (m, e) => `${m} missing · ${e} local-only`,
      leavesSub: (l, t) => `${l} leaves / ${t} total`,
      outdatedSub: (n) => n > 0 ? `${n} outdated` : "All up to date",
      manifestEmpty: "No synced manifest yet. Click \"Merge Local → Manifest\" or \"Overwrite Manifest\" to save this Mac's Homebrew packages into Magpie Sync.",
      manifestInfo: (by, at, t, f, c) => `Last updated${by ? ` on ${by}` : ""}${at ? ` at ${at}` : ""} · ${t} taps, ${f} formulae, ${c} casks`,
      missingTitle: (n) => `Missing on This Mac (${n})`,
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
      noPackages: "No matching packages.",
      noBrew: "Homebrew was not found on this machine. Install Homebrew from https://brew.sh to manage and sync packages.",
      savedToast: "Saved to Magpie Sync manifest.",
      autoAddedToast: (n) => `Auto-added ${n} newly installed package(s) to synced manifest.`,
      copiedToast: "Copied to clipboard.",
      importedToast: (n) => `Imported ${n} item(s) into synced manifest.`,
      confirmOverwrite: "Overwrite the synced manifest with this Mac's current Homebrew packages? Packages only on other Macs will be removed from the manifest.",
      confirmUninstall: (name) => `Uninstall "${name}" from this Mac?`,
      searchPlaceholder: "Search Homebrew formulae & casks (e.g. ripgrep, raycast)…",
      filterPlaceholder: "Filter installed packages…",
      searching: "Searching Homebrew…",
      noSearchResults: "No matching formulae or casks found.",
      installedTag: "Installed",
    },
    zh: {
      title: "Brew 同步",
      refresh: "刷新",
      brewUpdate: "brew update",
      upgradeAll: (n) => `全部更新 (${n})`,
      tabSync: "同步",
      tabInstalled: "已安装",
      tabSearch: "搜索安装",
      tabBrewfile: "Brewfile",
      manifestTitle: "Magpie 同步清单",
      pullMissing: "一键安装缺失包",
      pullSelected: (n) => `安装所选 (${n})`,
      pushMerge: "合并本机 → 清单",
      pushReplace: "用本机覆盖清单",
      prefAutoInstall: "自动安装缺失包",
      prefAutoPush: "新安装自动加入清单",
      prefLeavesOnly: "仅同步顶层显式安装的 Formula（Leaves）",
      taps: "Taps",
      formulae: "Formulae",
      casks: "Casks",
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
      tileTaps: "Taps (源)",
      tileSync: "同步状态",
      inSync: "已同步",
      needsSync: (m, e) => `缺失 ${m} · 仅本机 ${e}`,
      leavesSub: (l, t) => `顶层 ${l} / 共 ${t}`,
      outdatedSub: (n) => n > 0 ? `${n} 个可更新` : "均为最新",
      manifestEmpty: "尚未创建同步清单。点击「合并本机 → 清单」或「用本机覆盖清单」，即可通过 Magpie 同步到你的其他 Mac。",
      manifestInfo: (by, at, t, f, c) => `上次更新${by ? `于 ${by}` : ""}${at ? ` (${at})` : ""} · ${t} taps, ${f} formulae, ${c} casks`,
      missingTitle: (n) => `本机缺失，待安装 (${n})`,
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
      noPackages: "没有匹配的包。",
      noBrew: "当前电脑未检测到 Homebrew，请先安装 Homebrew (https://brew.sh)。",
      savedToast: "已保存到 Magpie 同步清单。",
      autoAddedToast: (n) => `已自动将 ${n} 个新安装包加入同步清单。`,
      copiedToast: "已复制到剪贴板。",
      importedToast: (n) => `已导入 ${n} 项到同步清单。`,
      confirmOverwrite: "确定用当前 Mac 的 Homebrew 列表覆盖同步清单吗？其他 Mac 独有的包将从清单中移除。",
      confirmUninstall: (name) => `确定从当前 Mac 卸载「${name}」吗？`,
      searchPlaceholder: "搜索 Homebrew formula 或 cask（如 ripgrep、raycast）…",
      filterPlaceholder: "筛选已安装的包…",
      searching: "正在搜索 Homebrew…",
      noSearchResults: "未找到匹配的 formula 或 cask。",
      installedTag: "已安装",
    },
    "zh-TW": {
      title: "Brew 同步",
      refresh: "重新整理",
      brewUpdate: "brew update",
      upgradeAll: (n) => `全部更新 (${n})`,
      tabSync: "同步",
      tabInstalled: "已安裝",
      tabSearch: "搜尋安裝",
      tabBrewfile: "Brewfile",
      manifestTitle: "Magpie 同步清單",
      pullMissing: "一鍵安裝缺少套件",
      pullSelected: (n) => `安裝所選 (${n})`,
      pushMerge: "合併本機 → 清單",
      pushReplace: "以本機覆蓋清單",
      prefAutoInstall: "自動安裝缺少套件",
      prefAutoPush: "新安裝自動加入清單",
      prefLeavesOnly: "僅同步頂層明確安裝的 Formula（Leaves）",
      taps: "Taps",
      formulae: "Formulae",
      casks: "Casks",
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
      tileTaps: "Taps (來源)",
      tileSync: "同步狀態",
      inSync: "已同步",
      needsSync: (m, e) => `缺少 ${m} · 僅本機 ${e}`,
      leavesSub: (l, t) => `頂層 ${l} / 共 ${t}`,
      outdatedSub: (n) => n > 0 ? `${n} 個可更新` : "皆為最新",
      manifestEmpty: "尚未建立同步清單。點擊「合併本機 → 清單」或「以本機覆蓋清單」，即可透過 Magpie 同步到你的其他 Mac。",
      manifestInfo: (by, at, t, f, c) => `上次更新${by ? `於 ${by}` : ""}${at ? ` (${at})` : ""} · ${t} taps, ${f} formulae, ${c} casks`,
      missingTitle: (n) => `本機缺少，待安裝 (${n})`,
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
      noPackages: "沒有符合的套件。",
      noBrew: "目前電腦未偵測到 Homebrew，請先安裝 Homebrew (https://brew.sh)。",
      savedToast: "已儲存至 Magpie 同步清單。",
      autoAddedToast: (n) => `已自動將 ${n} 個新安裝套件加入同步清單。`,
      copiedToast: "已複製到剪貼簿。",
      importedToast: (n) => `已匯入 ${n} 個項目至同步清單。`,
      confirmOverwrite: "確定以目前 Mac 的 Homebrew 清單覆蓋同步清單嗎？其他 Mac 獨有的套件將從清單中移除。",
      confirmUninstall: (name) => `確定從目前 Mac 解除安裝「${name}」嗎？`,
      searchPlaceholder: "搜尋 Homebrew formula 或 cask（如 ripgrep、raycast）…",
      filterPlaceholder: "篩選已安裝的套件…",
      searching: "正在搜尋 Homebrew…",
      noSearchResults: "找不到符合的 formula 或 cask。",
      installedTag: "已安裝",
    },
    ja: {
      title: "Brew 同期",
      refresh: "更新",
      brewUpdate: "brew update",
      upgradeAll: (n) => `すべて更新 (${n})`,
      tabSync: "同期",
      tabInstalled: "インストール済み",
      tabSearch: "検索して導入",
      tabBrewfile: "Brewfile",
      manifestTitle: "Magpie 同期マニフェスト",
      pullMissing: "未インストールを一括導入",
      pullSelected: (n) => `選択項目を導入 (${n})`,
      pushMerge: "ローカル → マニフェストへマージ",
      pushReplace: "ローカルで上書き",
      prefAutoInstall: "未インストールを自動導入",
      prefAutoPush: "新規導入を自動でマニフェストへ追加",
      prefLeavesOnly: "トップレベルの Formula のみ同期（Leaves）",
      taps: "Taps",
      formulae: "Formulae",
      casks: "Casks",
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
      tileTaps: "Taps",
      tileSync: "同期状態",
      inSync: "同期済み",
      needsSync: (m, e) => `未導入 ${m} · ローカルのみ ${e}`,
      leavesSub: (l, t) => `Leaves ${l} / 合計 ${t}`,
      outdatedSub: (n) => n > 0 ? `${n} 件の更新あり` : "すべて最新",
      manifestEmpty: "同期マニフェストはまだありません。「ローカル → マニフェストへマージ」または「ローカルで上書き」をクリックして Magpie 同期へ保存してください。",
      manifestInfo: (by, at, t, f, c) => `最終更新${by ? ` (${by})` : ""}${at ? ` ${at}` : ""} · ${t} taps, ${f} formulae, ${c} casks`,
      missingTitle: (n) => `この Mac に未インストール (${n})`,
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
      noPackages: "一致するパッケージがありません。",
      noBrew: "この Mac に Homebrew が見つかりません。https://brew.sh からインストールしてください。",
      savedToast: "Magpie 同期マニフェストに保存しました。",
      autoAddedToast: (n) => `新規導入された ${n} 件を自動で同期マニフェストに追加しました。`,
      copiedToast: "クリップボードにコピーしました。",
      importedToast: (n) => `${n} 件を同期マニフェストに取り込みました。`,
      confirmOverwrite: "この Mac の Homebrew 一覧で同期マニフェストを上書きしますか？他の Mac にのみあるパッケージはマニフェストから削除されます。",
      confirmUninstall: (name) => `この Mac から「${name}」をアンインストールしますか？`,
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
    selectedMissing: new Set(), // "tap:name" | "formula:name" | "cask:name"
    activeJobId: null,
    eventSource: null,
    toastTimer: null,
    lastAutoPushKey: "",
    autoPushing: false,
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
    $("subtitle").textContent = env.installed
      ? `Homebrew ${env.version || ""} · ${env.prefix || ""} · ${env.platform}/${env.arch}`
      : `${env.platform || ""}/${env.arch || ""}`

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
      { k: t.tileTaps, v: String(inv.summary?.taps ?? 0), s: env.prefix || "" },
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
    const hasManifest = m.taps.length + m.formulae.length + m.casks.length > 0
    $("manifestMeta").textContent = hasManifest
      ? t.manifestInfo(m.updatedBy, formatTime(m.updatedAt), m.taps.length, m.formulae.length, m.casks.length)
      : t.manifestEmpty

    $("prefAutoInstall").checked = opts.settings.autoInstallMissing
    $("prefAutoPush").checked = opts.settings.autoPushNew
    $("prefLeavesOnly").checked = opts.settings.leavesOnly
    $("prefTaps").checked = opts.settings.includeTaps
    $("prefFormulae").checked = opts.settings.includeFormulae
    $("prefCasks").checked = opts.settings.includeCasks

    const missingItems = [
      ...diff.taps.missing.map((name) => ({ kind: "tap", name })),
      ...diff.formulae.missing.map((name) => ({ kind: "formula", name })),
      ...diff.casks.missing.map((name) => ({ kind: "cask", name })),
    ]
    const extraItems = [
      ...diff.taps.extra.map((name) => ({ kind: "tap", name })),
      ...diff.formulae.extra.map((name) => ({ kind: "formula", name })),
      ...diff.casks.extra.map((name) => ({ kind: "cask", name })),
    ]
    const syncedItems = [
      ...diff.taps.synced.map((name) => ({ kind: "tap", name })),
      ...diff.formulae.synced.map((name) => ({ kind: "formula", name })),
      ...diff.casks.synced.map((name) => ({ kind: "cask", name })),
    ]
    const ignoredItems = [
      ...opts.ignore.taps.map((name) => ({ kind: "tap", name })),
      ...opts.ignore.formulae.map((name) => ({ kind: "formula", name })),
      ...opts.ignore.casks.map((name) => ({ kind: "cask", name })),
    ]

    // Keep selectedMissing in sync with current missing items
    const validKeys = new Set(missingItems.map((x) => `${x.kind}:${x.name}`))
    for (const k of [...state.selectedMissing]) {
      if (!validKeys.has(k)) state.selectedMissing.delete(k)
    }

    const pullBtn = $("btnPullMissing")
    pullBtn.disabled = missingItems.length === 0 || !state.inventory?.env?.installed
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

    makeSection(t.syncedTitle(syncedItems.length), syncedItems, (right, item) => {
      const pill = document.createElement("span")
      pill.className = "pill ok"
      pill.textContent = t.syncedBadge
      right.append(pill)
    })

    makeSection(t.ignoredTitle(ignoredItems.length), ignoredItems, (right, item) => {
      const b = document.createElement("button")
      b.type = "button"
      b.className = "btn small"
      b.textContent = t.unignore
      b.onclick = () => toggleIgnore(item.kind, item.name, false)
      right.append(b)
    })
  }

  function renderInstalledTab() {
    const t = L()
    const inv = state.inventory
    const opts = state.options
    if (!inv || !opts) return

    const manifestSets = {
      tap: new Set(opts.manifest.taps),
      formula: new Set(opts.manifest.formulae),
      cask: new Set(opts.manifest.casks),
    }

    const q = state.filterText.trim().toLowerCase()
    const k = state.kindFilter

    let rows = []
    if (k === "all" || k === "formula" || k === "outdated") {
      const list = opts.settings.leavesOnly
        ? inv.formulae.filter((f) => f.isLeaf || f.installedOnRequest)
        : inv.formulae
      for (const f of list) {
        if (k === "outdated" && !f.outdated) continue
        rows.push({ kind: "formula", name: f.name, version: f.version, latest: f.latestVersion, outdated: f.outdated, desc: f.desc, tap: f.tap })
      }
    }
    if (k === "all" || k === "cask" || k === "outdated") {
      for (const c of inv.casks) {
        if (k === "outdated" && !c.outdated) continue
        rows.push({ kind: "cask", name: c.name, displayName: c.displayName, version: c.version, latest: c.latestVersion, outdated: c.outdated, desc: c.desc, tap: c.tap })
      }
    }
    if (k === "all" || k === "tap") {
      for (const tap of inv.taps) {
        rows.push({ kind: "tap", name: tap, version: "", latest: "", outdated: false, desc: "" })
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
      if (manifestSets[r.kind]?.has(r.name)) {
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
      if (r.outdated) {
        const up = document.createElement("button")
        up.type = "button"
        up.className = "btn small primary"
        up.textContent = t.upgrade
        up.onclick = () => runJob("/api/upgrade", { packages: [r.name], kind: r.kind })
        acts.append(up)
      }
      const inManifest = manifestSets[r.kind]?.has(r.name)
      const mfBtn = document.createElement("button")
      mfBtn.type = "button"
      mfBtn.className = "btn small"
      mfBtn.textContent = inManifest ? t.removeFromManifest : t.addToManifest
      mfBtn.onclick = () => mutateManifest(r.kind, r.name, !inManifest)
      acts.append(mfBtn)

      const unBtn = document.createElement("button")
      unBtn.type = "button"
      unBtn.className = "btn small danger"
      unBtn.textContent = t.uninstall
      unBtn.onclick = () => confirmAndUninstall(r.kind, r.name)
      acts.append(unBtn)

      li.append(info, acts)
      return li
    }))
  }

  function renderAll() {
    applyStaticWords()
    renderHeaderAndTiles()
    renderSyncTab()
    renderInstalledTab()
  }

  async function maybeAutoPushNew() {
    const opts = state.options
    const diff = state.diff
    if (!opts?.settings?.autoPushNew || !diff || !state.inventory?.env?.installed) return
    if (state.autoPushing || state.eventSource) return
    const extraCount = diff.summary?.extraCount || 0
    if (extraCount === 0) return

    const extraKey = JSON.stringify([diff.taps.extra, diff.formulae.extra, diff.casks.extra])
    if (state.lastAutoPushKey === extraKey) return
    state.lastAutoPushKey = extraKey
    state.autoPushing = true
    try {
      const { manifest } = await api("./api/manifest/build", {
        method: "POST",
        body: { options: opts, mode: "merge" },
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
      showToast(L().autoAddedToast(extraCount))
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
    return kind === "tap" ? "taps" : kind === "cask" ? "casks" : "formulae"
  }

  async function mutateManifest(kind, name, add) {
    const key = keyForKind(kind)
    const next = structuredClone(state.options)
    const set = new Set(next.manifest[key])
    if (add) {
      set.add(name)
    } else {
      set.delete(name)
      // When autoPushNew is enabled and the package is installed locally, also ignore it
      // so auto-add does not immediately re-add it on the next refresh.
      if (next.settings?.autoPushNew) {
        const localInstalled = kind === "tap"
          ? (state.inventory?.taps || []).includes(name)
          : kind === "cask"
            ? (state.inventory?.casks || []).some((c) => c.name === name)
            : (state.inventory?.formulae || []).some((f) => f.name === name)
        if (localInstalled) {
          const ig = new Set(next.ignore[key])
          ig.add(name)
          next.ignore[key] = [...ig].sort((a, b) => a.localeCompare(b))
        }
      }
    }
    next.manifest[key] = [...set].sort((a, b) => a.localeCompare(b))
    next.manifest.updatedAt = new Date().toISOString()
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

  async function confirmAndUninstall(kind, name) {
    if (!window.confirm(L().confirmUninstall(name))) return
    await runJob("./api/uninstall", { packages: [name], kind })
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

  async function runJob(endpoint, payload) {
    showError("")
    try {
      const path = endpoint.startsWith("./") ? endpoint : `.${endpoint}`
      const { job } = await api(path, { method: "POST", body: payload })
      watchJob(job)
    } catch (err) {
      showError(String(err?.message || err))
    }
  }

  function watchJob(job) {
    if (state.eventSource) {
      state.eventSource.close()
      state.eventSource = null
    }
    state.activeJobId = job.id
    $("jobDrawer").hidden = false
    $("jobLog").replaceChildren()
    updateJobHeader(job)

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
      const data = JSON.parse(ev.data)
      updateJobHeader(data)
      es.close()
      state.eventSource = null
      loadAll({ refresh: true })
    })
    es.onerror = () => {
      es.close()
      state.eventSource = null
      setBusy(false)
    }
  }

  // --- Event bindings ---
  $("mainTabs").addEventListener("click", (e) => {
    const tab = e.target.closest("button")?.dataset.tab
    if (!tab || tab === state.tab) return
    state.tab = tab
    $("mainTabs").querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)))
    for (const id of ["sync", "installed", "search", "brewfile"]) {
      $(`panel-${id}`).hidden = id !== tab
    }
    if (tab === "brewfile" && !$("brewfileText").value.trim()) {
      generateBrewfile("manifest")
    }
  })

  $("btnRefresh").onclick = () => loadAll({ refresh: true })
  $("btnUpdate").onclick = () => runJob("./api/update", {})
  $("btnUpgradeAll").onclick = () => runJob("./api/upgrade", { all: true })

  $("btnPullMissing").onclick = () => {
    const diff = state.diff
    if (!diff) return
    let taps = [], formulae = [], casks = []
    if (state.selectedMissing.size > 0) {
      for (const key of state.selectedMissing) {
        const idx = key.indexOf(":")
        const kind = key.slice(0, idx)
        const name = key.slice(idx + 1)
        if (kind === "tap") taps.push(name)
        else if (kind === "cask") casks.push(name)
        else formulae.push(name)
      }
    } else {
      taps = diff.taps.missing
      formulae = diff.formulae.missing
      casks = diff.casks.missing
    }
    runJob("./api/sync/apply", { taps, formulae, casks })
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
    if (!window.confirm(L().confirmOverwrite)) return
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
    const wasAuto = Boolean(state.options?.settings?.autoInstallMissing)
    const next = structuredClone(state.options)
    next.settings = {
      autoInstallMissing: $("prefAutoInstall").checked,
      autoPushNew: $("prefAutoPush").checked,
      leavesOnly: $("prefLeavesOnly").checked,
      includeTaps: $("prefTaps").checked,
      includeFormulae: $("prefFormulae").checked,
      includeCasks: $("prefCasks").checked,
    }
    state.lastAutoPushKey = ""
    await saveOptions(next)
    if (!wasAuto && next.settings.autoInstallMissing) {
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

  $("searchForm").addEventListener("submit", async (e) => {
    e.preventDefault()
    const q = $("searchInput").value.trim()
    if (!q) return
    const box = $("searchResults")
    box.innerHTML = `<p class="empty">${L().searching}</p>`
    try {
      const res = await api(`./api/search?q=${encodeURIComponent(q)}`)
      const installedF = new Set((state.inventory?.formulae || []).map((x) => x.name))
      const installedC = new Set((state.inventory?.casks || []).map((x) => x.name))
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
          for (const name of list) {
            const li = document.createElement("li")
            li.className = "diff-row"
            const span = document.createElement("span")
            span.className = "pkg-name"
            span.textContent = name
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
      makeCol(L().formulae, "formula", res.formulae || [], installedF)
      makeCol(L().casks, "cask", res.casks || [], installedC)
    } catch (err) {
      box.innerHTML = `<p class="empty">${String(err?.message || err)}</p>`
    }
  })

  async function generateBrewfile(source) {
    try {
      let manifest = state.options?.manifest
      if (source === "local") {
        const res = await api("./api/manifest/build", {
          method: "POST",
          body: { options: state.options, mode: "replace" },
        })
        manifest = res.manifest
      }
      const { brewfile } = await api("./api/brewfile/export", {
        method: "POST",
        body: { manifest },
      })
      $("brewfileText").value = brewfile
    } catch (err) {
      showError(String(err?.message || err))
    }
  }

  $("btnGenManifestBf").onclick = () => generateBrewfile("manifest")
  $("btnGenLocalBf").onclick = () => generateBrewfile("local")
  $("btnCopyBf").onclick = async () => {
    const ok = await copyText($("brewfileText").value)
    if (ok) showToast(L().copiedToast)
  }
  $("btnImportBf").onclick = async () => {
    const text = $("brewfileText").value
    if (!text.trim()) return
    try {
      const parsed = await api("./api/brewfile/parse", { method: "POST", body: { text } })
      const count = parsed.taps.length + parsed.formulae.length + parsed.casks.length
      if (count === 0) return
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
    }
  }

  $("btnCancelJob").onclick = async () => {
    if (!state.activeJobId) return
    await api(`./api/jobs/${state.activeJobId}/cancel`, { method: "POST" }).catch(() => {})
  }
  $("btnCloseJob").onclick = () => {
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
    // Periodically detect newly brew-installed packages from Terminal while the page is alive
    setInterval(() => {
      if (state.options?.settings?.autoPushNew && !state.eventSource && !state.autoPushing) {
        loadAll({ refresh: true, autoPush: true })
      }
    }, 60_000)
  })()
})()
