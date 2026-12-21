// Magpie sandboxed entry shell:
// Connects to _magpie/bridge.js, resolves the local service URL (proxied magpie.service
// in `magpie web`, or http://127.0.0.1:<port>/ in the desktop app), and navigates to it.
(async () => {
  const statusEl = document.getElementById("status")
  try {
    const info = await magpie.ready
    const lang = String(info?.lang || "").toLowerCase()
    const isHant = lang.startsWith("zh-tw") || lang.startsWith("zh-hk") || lang.startsWith("zh-mo") || lang.includes("hant")
    const isZh = !isHant && lang.startsWith("zh")
    const isJa = lang.startsWith("ja")
    if (/win/i.test(navigator.platform || navigator.userAgent || "")) {
      statusEl.textContent = isHant
        ? "Brew 同步僅支援 macOS，在 Windows 上不會生效。"
        : isZh
          ? "Brew 同步仅支持 macOS，在 Windows 上不会生效。"
          : isJa
            ? "Brew 同期は macOS 専用のため、Windows では無効です。"
            : "Brew Sync is macOS-only and disabled on Windows."
      return
    }
    if (isHant) {
      statusEl.textContent = "正在連線 Brew 同步服務…"
    } else if (isZh) {
      statusEl.textContent = "正在连接 Brew 同步服务…"
    } else if (isJa) {
      statusEl.textContent = "Brew 同期サービスに接続中…"
    }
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
      window.location.replace(bust(magpie.service))
      return
    }
    let port = 3488
    try {
      const opts = await magpie.options.get()
      const p = Number(opts?.port)
      if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p
    } catch {}
    window.location.replace(bust(`http://127.0.0.1:${port}/`))
  } catch (err) {
    statusEl.textContent = `Failed to start Brew Sync: ${err?.message || err}`
  }
})()
