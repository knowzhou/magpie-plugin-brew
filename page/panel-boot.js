// Magpie panel slot bootstrapper (Settings -> Plugins).
// Reports an initial height, reads the configured service port, and navigates to the compact panel UI.
(async () => {
  const statusEl = document.getElementById("status")
  try {
    const info = await magpie.ready
    if (/win/i.test(navigator.platform || navigator.userAgent || "")) {
      statusEl.textContent = ""
      window.parent?.postMessage({ magpie: 1, method: "size", params: { height: 0 } }, "*")
      return
    }
    const lang = String(info?.lang || "").toLowerCase()
    if (lang.startsWith("zh-tw") || lang.startsWith("zh-hk") || lang.startsWith("zh-mo") || lang.includes("hant")) {
      statusEl.textContent = "正在連線 Brew 同步服務…"
    } else if (lang.startsWith("zh")) {
      statusEl.textContent = "正在连接 Brew 同步服务…"
    } else if (lang.startsWith("ja")) {
      statusEl.textContent = "Brew 同期サービスに接続中…"
    }
    window.parent?.postMessage({ magpie: 1, method: "size", params: { height: 120 } }, "*")
    const bust = (raw) => {
      try {
        const u = new URL(raw, window.location.href)
        u.searchParams.set("_t", String(Date.now()))
        return u.toString()
      } catch {
        return raw
      }
    }
    if (magpie.service) {
      const base = String(magpie.service).replace(/\/?$/, "/")
      window.location.replace(bust(new URL("panel.html", base).toString()))
      return
    }
    let port = 3488
    try {
      const opts = await magpie.options.get()
      const p = Number(opts?.port)
      if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p
    } catch {}
    window.location.replace(bust(`http://127.0.0.1:${port}/panel.html`))
  } catch (err) {
    statusEl.textContent = `Brew Sync panel failed: ${err?.message || err}`
  }
})()
