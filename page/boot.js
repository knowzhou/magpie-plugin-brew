// Magpie sandboxed entry shell:
// Connects to _magpie/bridge.js, resolves the local service URL (proxied magpie.service
// in `magpie web`, or http://127.0.0.1:<port>/ in the desktop app), and navigates to it.
(async () => {
  const statusEl = document.getElementById("status")
  try {
    const info = await magpie.ready
    if (info?.lang && String(info.lang).startsWith("zh")) {
      statusEl.textContent = "正在连接 Brew 同步服务…"
    }
    if (magpie.service) {
      window.location.replace(magpie.service)
      return
    }
    let port = 3488
    try {
      const opts = await magpie.options.get()
      const p = Number(opts?.port)
      if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p
    } catch {}
    window.location.replace(`http://127.0.0.1:${port}/`)
  } catch (err) {
    statusEl.textContent = `Failed to start Brew Sync: ${err?.message || err}`
  }
})()
