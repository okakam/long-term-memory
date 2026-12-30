# Cloudflare移行 実装計画(全体ロードマップ)

> **For agentic workers:** この文書は分割計画の索引である。実装は各分割計画に従う。REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement each split plan task-by-task.

**Goal:** `long-term-memory`の実行基盤を、Cloud Run/GCS/FirestoreからCloudflare Workers Free plan(Workers、Durable Objects、D1、R2、Static Assets、Cron Triggers)へ移す。認証はFirebase Authのまま維持する。

**Architecture:** API・MCP・OAuthはHonoで書いたWorker1つに集め、projectごとのDurable Object(内蔵SQLite)にmetadataと検索indexを持たせる。Markdown本文はR2、共通データとtelemetryはD1に置く。UIはVite + React SPAとし、Static Assetsで配信する。

**Spec:** `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`

## 分割の方針

設計書の段階計画(7章)に対応させて分割する。Phase 0(PoC)の計測結果次第で、MCP処理の置き場所(設計書5.2)、検索方式、データ量に応じた移行手順が変わる。そのため、詳細計画はPhase 0だけを先に書く。Phase 1以降は、PoC結果(`docs/cloudflare-poc-results.md`)を反映してから、各フェーズの開始時に書く。

| Phase | 分割計画 | 状態 | 完了条件(設計書7章) |
|---|---|---|---|
| 0. PoC | `docs/superpowers/plans/2026-11-28-cloudflare-poc.md` | 完了(2026-11-28。全6項目合格、結果は`docs/cloudflare-poc-results.md`) | データ規模、bundle size、CPU時間、FTS5 trigram、MCP stateless通信、Firebase ID token検証の結果を記録し、無料枠で成立するか判定する |
| 1. コア移植 | `docs/superpowers/plans/2026-12-20-cloudflare-core-port.md` | 完了(2026-12-20。ルートとworkerdで同じ契約testが通る) | `src/lib`のドメインロジックをNode API(`node:fs`、`better-sqlite3`、`firebase-admin`)から切り離し、D1/DO/R2のstore実装で既存の単体テストが通る |
| 2. API・MCP・認証 | `docs/superpowers/plans/2026-12-20-cloudflare-api-mcp-auth.md` | 完了(2026-12-20。`wrangler dev`で`scripts/cloud-run-smoke.ts`がPASS、結果は`docs/cloudflare-poc-results.md` 8章。初回requestのCPU時間は、Phase 4の実測で第一案の維持に決めた) | Hono routes、MCP 17 tools、OAuth、web session、PAT、telemetry、source fetcher(設計書5.8)、Cron。`cloud-run-smoke.ts`相当のsmokeが`wrangler dev`で通る |
| 3. UI | `docs/superpowers/plans/2026-12-29-cloudflare-spa.md` | 完了(2026-12-29。Email/Passwordのログインは未確認。結果は`docs/cloudflare-poc-results.md` 9章) | Vite + React SPAと読み取りAPI。全画面の手動確認 |
| 4. staging | `docs/superpowers/plans/2026-12-30-cloudflare-staging.md` | 完了(2026-12-30。smokeと、Claude Code・CodexのOAuthがPASS。Email/Passwordのログイン、Codexのtoken更新と失効後の拒否は未確認。結果は`docs/cloudflare-poc-results.md` 10章) | staging Workerでsmokeが通り、Codex・Claude CodeのOAuthも実機でPASS |
| 5. 本番移行 | `docs/superpowers/plans/2026-12-30-cloudflare-cutover.md` | 切替済み(2026-12-30。照合の差は0、smokeはPASS。全PCの再登録の確認と、切替後2週間の確認が残る。結果は`docs/cloudflare-poc-results.md` 11章) | export/import/verifyが全件一致し、新URLでsmokeがPASS。クライアントの再登録も完了 |
| 6a. Next.jsの廃止 | `docs/superpowers/plans/2026-12-30-remove-nextjs.md` | branchでの実装済み(結果は`docs/cloudflare-poc-results.md` 12章)。developへのmergeはPhase 5の2週間の確認を待たない(2026-12-30に決定) | Next.jsアプリ・Cloud Run用のコンテナとCI・依存がなくなり、画面が`cloudflare/web/`だけになる |
| 6b. Node版の整理 | `docs/superpowers/plans/YYYY-MM-DD-node-adapter-cleanup.md` | 6aのあとに作成 | local storage mode、Node版のMCP配線、Firestore・GCS adapterの要否を決めて整理する |
| 6c. GCPの削除 | なし(PR #128で記録) | 完了(2026-12-30。結果は`docs/cloudflare-poc-results.md` 11.5節。repository variable `CLOUD_RUN_DEPLOY_ENABLED`は6aを`main`へmergeしたあとに消す) | ユーザーの許可を得てGCPリソースとGitHub Environmentの値を削除し、文書が新構成に一致 |

Phase 2〜3は、Phase 1のinterfaceが固まれば並行して進めてもよい。Phase 5以降は直列とする。

## 全フェーズ共通の制約

- Cloudflare Workers Free planだけで動かす。有料planが必須になったら作業を止め、設計書を改訂する。
- Workerに長期有効なGCPサービスアカウント鍵を置かない。GCPへのアクセスは、ローカルでユーザーの`gcloud`認証を使って行う移行作業だけに限る。
- 認証はFirebase Auth(Identity Platform + `functions/`のBlocking Functions)を維持する。
- Markdown本文の唯一の正本はR2とし、DO SQLiteとD1に本文全文を永続保存しない。
- 現行の認可境界(projectごとのmembership再評価、`__shared__`はread-only、owner専用操作、curator専用の共有昇格)を緩めない。
- 新しいコードは`cloudflare/`配下に、`functions/`と同じく独立したpackage(`cloudflare/package.json`、`cloudflare/pnpm-lock.yaml`、`cloudflare/pnpm-workspace.yaml`)として置く。ただし`functions/`と違い、pnpm 11では`--ignore-workspace`を付けない(`cloudflare/pnpm-workspace.yaml`の`allowBuilds`が読まれなくなるため)。既存のNext.jsアプリはPhase 6aで削除するまで動く状態を保ち、Cloud Runの本番deployを壊さない。
- 文書は日本語で書く。Git Flowの`feature/*`ブランチを使い、PR経由で統合する。各フェーズで`AGENTS.md`と関連文書を更新する。
- このリポジトリはpublicである。計測結果や設定に、project ID、email、UID、URL、トークン、記憶本文を書かない。
