// Compact Brew Sync panel for Magpie's Settings -> Plugins slot (magpie.panels).
// Auto-sizes itself via postMessage({ magpie: 1, method: "size", params: { height } }).

(() => {
  const $ = (id) => document.getElementById(id)
  const inIframe = window.parent && window.parent !== window
  let msgSeq = 1
  const pending = new Map()
  let bridgeConnected = false

  const state = {
    lang: navigator.language || "en",
    options: null,
    inventory: null,
    diff: null,
    serverBusy: false,
    activeJobId: null,
    es: null,
    toastTimer: null,
    lastAutoPushKey: "",
    autoPushing: false,
    uiVersion: "",
  }

  function postSize() {
    if (!inIframe) return
    const h = Math.ceil(document.getElementById("panelRoot")?.scrollHeight || document.body.scrollHeight || 120)
    window.parent.postMessage({ magpie: 1, method: "size", params: { height: h + 4 } }, "*")
  }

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
    render()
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
        if (m.error) reject(new Error(m.error))
        else resolve(m.result)
      }
    })
  }

  function callParent(method, params) {
    if (!inIframe) return Promise.reject(new Error("standalone"))
    return new Promise((resolve, reject) => {
      const id = `brew-panel-${msgSeq++}`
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

  async function api(path, { method = "GET", body = null, retries = 5 } = {}) {
    let lastErr
    for (let i = 0; i <= retries; i++) {
      try {
        const res = await fetch(path, {
          method,
          headers: body !== null ? { "Content-Type": "application/json" } : undefined,
          body: body !== null ? JSON.stringify(body) : undefined,
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
        return data
      } catch (err) {
        lastErr = err
        const transient = err instanceof TypeError || /Failed to fetch|Load failed|NetworkError|502|503/i.test(String(err.message))
        if (!transient || i === retries) break
        await new Promise((r) => setTimeout(r, 300 * (i + 1)))
      }
    }
    throw lastErr
  }

  const I18N = {
    en: {
      title: "Brew Sync",
      refresh: "Refresh",
      refreshing: "Refreshing…",
      pull: (n) => `Install Missing (${n})`,
      push: "Merge → Manifest",
      upgrade: (n) => `Upgrade (${n})`,
      cancel: "Cancel",
      inSync: "In Sync",
      needsSync: (m, e, r = 0) => [
        m > 0 ? `${m} missing` : "",
        e > 0 ? `${e} local-only` : "",
        r > 0 ? `${r} removed` : "",
      ].filter(Boolean).join(" · ") || "0 pending",
      formulae: "Formulae",
      casks: "Casks",
      taps: "Taps",
      outdated: "Outdated",
      saved: "Saved to Magpie Sync manifest.",
      savedLocal: "Saved local setting (this Mac only).",
      noBrew: "Homebrew not found on this machine.",
      autoInstall: "Auto-install missing",
      autoPush: "Auto-add new",
      autoAdded: (a, r = 0) => r > 0 && a > 0
        ? `Auto-synced local changes (+${a} / -${r}).`
        : r > 0
          ? `Auto-removed ${r} uninstalled package(s) from manifest.`
          : `Auto-added ${a} new package(s) to manifest.`,
      hint: "Open Brew Sync in the sidebar for full package management, services & schedule.",
    },
    zh: {
      title: "Brew 同步",
      refresh: "刷新",
      refreshing: "刷新中…",
      pull: (n) => `安装缺失 (${n})`,
      push: "合并 → 清单",
      upgrade: (n) => `更新 (${n})`,
      cancel: "取消",
      inSync: "已同步",
      needsSync: (m, e, r = 0) => [
        m > 0 ? `缺失 ${m}` : "",
        e > 0 ? `仅本机 ${e}` : "",
        r > 0 ? `待移除 ${r}` : "",
      ].filter(Boolean).join(" · ") || "待处理",
      formulae: "Formulae",
      casks: "Casks",
      taps: "Taps",
      outdated: "可更新",
      saved: "已保存到 Magpie 同步清单。",
      savedLocal: "已保存本机设置（仅对当前 Mac 生效）。",
      noBrew: "当前电脑未检测到 Homebrew。",
      autoInstall: "自动安装缺失包",
      autoPush: "新装自动入清单",
      autoAdded: (a, r = 0) => r > 0 && a > 0
        ? `已自动同步本机变更（+${a} / -${r}）。`
        : r > 0
          ? `已自动将本机卸载的 ${r} 个包移出同步清单。`
          : `已自动将 ${a} 个新安装包加入同步清单。`,
      hint: "完整包管理、后台服务与定时任务请打开左侧边栏「Brew 同步」页面。",
    },
    "zh-TW": {
      title: "Brew 同步",
      refresh: "重新整理",
      refreshing: "重新整理中…",
      pull: (n) => `安裝缺少 (${n})`,
      push: "合併 → 清單",
      upgrade: (n) => `更新 (${n})`,
      cancel: "取消",
      inSync: "已同步",
      needsSync: (m, e, r = 0) => [
        m > 0 ? `缺少 ${m}` : "",
        e > 0 ? `僅本機 ${e}` : "",
        r > 0 ? `待移除 ${r}` : "",
      ].filter(Boolean).join(" · ") || "待處理",
      formulae: "Formulae",
      casks: "Casks",
      taps: "Taps",
      outdated: "可更新",
      saved: "已儲存至 Magpie 同步清單。",
      savedLocal: "已儲存本機設定（僅對目前 Mac 生效）。",
      noBrew: "目前電腦未偵測到 Homebrew。",
      autoInstall: "自動安裝缺少套件",
      autoPush: "新裝自動入清單",
      autoAdded: (a, r = 0) => r > 0 && a > 0
        ? `已自動同步本機變更（+${a} / -${r}）。`
        : r > 0
          ? `已自動將本機解除安裝的 ${r} 個套件移出同步清單。`
          : `已自動將 ${a} 個新安裝套件加入同步清單。`,
      hint: "完整套件管理、背景服務與排程任務請開啟左側邊欄「Brew 同步」頁面。",
    },
    ja: {
      title: "Brew 同期",
      refresh: "更新",
      refreshing: "更新中…",
      pull: (n) => `未導入を導入 (${n})`,
      push: "マージ → マニフェスト",
      upgrade: (n) => `更新 (${n})`,
      cancel: "キャンセル",
      inSync: "同期済み",
      needsSync: (m, e, r = 0) => [
        m > 0 ? `未導入 ${m}` : "",
        e > 0 ? `ローカルのみ ${e}` : "",
        r > 0 ? `削除待ち ${r}` : "",
      ].filter(Boolean).join(" · ") || "保留中",
      formulae: "Formulae",
      casks: "Casks",
      taps: "Taps",
      outdated: "更新あり",
      saved: "Magpie 同期マニフェストに保存しました。",
      savedLocal: "ローカル設定を保存しました（この Mac のみ）。",
      noBrew: "この Mac に Homebrew が見つかりません。",
      autoInstall: "未導入を自動導入",
      autoPush: "新規導入を自動追加",
      autoAdded: (a, r = 0) => r > 0 && a > 0
        ? `ローカル変更を自動同期しました（+${a} / -${r}）。`
        : r > 0
          ? `ローカル削除 ${r} 件を自動でマニフェストから削除しました。`
          : `新規導入 ${a} 件を自動でマニフェストに追加しました。`,
      hint: "詳細な管理・サービス・スケジュールはサイドバーの「Brew 同期」ページを開いてください。",
    },
  }

  const resolveLang = (raw) => {
    const l = String(raw || "").toLowerCase()
    if (l.startsWith("zh-tw") || l.startsWith("zh-hk") || l.startsWith("zh-mo") || l.includes("hant")) return "zh-TW"
    if (l.startsWith("zh")) return "zh"
    if (l.startsWith("ja")) return "ja"
    return "en"
  }

  const L = () => I18N[resolveLang(state.lang)] || I18N.en

  function showErr(msg) {
    const el = $("pError")
    el.hidden = !msg
    el.textContent = msg || ""
    postSize()
  }

  function showToast(msg) {
    const el = $("pToast")
    clearTimeout(state.toastTimer)
    el.hidden = false
    el.textContent = msg
    postSize()
    state.toastTimer = setTimeout(() => { el.hidden = true; postSize() }, 3000)
  }

  function render() {
    const t = L()
    $("pTitle").textContent = t.title
    $("pRefresh").textContent = t.refresh
    $("pJobCancel").textContent = t.cancel
    $("pAutoInstallLabel").textContent = t.autoInstall
    $("pAutoPushLabel").textContent = t.autoPush
    if (state.options?.settings) {
      $("pAutoInstall").checked = state.options.settings.autoInstallMissing !== false
      $("pAutoPush").checked = state.options.settings.autoPushNew !== false
    }

    const inv = state.inventory
    const diff = state.diff
    if (!inv || !diff) return

    const env = inv.env || {}
    $("pHost").textContent = env.installed ? `${env.hostname} · Homebrew ${env.version || ""}` : (env.hostname || "macOS")
    $("pMeta").textContent = env.installed ? t.hint : t.noBrew

    const badge = $("pSyncBadge")
    const s = diff.summary
    const removedTotal = (s.removedCount || 0) + (s.removedRemotelyCount || 0)
    badge.className = "pill " + (s.inSync ? "ok" : "warn")
    badge.textContent = s.inSync ? t.inSync : t.needsSync(s.missingCount, s.extraCount, removedTotal)

    const pullBtn = $("pPull")
    const runnableMissing =
      (env.installed ? (diff.taps.missing.length + diff.formulae.missing.length + diff.casks.missing.length) : 0)
      + (inv.npm?.installed ? (diff.npm?.missing?.length || 0) : 0)
    pullBtn.hidden = runnableMissing === 0
    if (!pullBtn.hidden) pullBtn.textContent = t.pull(runnableMissing)

    const pushBtn = $("pPush")
    const manifestEmpty = (state.options?.manifest?.taps?.length || 0)
      + (state.options?.manifest?.formulae?.length || 0)
      + (state.options?.manifest?.casks?.length || 0)
      + (state.options?.manifest?.npm?.length || 0) === 0
    pushBtn.hidden = (!env.installed && !inv.npm?.installed) || (!manifestEmpty && s.extraCount === 0 && (s.removedCount || 0) === 0)
    if (!pushBtn.hidden) pushBtn.textContent = t.push

    const upBtn = $("pUpgrade")
    const outdated = inv.summary?.outdated || 0
    upBtn.hidden = (!env.installed && !inv.npm?.installed) || outdated === 0
    if (!upBtn.hidden) upBtn.textContent = t.upgrade(outdated)

    const stats = [
      [t.formulae, `${inv.summary?.leaves ?? 0} / ${inv.summary?.formulae ?? 0}`],
      [t.casks, String(inv.summary?.casks ?? 0)],
      ["npm (-g)", String(inv.summary?.npm ?? 0)],
      [t.outdated, String(outdated)],
    ]
    $("pStats").replaceChildren(...stats.map(([k, v]) => {
      const box = document.createElement("div")
      box.className = "panel-stat"
      box.innerHTML = `<span class="k"></span><strong class="v"></strong>`
      box.querySelector(".k").textContent = k
      box.querySelector(".v").textContent = v
      return box
    }))
    postSize()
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

  async function writeSyncedManifest(manifest) {
    const raw = await readOptions()
    const next = { ...(raw && typeof raw === "object" ? raw : {}), manifest }
    if (bridgeConnected) {
      await callParent("options.set", { options: next })
      return next
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    return next
  }

  async function maybeAutoPushNew() {
    const opts = state.options
    const diff = state.diff
    if (!opts?.settings?.autoPushNew || !diff || (!state.inventory?.env?.installed && !state.inventory?.npm?.installed)) return
    if (state.autoPushing || state.es || state.serverBusy) return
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
      const freshOpts = await readOptions()
      const { manifest } = await api("./api/manifest/build", {
        method: "POST",
        body: { options: freshOpts, mode: "sync" },
      })
      const next = await writeSyncedManifest(manifest)
      const data = await api("./api/diff", { method: "POST", body: { options: next, refresh: false } })
      state.inventory = data.inventory
      state.diff = data.diff
      state.options = data.options
      state.serverBusy = Boolean(data.busy)
      render()
      showToast(L().autoAdded(extraCount, removedCount))
    } catch {
    } finally {
      state.autoPushing = false
      if (state.pendingInventoryRefresh && !state.es) {
        state.pendingInventoryRefresh = false
        state.lastAutoPushKey = ""
        load(true)
      }
    }
  }

  function reloadForNewUi(ver) {
    try {
      const nextUrl = new URL(window.location.href)
      nextUrl.searchParams.set("v", ver)
      nextUrl.searchParams.set("_r", String(Date.now()))
      window.location.replace(nextUrl.toString())
    } catch {
      window.location.reload()
    }
  }

  async function load(refresh = false) {
    showErr("")
    try {
      const opts = await readOptions()
      const data = await api("./api/diff", { method: "POST", body: { options: opts, refresh } })
      if (data.uiVersion) {
        if (state.uiVersion && state.uiVersion !== data.uiVersion) {
          reloadForNewUi(data.uiVersion)
          return
        }
        state.uiVersion = data.uiVersion
      }
      state.inventory = data.inventory
      state.diff = data.diff
      state.options = data.options
      state.serverBusy = Boolean(data.busy)
      render()
      await maybeAutoPushNew()
    } catch (err) {
      showErr(String(err?.message || err))
    }
  }

  function watchJob(job) {
    clearTimeout(state.jobCloseTimer)
    state.jobCloseTimer = null
    if (state.es) { state.es.close(); state.es = null }
    state.activeJobId = job.id
    $("pJob").hidden = false
    $("pJobLog").textContent = ""
    const updateHead = (j) => {
      $("pJobText").textContent = j.currentStep ? `${j.title} · ${j.currentStep}` : j.title
      const running = j.status === "queued" || j.status === "running"
      $("pJobDot").className = "dot" + (j.status === "succeeded" ? " ok" : j.status === "failed" || j.status === "cancelled" ? " err" : "")
      $("pJobCancel").hidden = !running
      postSize()
    }
    updateHead(job)

    const es = new EventSource(`./api/jobs/${job.id}/stream`)
    state.es = es
    const addLine = (e) => {
      const pre = $("pJobLog")
      pre.textContent += `${e.line}\n`
      pre.scrollTop = pre.scrollHeight
      postSize()
    }
    es.addEventListener("init", (ev) => {
      const j = JSON.parse(ev.data)
      $("pJobLog").textContent = ""
      for (const e of j.logs || []) addLine(e)
      updateHead(j)
    })
    es.addEventListener("status", (ev) => updateHead(JSON.parse(ev.data)))
    es.addEventListener("log", (ev) => addLine(JSON.parse(ev.data)))
    const finishPanelJob = async (doneJob) => {
      await load(true)
      if (doneJob?.status === "succeeded") {
        clearTimeout(state.jobCloseTimer)
        state.jobCloseTimer = setTimeout(() => {
          state.jobCloseTimer = null
          if (!state.es) {
            $("pJob").hidden = true
            postSize()
          }
        }, 1200)
      }
    }
    let finished = false
    es.addEventListener("done", (ev) => {
      if (finished) return
      finished = true
      const doneJob = JSON.parse(ev.data)
      updateHead(doneJob)
      es.close()
      state.es = null
      finishPanelJob(doneJob)
    })
    es.onerror = async () => {
      es.close()
      state.es = null
      if (finished) return
      try {
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 1000))
          const cur = await api(`./api/jobs/${job.id}`, { retries: 2 })
          updateHead(cur)
          $("pJobLog").textContent = ""
          for (const e of cur.logs || []) addLine(e)
          if (cur.status === "succeeded" || cur.status === "failed" || cur.status === "cancelled") {
            finished = true
            await finishPanelJob(cur)
            return
          }
        }
      } catch {}
      finished = true
      await finishPanelJob(null)
    }
  }

  $("pRefresh").onclick = async () => {
    const btn = $("pRefresh")
    btn.disabled = true
    btn.textContent = L().refreshing
    try {
      const health = await api(`./api/health?t=${Date.now()}`, { retries: 1 }).catch(() => null)
      if (health?.uiVersion && state.uiVersion && health.uiVersion !== state.uiVersion) {
        reloadForNewUi(health.uiVersion)
        return
      }
      await load(true)
    } finally {
      btn.disabled = false
      btn.textContent = L().refresh
    }
  }
  $("pPull").onclick = async () => {
    const d = state.diff
    if (!d) return
    const hasBrew = Boolean(state.inventory?.env?.installed)
    const hasNpm = Boolean(state.inventory?.npm?.installed)
    try {
      const { job } = await api("./api/sync/apply", {
        method: "POST",
        body: {
          taps: hasBrew ? d.taps.missing : [],
          formulae: hasBrew ? d.formulae.missing : [],
          casks: hasBrew ? d.casks.missing : [],
          npm: hasNpm ? (d.npm?.missing || []) : [],
        },
      })
      watchJob(job)
    } catch (err) {
      showErr(String(err?.message || err))
    }
  }
  $("pPush").onclick = async () => {
    const btn = $("pPush")
    btn.disabled = true
    try {
      const freshOpts = await readOptions()
      const { manifest } = await api("./api/manifest/build", {
        method: "POST",
        body: { options: freshOpts, mode: "sync" },
      })
      await writeSyncedManifest(manifest)
      showToast(L().saved)
      await load(false)
    } catch (err) {
      showErr(String(err?.message || err))
    } finally {
      btn.disabled = false
    }
  }
  $("pUpgrade").onclick = async () => {
    try {
      const { job } = await api("./api/upgrade", { method: "POST", body: { all: true } })
      watchJob(job)
    } catch (err) {
      showErr(String(err?.message || err))
    }
  }
  $("pJobCancel").onclick = () => {
    if (state.activeJobId) api(`./api/jobs/${state.activeJobId}/cancel`, { method: "POST" }).catch(() => {})
  }
  $("pAutoInstall").addEventListener("change", async () => {
    if (!state.options) return
    const settings = { ...state.options.settings, autoInstallMissing: $("pAutoInstall").checked }
    await api("./api/prefs", { method: "POST", body: { settings } })
    showToast(L().savedLocal)
    await load(false)
    if (settings.autoInstallMissing) {
      const freshOpts = await readOptions()
      const res = await api("./api/autosync/check", { method: "POST", body: { options: freshOpts, manual: true } }).catch(() => null)
      if (res?.triggered && res.job) watchJob(res.job)
    }
  })
  $("pAutoPush").addEventListener("change", async () => {
    if (!state.options) return
    const settings = { ...state.options.settings, autoPushNew: $("pAutoPush").checked }
    state.lastAutoPushKey = ""
    await api("./api/prefs", { method: "POST", body: { settings } })
    showToast(L().savedLocal)
    await load(false)
  })

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(postSize).observe($("panelRoot"))
  }

  ;(async () => {
    if (inIframe) {
      try {
        const info = await callParent("hello")
        bridgeConnected = true
        applyTheme(info)
      } catch {}
    }
    await load(false)
    try {
      const { jobs } = await api("./api/jobs")
      const active = (jobs || []).find((j) => j.status === "running" || j.status === "queued")
      if (active) watchJob(active)
    } catch {}
    let hasConnectedEvents = false
    let sseRetries = 0
    async function attachActiveJobIfAny() {
      if (state.es) return
      try {
        const { jobs } = await api("./api/jobs")
        const active = (jobs || []).find((j) => j.status === "running" || j.status === "queued")
        if (active) watchJob(active)
      } catch {}
    }
    function connectEvents() {
      let es
      try {
        es = new EventSource("./api/events")
      } catch {
        return
      }
      es.addEventListener("ready", (ev) => {
        const isReconnect = hasConnectedEvents
        hasConnectedEvents = true
        sseRetries = 0
        try {
          const info = JSON.parse(ev.data)
          if (info?.uiVersion && state.uiVersion && info.uiVersion !== state.uiVersion) {
            reloadForNewUi(info.uiVersion)
            return
          }
        } catch {}
        if (isReconnect && !state.es) {
          if (state.autoPushing) {
            state.pendingInventoryRefresh = true
          } else {
            state.lastAutoPushKey = ""
            load(true).then(() => attachActiveJobIfAny())
          }
        }
      })
      es.addEventListener("job-active", (ev) => {
        try {
          const job = JSON.parse(ev.data)
          if (job?.id && (!state.es || state.activeJobId !== job.id)) {
            watchJob(job)
          }
        } catch {}
      })
      es.addEventListener("job-done", () => {
        if (state.es) return
        if (state.autoPushing) {
          state.pendingInventoryRefresh = true
          return
        }
        load(true)
      })
      es.addEventListener("inventory-changed", () => {
        if (state.es) return
        if (state.autoPushing) {
          state.pendingInventoryRefresh = true
          return
        }
        state.lastAutoPushKey = ""
        load(true)
      })
      es.onerror = () => {
        es.close()
        const delay = sseRetries === 0 ? 800 : 3000
        sseRetries++
        setTimeout(connectEvents, delay)
      }
    }
    connectEvents()

    document.addEventListener("visibilitychange", async () => {
      if (document.hidden || state.es || state.autoPushing) return
      try {
        const fresh = await readOptions()
        const prevUpdated = state.options?.manifest?.updatedAt || ""
        const nextUpdated = fresh?.manifest?.updatedAt || ""
        const prevIgnore = JSON.stringify(state.options?.ignore || {})
        const nextIgnore = JSON.stringify(fresh?.ignore || {})
        if (nextUpdated !== prevUpdated || nextIgnore !== prevIgnore) {
          await load(false)
        }
      } catch {}
    })
  })()
})()
