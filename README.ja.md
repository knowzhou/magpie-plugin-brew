# magpie-plugin-brew

[English](README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | **日本語**

[Magpie](https://usemagpie.ai) 向けの Homebrew（Formula・Cask・Tap 対応）パッケージ管理および複数 Mac 間同期プラグインです。

Magpie を導入した複数の macOS マシン間で、**Magpie 組み込みの暗号化同期**（GitHub / WebDAV / S3 / Azure / Google Drive）を利用して Homebrew の `taps`・`formulae`・`casks` を簡単に同期できます。Magpie ウィンドウ内（サイドバーのフルページ + 設定画面内のコンパクトパネル）での管理に加え、接続された AI エージェント向けに Homebrew MCP ツールも提供します。

## 主な機能

- **複数 Mac 間の同期（Magpie Sync 連携）**：
  - 同期マニフェストをプラグインの `options`（`plugins.json`）に保存し、Magpie の暗号化同期で自動的にすべての Mac へ同期します。外部サーバーや別リポジトリの構築は不要です。
  - **スマート Diff 表示**：「この Mac に未インストール」「この Mac のみに存在」「同期済み」「無視」の 4 区分で差分を明確に表示します。
  - **マージ / 上書きモード**：他 Mac のパッケージを残したままローカルをマージするモードと、この Mac の状態で上書きするモードを選べます。
  - **選択インストール**：未インストール項目をチェックして個別インストール、または Tap・Formula・Cask をワンクリックで一括インストールできます。
  - **Leaves のみ同期**：デフォルトで明示的にインストールしたトップレベル Formula（`brew leaves --installed-on-request`）のみを同期対象とし、大量の依存パッケージの混入を防ぎます。
  - **無視リスト**：特定の Mac 専用パッケージを同期対象から除外できます。
- **ローカル Homebrew パッケージ管理**：
  - インストール済みの Formula・Cask・Tap・更新可能（Outdated）パッケージをフィルタ検索しながら一覧表示。
  - Homebrew の Formula / Cask を検索してそのままインストール。
  - 個別アップグレード・一括アップグレード・`brew update`・アンインストールを直列ジョブキューで安全に実行し、**SSE リアルタイムログ** とキャンセルに対応。
- **フルページ + 設定内パネルの 2 ビュー**：
  - **サイドバーページ（`magpie.page`）**：サイドバーの **プラグイン → Brew 同期** から全機能を利用可能。
  - **設定パネル（`magpie.panels`）**：**設定 → プラグイン** 内に埋め込まれたコンパクトパネルから同期状態の確認とワンクリック同期が可能。
- **Brewfile のインポート / エクスポート**：同期マニフェストまたはこの Mac の一覧を標準 `Brewfile` 形式で出力でき、既存の `Brewfile` を貼り付けてマニフェストへ取り込むこともできます。
- **AI エージェント向け MCP ツール**：`/mcp/magpie/tools` に `magpie-plugin-brew_status`・`list`・`search`・`diff`・`install`・`uninstall`・`upgrade`・`sync` を自動登録。
- **ネイティブな Magpie 体験**：ライト/ダークテーマ、壁紙の透過表現、多言語（日本語 / English / 简体中文 / 繁體中文）に自動追従し、デスクトップアプリと `magpie web` の両方で動作します。

## インストール

### GitHub からインストール

```sh
magpie plugin add github:knowzhou/magpie-plugin-brew#main
```

### ローカルフォルダからインストール

```sh
magpie plugin add /path/to/magpie-plugin-brew
```

インストール後、サイドバーの **プラグイン → Brew 同期** からフルページを開くか、**設定 → プラグイン** のコンパクトパネルを確認してください。

## 複数 Mac での同期手順

1. 各 Mac の Magpie で **設定 → 同期とバックアップ** を同じ同期先（GitHub / WebDAV / S3 / Azure / Google Drive）で有効にします。
2. **Mac A** で **Brew 同期 → 同期** タブを開き、**ローカルをマニフェストへマージ**（または **マニフェストを上書き**）をクリックします。保存すると Magpie が自動で暗号化同期します。
3. **Mac B** で同期が完了するとプラグインと最新マニフェストが反映されます。**Brew 同期 → 同期** を開いて未インストールの Tap / Formula / Cask を確認し、**未インストールを一括導入** をクリックするだけで同期完了です。

## オプション（Options）

Magpie の **プラグイン → Brew Sync → オプション** または `magpie plugin options` から変更できます：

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

## 開発とテスト

外部ランタイム依存なし。Bun（Magpie プラグインホスト）および Node.js（v20+）で動作します：

```sh
# ユニットテスト・統合テストを実行
npm test

# ローカルプレビューサーバーを起動（http://127.0.0.1:3488）
npm run dev
```

## License

MIT
