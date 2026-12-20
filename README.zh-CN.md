# magpie-plugin-brew

[English](README.md) | **简体中文** | [繁體中文](README.zh-TW.md) | [日本語](README.ja.md)

[Magpie](https://usemagpie.ai) 的 Homebrew（含 Cask 与 Tap）包管理与多 Mac 同步插件。

安装了 Magpie 的多台 macOS 电脑可以借助本插件，直接通过 **Magpie 内置的加密同步**（GitHub / WebDAV / S3 / Azure / Google Drive），在多台 Mac 之间同步 Homebrew `taps`、`formulae` 与 `casks`，并在 Magpie 窗口内（独立侧边栏完整页面 + 设置页内嵌摘要面板）可视化管理、搜索、安装、更新和卸载包；同时自动向接入 Magpie 的 AI Agent 提供 Homebrew MCP 工具。

## 功能特性

- **多 Mac 同步（基于 Magpie Sync）**：
  - 将同步清单保存在插件的 `options`（`plugins.json`）中，随 Magpie 内置同步自动加密同步到你的所有 Mac，无需额外配置外部服务器或仓库。
  - **智能 Diff 对比**：清晰展示「本机缺失待安装」「仅本机存在」「已同步」「已忽略」四类状态。
  - **合并 / 覆盖双模式**：支持将本机包「合并」进清单（保留其他 Mac 的包），也支持用本机覆盖清单。
  - **选择性安装**：支持勾选部分缺失包安装，或一键补齐所有缺失的 Tap、Formula 和 Cask。
  - **仅同步 Leaves**：默认仅同步用户显式安装的顶层 Formula（`brew leaves --installed-on-request`），避免把上百个底层依赖写入清单。
  - **忽略列表**：可为特定机器独有的包添加忽略，互不干扰。
- **本地 Homebrew 包管理**：
  - 浏览已安装的 Formulae、Casks、Taps 及可更新（Outdated）列表。
  - 在线搜索 Homebrew Formula 与 Cask 并一键安装。
  - 单个更新 / 一键全部更新 / 执行 `brew update` / 卸载，所有操作通过串行任务队列执行并支持 **SSE 实时日志流** 与随时取消。
- **完整页面 + 内嵌面板双视图**：
  - **侧边栏完整页面（`magpie.page`）**：位于左侧边栏 **插件 → Brew 同步**，提供完整同步、包管理、搜索与 Brewfile 功能。
  - **设置页摘要面板（`magpie.panels`）**：内嵌在 **设置 → 插件**，实时查看同步状态并一键安装缺失/合并/更新。
- **Brewfile 导入导出**：支持导出标准 `Brewfile`，也支持粘贴已有 `Brewfile` 导入到 Magpie 同步清单。
- **AI Agent MCP 工具**：自动在 `/mcp/magpie/tools` 注册 `magpie-plugin-brew_status`、`list`、`search`、`diff`、`install`、`uninstall`、`upgrade`、`sync`。
- **原生体验**：自动跟随 Magpie 浅色/深色主题、壁纸透明质感与多语言切换（简体中文 / 繁體中文 / English / 日本語），兼容 Magpie 桌面客户端和 `magpie web`。

## 安装

### 从 GitHub 安装

```sh
magpie plugin add github:knowzhou/magpie-plugin-brew#main
```

### 本地文件夹安装

```sh
magpie plugin add /path/to/magpie-plugin-brew
```

安装完成后，可在 Magpie 左侧边栏 **插件 → Brew 同步** 打开完整页面，或在 **设置 → 插件** 查看内嵌摘要面板。

## 多台 Mac 同步流程

1. 确保多台 Mac 都在 Magpie 中开启了 **设置 → 同步与备份**（GitHub / WebDAV / S3 / Azure / Google Drive 均可）。
2. 在 **Mac A** 上打开 **Brew 同步 → 同步**，点击 **合并本机 → 清单**（或 **用本机覆盖清单**），保存后 Magpie 会自动加密同步到云端。
3. 在 **Mac B** 上，Magpie 同步完成后会自动安装本插件并拉取最新同步清单；打开 **Brew 同步** 即可看到本机缺失的 Taps / Formulae / Casks，点击 **一键安装缺失包** 即可完成同步。

## 配置项（Options）

可在 Magpie 的 **插件 → Brew Sync → 选项** 或命令行 `magpie plugin options` 中查看/修改：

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

## 开发与测试

零外部运行时依赖，兼容 Bun（Magpie 插件宿主）与 Node.js（v20+）：

```sh
# 运行单元测试与集成测试
npm test

# 独立启动本地预览服务（http://127.0.0.1:3488）
npm run dev
```

## License

MIT
