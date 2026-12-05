# pstack-devin

[pstack](https://github.com/cursor/plugins/tree/main/pstack)（Lauren Tan / poteto 作、Cursor 用プラグイン、MIT）を **Devin（Cloud セッションおよび Local CLI / Desktop の両方）** で使えるように変換・配布する仕組み。

上流は無改造のまま `vendor/pstack/` に置き、`pstack-cc/` と同じ上流ソースを共有して `pstack-devin/plugin/`（`.devin-plugin/plugin.json` 形式）を生成する。

## 1. 調査結果と Devin 流用可否の判定

**判定: 流用・移植可能（高適合）。**

### `pstack-cc` の構成

- **スキル定義**: 60 個（`skills/<name>/SKILL.md`）。大半は純粋な Markdown ワークフロー・原則集（`principle-*`、`poteto-mode`、`architect`、`unslop`、`tdd` 等）。
- **サブエージェント定義**: 2 個（`agents/poteto-agent.md`、`agents/comment-sicko.md`）。
- **同梱スクリプト（計 4 種）**:
  1. `skills/poteto-mode/scripts/watch-pr/watch-pr` — Bun + TypeScript（依存: `commander`、`gh` CLI）
  2. `skills/poteto-mode/scripts/worktree-audit.sh` — Bash（依存: `git`、`jq`、`rg`、`gh`）
  3. `skills/show-me-your-work/scripts/log.sh` — POSIX Bash / coreutils のみ
  4. `skills/statechart/scripts/statechart` — Node 22.18–22.x / 23.6+、Bun 1.1.5+、または Deno 2.0+（TLA+/TLC・Lean 4 実行時は `mise` 経由で自動取得）
- **hooks / MCP サーバー**: なし。
- **外部 API キー**: 必須の専用 API キーはなし。PR 監視・worktree 監査で GitHub 認証（`GH_TOKEN` / `GITHUB_TOKEN` 環境変数、または `gh auth login`）のみ使用。

### Claude Code 固有機能への依存度

`pstack-cc` 自体が Cursor 版 `vendor/pstack/` からの機械変換であり、Claude Code 固有要素は以下の 5 点に局所化されていた。

| 領域 | `pstack-cc`（Claude Code） | `pstack-devin`（Devin Cloud / Local） |
|---|---|---|
| プラグイン形式 | `.claude-plugin/plugin.json` | `.devin-plugin/plugin.json`（Cloud / Local 共通で読み込み可） |
| スキル・設定パス | `~/.claude/skills/`, `.claude/skills/`, `~/.claude/pstack-models.md` | `~/.devin/skills/`, `.devin/skills/`, `~/.devin/pstack-config.md` |
| サブエージェント | `Agent` tool + `agents/*.md` + `isolation: "worktree"` | **Local**: `subagent_general` / カスタム `pstack:poteto-agent`・`pstack:comment-sicko`<br>**Cloud**: `run_subagent`（`agents/*.md` をプロンプトで参照）または子セッション / `dynamic-workflows` |
| 対話・タスク管理 | `AskUserQuestion` / Todo | `message_user`（`user_question`）/ `task_create`・`task_update` |
| 会話ログ参照（`recall` / `reflect` / `worktree-audit.sh`） | `~/.claude/projects/<slug>/*.jsonl` | **Cloud**: `devin_session_search` / `devin_session_events`<br>**Local**: ローカル履歴 + `git` / `gh`<br>`worktree-audit.sh` は任意環境変数 `PSTACK_TRANSCRIPTS_DIR` 対応（未設定でもエラーにしない） |
| モデル指定（`setup-pstack`） | `fable` / `opus` / `sonnet` / `haiku` | Devin はセッション単位でモデルを管理するため `default` に統一。`setup-pstack` は並列数と検証モードを `~/.devin/pstack-config.md` に保存 |

## 2. 導入方法（Cloud & Local 共通）

### 方法 A: Devin プラグインとしてインストール（推奨）

Devin CLI / Devin Desktop から実行すると、既定で **personal スコープ** に登録され、**Devin Cloud セッションと Local 環境の両方** で `/pstack:<スキル名>` が使えるようになる。

```bash
# GitHub からインストール（Cloud & Local に同期）
devin plugins install souljazzfunk/lab#pstack-devin/plugin

# ローカルチェックアウトからこのマシン限定で試す場合
devin plugins install --local ./pstack-devin/plugin
```

Web UI からは **Customize → Plugins** で `https://github.com/souljazzfunk/lab/tree/main/pstack-devin/plugin` を追加する。

### 方法 B: 特定リポジトリの `.devin/skills/` に配置

プラグインを使わずリポジトリ単位で導入したい場合は、`setup.sh --project-dir` でシンボリックリンクを張れる。

```bash
./pstack-devin/setup.sh --project-dir /path/to/your-repo
```

## 3. 依存関係のセットアップ（Cloud / Local 両対応）

`pstack-devin/setup.sh` が OS（Linux / macOS / WSL）と実行面（Devin Cloud / Local）を判定し、同梱スクリプトに必要な CLI と依存パッケージを整える。

```bash
# 現在の環境を確認するだけ（変更なし）
./pstack-devin/setup.sh --check

# コアツール・bun・watch-pr の依存（commander）をインストール
./pstack-devin/setup.sh

# TLA+ / Lean 4（/pstack:statechart）用の mise も入れる場合
./pstack-devin/setup.sh --with-formal
```

### Devin Cloud の Blueprint に組み込む例

対象リポジトリの Environment Blueprint の `initialize` / `maintenance` に以下を置くと、Cloud コンテナ起動時に `bun` と `watch-pr` 依存が自動で整う。

```bash
# 例: lab リポジトリ内、または別リポジトリから実行する場合
./pstack-devin/setup.sh
```

### 環境変数・シークレット

シークレットは一切ファイルに書き出さず、環境変数または既存の `gh` 認証を使う。

- `GH_TOKEN` または `GITHUB_TOKEN`: `watch-pr` / `worktree-audit.sh` が GitHub API を呼ぶために使用（Devin Cloud で `gh` が認証済みなら設定不要）。
- `PSTACK_TRANSCRIPTS_DIR`（任意）: `worktree-audit.sh` にローカル会話ログのディレクトリを渡したい場合のみ設定。

## 4. ビルドと検証

```bash
# vendor/pstack/ から pstack-devin/plugin/ を再生成
python3 pstack-devin/build.py

# 生成物が最新かチェック（CI 用）
python3 pstack-devin/build.py --check

# 変換テスト
python3 -m unittest discover -s pstack-devin -p 'test_*.py'

# 同梱スクリプトの動作確認
bash -n pstack-devin/setup.sh
pstack-devin/setup.sh --check
(cd pstack-devin/plugin/skills/poteto-mode/scripts && bun test watch-pr)
pstack-devin/plugin/skills/statechart/scripts/statechart --help
```

## 5. 変換しきれない機能・制約

詳細は [`devin.md`](devin.md) を参照。主な制約:

- **Cursor Automations / Custom Modes**: Devin 側の Automations（`managing-automations`）やリポジトリの `AGENTS.md` で代替する。
- **Cloud での `agents/*.md` 自動読み込み**: 2026 年時点ではプラグインの `agents/` は Devin Local（CLI / Desktop）のみで自動登録される。Devin Cloud では `devin.md` の指示に従い、`run_subagent` のプロンプト先頭で `agents/poteto-agent.md` 等を読み込ませる。
- **他社モデル混成パネル**: `/pstack:arena`・`/pstack:interrogate` は Devin のアクティブモデルで複数候補を独立生成して比較する形になる。
