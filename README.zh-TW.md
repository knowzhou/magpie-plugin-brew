# magpie-plugin-brew

[English](README.md) | [简体中文](README.zh-CN.md) | **繁體中文** | [日本語](README.ja.md)

[Magpie](https://usemagpie.ai) 的 Homebrew（含 Cask 與 Tap）套件管理與多台 Mac 同步外掛。

安裝了 Magpie 的多台 macOS 電腦可透過此外掛，直接使用 **Magpie 內建的加密同步**（GitHub / WebDAV / S3 / Azure / Google Drive），在多台 Mac 之間同步 Homebrew `taps`、`formulae` 與 `casks`，並在 Magpie 視窗內（獨立側邊欄完整頁面 + 設定頁內嵌摘要面板）視覺化管理、搜尋、安裝、更新與解除安裝套件；同時自動向連線至 Magpie 的 AI Agent 提供 Homebrew MCP 工具。

## 功能特色

- **多台 Mac 同步（基於 Magpie Sync）**：
  - 將同步清單儲存在外掛的 `options`（`plugins.json`）中，隨 Magpie 內建同步自動加密同步至所有 Mac，無需額外架設伺服器或建立獨立儲存庫。
  - **智慧 Diff 比較**：清楚區分「本機缺少待安裝」「僅本機存在」「已同步」「已忽略」四種狀態。
  - **合併 / 覆蓋雙模式**：支援將本機套件「合併」至清單（保留其他 Mac 的套件），亦支援以本機清單覆蓋。
  - **選擇性安裝**：可勾選部分缺少的套件安裝，或一鍵補齊所有缺少的 Tap、Formula 與 Cask。
  - **僅同步 Leaves**：預設僅同步使用者明確安裝的頂層 Formula（`brew leaves --installed-on-request`），避免將大量底層相依套件寫入清單。
  - **忽略清單**：可針對特定裝置獨有的套件設定忽略，互不干擾。
- **本機 Homebrew 套件管理**：
  - 瀏覽已安裝的 Formulae、Casks、Taps 與可更新（Outdated）清單。
  - 線上搜尋 Homebrew Formula 與 Cask 並一鍵安裝。
  - 單一更新 / 一鍵全部更新 / 執行 `brew update` / 解除安裝，所有任務皆透過序列佇列執行，支援 **SSE 即時日誌串流** 與隨時取消。
- **完整頁面 + 內嵌面板雙檢視**：
  - **側邊欄完整頁面（`magpie.page`）**：位於左側邊欄 **外掛 → Brew 同步**，提供完整同步、套件管理、搜尋與 Brewfile 功能。
  - **設定頁摘要面板（`magpie.panels`）**：內嵌於 **設定 → 外掛**，即時檢視同步狀態並一鍵安裝缺少項目、合併清單或更新。
- **Brewfile 匯入與匯出**：支援匯出標準 `Brewfile`，亦可貼上既有 `Brewfile` 匯入至 Magpie 同步清單。
- **AI Agent MCP 工具**：自動於 `/mcp/magpie/tools` 註冊 `magpie-plugin-brew_status`、`list`、`search`、`diff`、`install`、`uninstall`、`upgrade`、`sync`。
- **原生體驗**：自動跟隨 Magpie 淺色/深色主題、桌布透明質感與多語系切換（简体中文 / 繁體中文 / English / 日本語），相容 Magpie 桌面應用程式與 `magpie web`。

## 安裝

### 從 GitHub 安裝

```sh
magpie plugin add github:knowzhou/magpie-plugin-brew#main
```

### 從本機資料夾安裝

```sh
magpie plugin add /path/to/magpie-plugin-brew
```

安裝完成後，可於 Magpie 左側邊欄 **外掛 → Brew 同步** 開啟完整頁面，或在 **設定 → 外掛** 檢視內嵌摘要面板。

## 多台 Mac 同步流程

1. 確認多台 Mac 皆已在 Magpie 中開啟 **設定 → 同步與備份**（GitHub / WebDAV / S3 / Azure / Google Drive 皆可）。
2. 在 **Mac A** 開啟 **Brew 同步 → 同步**，點擊 **合併本機 → 清單**（或 **以本機覆蓋清單**），儲存後 Magpie 會自動加密同步至雲端。
3. 在 **Mac B** 上，待 Magpie 同步完成後會自動安裝此外掛並取得最新同步清單；開啟 **Brew 同步** 即可看到本機缺少的 Taps / Formulae / Casks，點擊 **一鍵安裝缺少套件** 即可完成同步。

## 設定選項（Options）

可於 Magpie 的 **外掛 → Brew Sync → 選項** 或命令列 `magpie plugin options` 檢視/修改：

```json
{
  "port": 3488,
  "manifest": {
    "version": 1,
    "updatedAt": "",
    "updatedBy": "",
    "taps": [],
    "formulae": [],
    "casks": []
  },
  "ignore": {
    "taps": [],
    "formulae": [],
    "casks": []
  },
  "settings": {
    "leavesOnly": true,
    "includeTaps": true,
    "includeFormulae": true,
    "includeCasks": true
  }
}
```

## 開發與測試

零外部執行期相依，相容 Bun（Magpie 外掛宿主）與 Node.js（v20+）：

```sh
# 執行單元與整合測試
npm test

# 獨立啟動本機預覽服務（http://127.0.0.1:3488）
npm run dev
```

## License

MIT
