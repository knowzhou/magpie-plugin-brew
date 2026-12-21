import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as pluginModule from "../index.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")

test("package.json matches Magpie page + service plugin contract", async () => {
  const pkg = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"))
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "./index.mjs")
  assert.ok(pkg.keywords.includes("magpie-page"), "must include magpie-page keyword so Magpie lists it as a Page plugin")
  assert.equal(pkg.magpie?.page?.file, "page/index.html")
  assert.equal(pkg.magpie?.page?.icon, "page/icon.svg")
  assert.equal(typeof pkg.magpie?.page?.service?.port, "number")
  assert.equal(pkg.magpie?.page?.service?.option, "port")

  // Ensure entry page HTML exists and contains no inline scripts (CSP compliance)
  const html = await readFile(path.join(ROOT, pkg.magpie.page.file), "utf8")
  assert.match(html, /_magpie\/bridge\.js/)
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i)

  // Ensure settings panel is declared and its HTML has no inline scripts
  assert.ok(Array.isArray(pkg.magpie?.panels) && pkg.magpie.panels.length === 1)
  assert.equal(pkg.magpie.panels[0].slot, "settings")
  const panelHtml = await readFile(path.join(ROOT, pkg.magpie.panels[0].file), "utf8")
  assert.match(panelHtml, /_magpie\/bridge\.js/)
  assert.doesNotMatch(panelHtml, /<script(?![^>]*\bsrc=)[^>]*>/i)

  // Ensure 4-language README files, summary, and UI locale tables exist (en, zh, zh-TW, ja)
  for (const locale of ["en", "zh", "zh-TW", "ja"]) {
    assert.ok(pkg.magpie?.summary?.[locale], `missing magpie.summary.${locale}`)
  }
  for (const readme of ["README.md", "README.zh-CN.md", "README.zh-TW.md", "README.ja.md"]) {
    const content = await readFile(path.join(ROOT, readme), "utf8")
    assert.ok(content.length > 100, `${readme} should not be empty`)
  }
  for (const uiFile of ["page/ui.js", "page/panel-ui.js"]) {
    const src = await readFile(path.join(ROOT, uiFile), "utf8")
    assert.match(src, /"zh-TW":/)
    assert.match(src, /\bja:\s*\{/)
    assert.doesNotMatch(src, /window\.(confirm|alert|prompt)\s*\(/, `${uiFile} must not call window.confirm/alert/prompt (blocked by sandbox="allow-scripts")`)
  }
})

test("index.mjs exports exactly one plugin factory and registers valid MCP tools", async (t) => {
  const exportedFns = Object.entries(pluginModule).filter(([, v]) => typeof v === "function")
  assert.equal(exportedFns.length, 1, "Magpie treats every exported function as a plugin; export only one")
  assert.equal(exportedFns[0][0], "BrewSync")

  const hooks = await pluginModule.BrewSync({}, { port: 43488 })
  t.after(() => process.emit("SIGTERM"))
  assert.ok(hooks && typeof hooks.tool === "object")

  const expectedTools = ["status", "list", "search", "diff", "install", "uninstall", "upgrade", "sync", "schedule", "services", "doctor", "config"]
  for (const name of expectedTools) {
    const tool = hooks.tool[name]
    assert.ok(tool, `missing tool: ${name}`)
    assert.equal(typeof tool.description, "string")
    assert.equal(tool.args?.type, "object")
    assert.equal(typeof tool.execute, "function")
  }
})

test("BrewSync stays completely inactive on Windows (win32)", async () => {
  const origDesc = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { value: "win32", configurable: true })
  try {
    const hooks = await pluginModule.BrewSync({}, { port: 43489 })
    assert.deepEqual(hooks, {})
  } finally {
    Object.defineProperty(process, "platform", origDesc)
  }
})
