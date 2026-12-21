# CLAUDE.md

## Overview

`magpie-plugin-brew` is a zero-dependency ESM plugin for [Magpie](https://usemagpie.ai) that provides macOS Homebrew (`tap`, `formula`, `cask`) package management, multi-Mac sync via Magpie's built-in encrypted Sync (`plugins.json` options), and MCP tools (`/mcp/magpie/tools`). Runs on Bun (Magpie's plugin host) and Node.js 20+ (tests/dev).

## Architecture

- `package.json` — Magpie manifest (`magpie.page`, `magpie.page.service`, `magpie.panels`, `magpie.summary`, `magpie.options`).
- `index.mjs` — Plugin entrypoint. Starts the loopback HTTP service and returns `{ tool: { ... } }` MCP hooks.
- `lib/sync.mjs` — Pure manifest normalization, diff, merge/replace, ignore handling, and Brewfile parse/format.
- `lib/brew.mjs` — Homebrew CLI discovery (`/opt/homebrew/bin/brew`, `/usr/local/bin/brew`, `PATH`), `brew info --json=v2 --installed` parsing, search, and package/tap name validation.
- `lib/jobs.mjs` — Serialized `brew` job queue with SSE log streaming and `SIGTERM` cancellation.
- `lib/server.mjs` — Loopback-only (`127.0.0.1`) HTTP server for UI static assets, JSON APIs, and SSE job streams.
- `page/index.html` + `page/boot.js` — Magpie sandboxed entry shell for the sidebar page (`magpie.page`); redirects to `magpie.service` (in `magpie web`) or `http://127.0.0.1:<port>/`.
- `page/panel.html` + `page/panel-boot.js` — Magpie sandboxed entry shell for the `settings` panel slot (`magpie.panels`).
- `page/ui.html`, `page/ui.css`, `page/ui.js` — Full Brew Sync & package manager UI.
- `page/panel-ui.html`, `page/panel-ui.js` — Compact auto-sizing panel UI (`postMessage` `size` event).
- `test/*.test.mjs` — Unit, HTTP/SSE integration, and Magpie contract tests (`node:test`).

## Magpie Plugin Invariants (Do Not Break)

1. **Single exported function in `index.mjs`**: Magpie treats every exported function in a plugin module as a plugin factory. Keep helpers in `lib/*` and export only `BrewSync`.
2. **Page plugin classification**: Keep `"magpie-page"` in `package.json` `keywords` so Magpie lists this as a Page plugin rather than a Provider.
3. **Strict sandbox CSP on entry HTML**: `page/index.html` and `page/panel.html` must have zero inline `<script>` tags and load `_magpie/bridge.js`.
4. **macOS Wails WebView framing**: All HTML served by `lib/server.mjs` (`/`, `/panel.html`) must set `Content-Security-Policy: frame-ancestors * wails:`.
5. **Sandboxed iframe CORS (`Origin: null`)**: Inside Magpie's `sandbox="allow-scripts"` iframe, `fetch`/`EventSource` sends `Origin: null`. `lib/server.mjs` must handle `OPTIONS` preflight and emit CORS headers for `Origin: null` and loopback origins only, while rejecting non-loopback `Host` headers.
6. **Options sync & host restart**: Synced manifest state lives in `magpie.options` (max 1 MiB compact JSON). Calling `options.set` or updating restarts Magpie's Bun host while the old host drains; NEVER `await` port binding inside `BrewSync` load—use `startListeningInBackground` (unref'd retry on `EADDRINUSE`) so the new host finishes loading, Magpie stops the old host, and the new host takes over the port cleanly.
7. **Tap vs package diffing**: `computeDiff` matches tap-qualified formulae/casks by `shortName` (`matchShort: true`), but **never** taps (`matchShort: false`), since distinct taps commonly end in `/tap`.
8. **4-language i18n**: Keep `en`, `zh`, `zh-TW`, and `ja` in sync across `package.json` (`magpie.summary`, `titles`), `README*.md`, `page/ui.js`, `page/panel-ui.js`, `page/boot.js`, and `page/panel-boot.js`.
9. **No native modal dialogs**: Never call `window.confirm`, `window.alert`, or `window.prompt` in `page/*.js`—Magpie's `sandbox="allow-scripts"` iframe omits `allow-modals` and silently returns `false`. Use the in-page `#confirmModal` dialog instead.
10. **Bump `package.json` version on every release commit**: Every commit pushed to `main` that changes plugin code or UI MUST bump `"version"` in `package.json` (SemVer: `x.y.z` — patch for fixes/tweaks, minor for new features, major for breaking changes) so the UI header badge (`vX.Y.Z`) and Magpie's plugin list always clearly reflect the latest installed version. Sync updates to Magpie via `git push` + `magpie plugin update` (never manually copy files into `~/.config/magpie/plugins/node_modules/`).
11. **Per-Mac local preferences & Windows no-op**: Keep local switches (`settings`, `schedule`) in `~/.cache/magpie-plugin-brew/local-prefs.json` via `/api/prefs` (never sync them across Macs via `options.set`; only `manifest` and `ignore` sync). Stay completely inactive on Windows (`process.platform === "win32"` returns `{}`).

## Commands

```sh
npm test                                                       # Run all node:test suites
npm run dev                                                    # Standalone preview on http://127.0.0.1:3488
magpie plugin add /path/to/magpie-plugin-brew                  # Local install into Magpie
magpie plugin add github:knowzhou/magpie-plugin-brew#main      # GitHub install (tracks main)
```
