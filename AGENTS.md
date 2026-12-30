# 開発エージェント向けガイド

## 基本方針

- このリポジトリの仕様書・計画書・運用ドキュメントは日本語で記述する。
- 実装前に `docs/reproduction-spec.md` と、対象タスクに対応する `docs/superpowers/plans/` の計画を確認する。
- 自動棚卸し・出典記録・共通情報集約の設計正本は `docs/superpowers/specs/2026-10-12-automated-memory-review-and-provenance-design.md`、実装計画は `docs/superpowers/plans/2026-10-12-automated-memory-operations.md` とその分割計画とする。通常project棚卸しは専用`LTM_AUTO_MAINTENANCE_TOKEN`と3つのmaintenance MCP toolと実行報告用の`report_run`だけで実行し、curator PATと`LTM_MAINTENANCE_TOKEN`によるshared curation権限と混ぜない。運用手順は `docs/memory-automation.md` に記録する。
- 仕様、構成、開発手順、運用ルールに変更があった場合は、関連するドキュメントとこの `AGENTS.md` を随時更新する。特に、このファイル自体も開発の進行に合わせて随時更新すること。
- 認証情報、API キー、実在する `.env` ファイルはコミットしない。
- `.gitignore` で依存関係、生成物、ローカル記憶データ、認証を含むローカル設定を除外する。`.env.example` と `pnpm-lock.yaml` はバージョン管理する。

## ブランチ運用

- Git Flow を使用する。
- `main` は本番、`develop` は開発の統合ブランチとする。
- 機能開発は `feature/*`、バグ修正は `bugfix/*`、リリース準備は `release/*`、緊急修正は `hotfix/*` を使う。
- `main` と `develop` への変更は Pull Request 経由で行い、直接 push しない。
- コミットは変更の目的が分かる日本語または Conventional Commits 形式で、小さく分ける。

## 開発環境

- 開発コンテナは `.devcontainer/` の `Dockerfile` と `compose.yaml` を正本とする。
- Node.jsのバージョンは`.nvmrc`を正本とし、GitHub Actionsは`node-version-file: .nvmrc`、Dockerfile・Dev Containerのimage tagと`engines`はテストで`.nvmrc`との一致を検証する。
- コンテナには Node.js 24、pnpm、OpenAI Codex CLI、Git、Git Flow、GitHub CLI（`gh`）、Google Cloud CLI（`gcloud`）、Firebase CLI、OpenSSH Server（`sshd`）、`nc`（`netcat-openbsd`）、`jq`、`xz-utils` を用意する。Turso CLIは使用しない。
- VS Code 拡張機能 `openai.chatgpt` は `.devcontainer/devcontainer.json` の `customizations.vscode.extensions` で導入する。
- VS Code Dev Containerでは`remote.autoForwardPorts=true`と`remote.autoForwardPortsSource="process"`を既定にし、Codex・Claude Code OAuthの動的loopback callback portを転送する。callback用の固定port/rangeを`forwardPorts`へ追加せず、自動検出されない場合は`.devcontainer/README.md`の手順で現在のportだけを一時転送する。
- `.devcontainer/devcontainer.json` の `shutdownAction` は `none` とし、VS Codeを閉じても開発コンテナを停止しない。不要時は明示的に停止する。
- 開発用 `sshd` は Compose の root PID 1 で foreground 起動し、ホストの `127.0.0.1:2222` からコンテナの22番ポートへ接続できるようにする。VS Codeの通常操作は `remoteUser: node` とし、パスワード・秘密鍵をリポジトリへ記載しない。
- Codex の設定・認証状態は `CODEX_HOME=/home/node/.codex` に保存し、`long-term-memory-codex` volume で永続化する。
- `/workspace/.codex/config.toml` で Codex CLI の TUI フッターにコンテキスト残量、5時間制限、長期使用制限を表示する。
- 依存関係は `long-term-memory-node_modules` volume に保存する。Next.jsアプリのローカル開発では `AUTH_REQUIRED=0` を使い、本番の認証設定と混同しない。Worker(`cloudflare/`)はローカルでも `AUTH_REQUIRED=1` とし、`dev-bootstrap.mjs`で認証済みの状態を作る。
- Codex と GitHub CLI の認証はコンテナ内で対話的に行い、Dockerfile や Compose ファイルには秘密情報を記載しない。

## 変更時の確認

- OAuthからFirebaseログインへ戻すredirectは設定済みの公開issuer (`MCP_PUBLIC_URL`) を基準にする。Cloud Runの内部`Request.url`、`Host`、forwarded-hostを使って内部アドレスを外部へ返さない。
- OAuth同意画面(`/oauth/authorize`)のresponse CSPはtransactionから再検証したcallback(loopback又はClaudeコネクタ)のoriginだけを`form-action`へ追加する。静的CSPはこのrouteだけを除外し、他routeの`form-action 'self'`と共通security headersを維持する。callback path/queryや任意originを許可しない。本番受入はdeploy後のCodex browser consent/callback smokeで確認し、ローカル成功と混同しない。
- 利用状況は`/dashboard`、プロジェクトの作成・member・自動棚卸し・共有履歴は`/projects`(プロジェクト管理画面)に分離する。Dashboardのproject絞り込みは利用状況の表示だけに作用する。
- プロジェクト管理画面のproject作成者はFirestore membershipのownerとし、ownerだけが登録済み許可ドメインのemailでmemberを管理する。認可の正本はUID membershipであり、email directory lookupは表示・追加時だけに使う。最後のownerを削除又はmemberへ変更してはならない。
- プロジェクト管理画面の自動棚卸し設定、履歴、archive復元はowner専用とする。設定更新・復元の直前にFirestore membershipを再取得し、same-origin guardを通す。shared履歴はcurator UIDだけが読め、shared復元はプロジェクト管理画面のAPIから許可しない。履歴応答に記憶本文、source URL、内部GCS keyを含めない。
- curatorはローカルの`scripts/curator/run-curation.sh`だけで実行し、lockで直列化して、通常棚卸しが失敗しても共有集約を実行する。手動共有集約はUTC `YYYY-MM-DD`の開始・終了日を対で受け、schedule以外は日次cursorを更新しない。専用curation registryはcurator UIDのPATと`LTM_MAINTENANCE_TOKEN`を要求し、`list_projects`・`curation_snapshot`・`curation_apply`・`curation_checkpoint`・`report_run`だけを公開する。`report_run`は両方の専用registryにあり、成否・試運転か・反映数・ローカルのコピーが最新かだけを利用履歴へ記録する。コピーのずれは`scripts/curator/install.sh --check`で調べる。日次cursor・hash manifest・page outcomeは`__shared__`配下へ保存し、本文は保存しない。共有昇格時はsourceとproposalの全フィールドを機密filterで検査し、反映時にsourceが変わった候補は現在のactive記憶/hashで保留して再評価する。共有復元はcuratorがプロジェクト管理画面からrequestを作成し、次のwrite実行で同じgateを再検証して処理する。一時的な読み取り・適用障害ではrequestをpendingに保ち、hash/revision競合など既知の安全な停止条件をfailedにする。日次実行はローカルのsystemd user timer(Linux)/launchd(macOS)の`run-curation.sh`で行い、通常棚卸しと共有集約へ各専用credentialだけを渡す。publicリポジトリのためself-hosted runnerを登録せず、curatorのGitHub Actions workflowを置かない。Claude CLIは`scripts/curator/claude-runner.ts`だけから起動し、道具・設定・MCP・会話保存なし、標準入力渡し、許可した環境変数だけ、出力形式はproposalのJSON Schemaで指定する。通常棚卸しは検証に合わない提案を1件ずつ捨て、projectの失敗はproject ID・段階・決まった理由codeだけをstderrへ出す。自動で反映するのは、`supersedes`指定による置き換え、`session`の保管期限、見直し日の更新、切れたリンクの削除だけとし、本文の修正・統合・完了・期限切れは`proposal.ts`の形式で受け付けない。ownerが復元した記憶と、有効な古い記憶を`supersedes`に指定している記憶はアーカイブしない。`service-core.ts`の反映条件と`PROPOSAL_PROMPT`は必ず一緒に変更する。wrapperはrepository rootを明示し、local HTTPをloopbackに限定する。運用手順は`docs/memory-automation.md`を正本とする。
- Firestore pathは本番SDKの制約に従い、collectionは奇数・documentは偶数segmentとし、`__.*__`形式のIDを使わない。共有scope `__shared__`は`firestoreProjectPath`で`_shared`へ写像する。テストのFakeFirestoreも両制約を検証する。
- Cloud Run runner imageには、起動時に読み込まれる`next.config.ts`とそのproject module依存を含める。Docker imageの`/api/health`起動確認をdeploy前の回帰ゲートとする。

- YAML/JSON の構文を検証し、`docker compose -f .devcontainer/compose.yaml config --quiet` を実行する。
- 開発コンテナをビルドし、`node`、`pnpm`、`codex`、`gh`、`gcloud`、`firebase`、`sshd`、`nc`、`jq` の導入とvolumeの書き込み可否を確認する。GCP/Firebaseの認証はコンテナ内でCLIを使って行い、認証情報はnamed volumeに保存する。
- 変更前後に `git diff --check` を実行する。
- 完了を報告する前に、変更内容に応じたテストまたはビルドを実行し、結果を記録する。

- Cloud Run/Firebase/GCS/Firestore構成の設計・実装計画は `docs/superpowers/specs/2026-09-19-cloud-run-firebase-gcs-firestore-design.md` と `docs/superpowers/plans/2026-09-20-cloud-run-gcs-storage.md` を正本とする。
- Firebase Authentication with Identity PlatformではEmail/Password・Googleを`@okakam.net`だけに限定する。`functions/`の`beforeUserCreated`・`beforeUserSignedIn`とCloud RunのFirebase Admin SDK principal検証を正本とし、Functions deployはCloud Run deployとは別のFirebase CLI操作で行う。詳細は `docs/superpowers/specs/2026-09-21-auth-email-domain-restriction-design.md`、`docs/superpowers/plans/2026-09-21-auth-email-domain-restriction.md`、`docs/google-cloud-cli-setup.md` に記録する。
- FirebaseはWeb本人確認のIdentity Provider、Cloud RunのOAuth authorization serverはMCP credential発行者として分離する。`MCP_OAUTH_ENABLED=1`ではHTTPSの`MCP_PUBLIC_URL`と`AUTH_REQUIRED=1`を必須にし、Codexの通常利用は`codex mcp login long-term-memory`、Claude Codeの通常利用は`/mcp`の`Authenticate`によるDCR/PKCE OAuthを使う。DCRでは`scope`を省略可能とし、指定時は`mcp:access`だけを許可してresponseには常に`mcp:access`を返す。`application_type`も省略可能とし、指定時はcallbackの種類と一致する値(loopbackは`native`、Claudeコネクタは`web`)だけを許可してresponseへ返す。それ以外のscope/application typeは拒否し、未知のmetadataは無視して保存も応答もしない。Native Appのloopback callbackはCodex用の`http://127.0.0.1[:port]/<path>`とClaude Code用の`http://localhost[:port]/<path>`とし、hostとpathは一致させてport差だけを許可する。IPv6、HTTPS、port 0、root path、query、fragmentは拒否する。loopback以外で許可するのは、claude.ai・Desktop・mobileのカスタムコネクタが使う`https://claude.ai/api/mcp/auth_callback`の完全一致だけとし、ほかの外部URLやwildcardを足さない(設計は`docs/superpowers/specs/2026-12-30-claude-connector-oauth-design.md`)。OAuth同意画面のCSP `form-action`も同じ検証を通ったcallback originだけを追加する。OAuth grantはSettingsから失効でき、PATはClaude Code curator・CI・Cloud Run smokeなどmachine互換用途に維持する。
- Cloud Run用GCS Markdown adapter、Firestore metadata/auth store、`/tmp` SQLite cache、Firebase ID token/session cookie、OAuth/PAT Bearer principal、API認可、Invoker公開・アプリ層認証のCloud Run workflow/smoke、認証必須のimage既定値、Firestore memory/name indexを実装する。旧データのexport/import/verifyはfresh start方針のため対象外とする。
- Dashboardの利用履歴は、cloud modeではFirestore `telemetryEvents` に1イベント1文書で保存し、集計fieldのみを持つ(本文・tool inputは保存しない)。`expires_at`のTTLで400日後に削除し、書き込みは2秒で打ち切ってMCP呼び出しを失敗させない。local modeはプロセス内メモリのみ。旧方針の「永続telemetry DBを持たない」は撤回済み。connectはクライアントの実際の`initialize`だけで記録し、その応答で発行するUUIDの`Mcp-Session-Id`(集計専用、認可には使わない)を以降の呼び出しの`session_id`として保存する。project指定のないイベントだけに呼び出したUIDを`user_id`として保存し、Dashboardには本人の分だけ表示する。Next.jsのroute handlerとpageはモジュールを共有しないため、local modeのメモリ保持はDashboardへ届かない。
- MCPサーバー名は `long-term-memory` に統一し、Claude Codeのツール名も `mcp__long-term-memory__*` を使用する。curatorのファイル名・launchdラベルは運用サービス識別子として既存の `ltm-shared-curator` を維持する。
- MCP endpointはqueryなしの`POST /api/mcp`とし、17 toolsのうち`list_projects`と`setup_client_environment`はproject指定なし、それ以外の15 toolsは必須top-level `project_id`で対象を選ぶ。projectの作成とmembership管理はプロジェクト管理画面(`/projects`)を唯一の設定画面として維持し、projectを扱う15 toolsの各callでFirestore membershipとtool別権限を再評価する。認証主体が不在・無効ならHTTP 401、認証済みtool callのmembership/role拒否はHTTP 200のJSON-RPC tool error (`isError: true`) とする。`__shared__`はread-onlyとし、書き込みはcurator UIDのPATとmaintenance tokenを必要とする。`project_id` queryはHTTP 400で拒否する。
- `setup_client_environment`はMCP add/login完了後に`client: "claude-code"`又は`client: "codex"`で呼ぶ。version/hash付きguideとassetsを返し、呼び出し側agentがローカルへ適用する。Claude Codeはuser config、Codexはクライアント側で解決したcurrent repositoryを対象にし、Cloud Runはclient filesystemへ書き込まない。プロジェクト管理画面のproject/member変更は手動、curator/CI用PATは通常設定の対象外とする。Cloud Run smokeはproject_idなしのCodex setup応答のclient・schema version・asset hash・guideも確認する。
- production runtimeからClerk、Redis、Vercel Blob adapter、Vercel remote serviceを削除した。旧Vercel Blob/Tursoのmigration専用スクリプト、テスト、devDependenciesも、旧データを移行せず空スタートする方針により削除済みである。
- ローカル検証時点で全テスト、lint、型検査、`NODE_ENV=production pnpm build`を実行する。Cloud Run smoke scriptはinitialize、tools/list、setup_client_environment、save、get、update、link、reindex、search、deleteを実行し、renameは`CloudMemoryService`の回帰テストで検証する。Cloud Run/Firebase/GCSの実環境smokeは外部資格情報が必要な未完了ゲートであり、旧データのexport/import/verifyは対象外、旧Vercel Project削除はユーザー報告で完了している。
- 本番Workerへのdeployは自動化していない。`main`へマージしたあと、`origin/main`と同じcommitから`node cloudflare/scripts/deploy.mjs production`を、ユーザーの許可を得て実行する。Cloud Runの自動deployは`CLOUD_RUN_DEPLOY_ENABLED=0`で停止中で、次の2項はCloud Runへ戻すときだけ有効である。
- `main`へのPRマージ後は、`push`イベントでGitHub Actionsのverify完了後に`production` Environmentを使ってCloud Runへ自動deployする。手動dispatchもmainブランチだけを許可し、Production deployは同時実行しない。Environmentの設定値は`docs/cloud-run-production-deployment.md`に記録する。
- Cloud Runの公開MCP URLは`https://ltm.okakam.net`へ統一する。DNS・Google-managed certificateの有効化後、Production Environmentの`MCP_PUBLIC_URL`、`MCP_ALLOWED_ORIGINS`、`CLOUD_RUN_URL`を揃えてから再デプロイする。
- GCPリソース、IAM、Workload Identity Federation、Secret Manager、Firestore Rules/Indexes、Identity Platform/Blocking FunctionsのCLI手順は `docs/google-cloud-cli-setup.md` に記録する。Firebase Storageは使用せず、Markdown本文はCloud RunからGCS APIで扱う。
- pnpm は `packageManager` の 11.1.3 を使用する。仕様の依存範囲を維持し、解決済みバージョンは `pnpm-lock.yaml` に固定する。
- 依存範囲内のライブラリ更新はルートと`functions/`の独立した`pnpm-lock.yaml`を対象にし、manifestの範囲・固定指定を維持する。ユーザーが指定したNext.js・Reactの更新では対応する`eslint-config-next`・`react-dom`も揃え、検証済み安定版を固定する（現行Next.js 16.4.6、React 19.3.0。16.4.6は`use cache`のcache漏えい・汚染、Image OptimizationのSVG拒否回避、HttpOnly cookie露出等のGHSA-mfr8-8qww-v76h・GHSA-vc7v-qv4w-wrv8・GHSA-7qx7-33qx-rqx2・GHSA-f3mh-rxg3-f5g2・GHSA-pc58-hwjq-p385・GHSA-rhh4-g77r-r9qj・GHSA-vvgp-ww4w-46vfを修正済み。それ以前の16.4.1でGHSA-2464-fhr4-w9xw・GHSA-673q-mjm6-r5xr等も修正済み）。Functionsは`functions/pnpm-workspace.yaml`を持つ独立したworkspace rootなので、更新・再現確認はCIと同じ`pnpm --dir functions install --frozen-lockfile --ignore-scripts`で行い、`--ignore-workspace`は付けない(付けると`overrides`・`allowBuilds`が読まれず、frozen installがlockfileとの設定不一致で失敗する)。間接依存の既知脆弱性は、親packageの許す範囲(同じmajor)の修正版を各`pnpm-workspace.yaml`の`overrides`で指定する。vitestがpeerとして解決するviteは`overrides`では上がらないため、`vite`をdevDependencyに明示する。更新計画と検証結果は`docs/superpowers/plans/2026-10-12-dependency-update.md`に記録する。
- Cloudflare移行(Cloud Run/GCS/Firestore → Workers Free plan、Durable Objects、D1、R2。認証はFirebase Authを維持し、言語はTypeScript、Next.jsは廃止してHono + Vite React SPAにする)の設計正本は`docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`、ロードマップは`docs/superpowers/plans/2026-11-28-cloudflare-migration.md`、PoC結果は`docs/cloudflare-poc-results.md`とする。2026-12-30に切り替え、本番はWorkerである。Cloud Runは外部公開(ingress)と自動deployを止めてあり、戻せるようにGCPのデータと一緒に2週間残す。後片付け(Phase 6)までは、既存のNext.jsアプリとCloud Run用のコードを壊さない。新コードは独立package `cloudflare/`に置き、`pnpm --dir cloudflare <cmd>`で操作する。`functions/`と違い`--ignore-workspace`は付けない(pnpm 11では`cloudflare/pnpm-workspace.yaml`の`allowBuilds`が読まれず、esbuild・workerdのbuild scriptが拒否される)。Cloudflareへのdeployはユーザーの許可を得て行い、Worker URLやproject IDなどの識別子をpublicリポジトリの結果文書に書かない。
- Cloudflare移行Phase 1(コア移植)の計画は`docs/superpowers/plans/2026-12-20-cloudflare-core-port.md`とする。`cloudflare/`は`src/lib`を`@/`で直接importして共有し、`cloudflare/vitest.config.ts`はNode専用依存のないルートのtestもworkerdで実行する。Workersから読む`src/lib`のmoduleは`src/lib/workers-safe.ts`に列挙し、firebase-admin・better-sqlite3・`@google-cloud/*`・`next/*`・`node:fs`等をvalue importしない(`tests/lib/workers-safe.test.ts`が検査し、`cloudflare/src`が値importする`@/lib`のmoduleの記載漏れも検出する)。Node専用の既定配線は`*-core.ts`を継承する別moduleか`*-admin.ts`・`*-default.ts`へ分ける。
- Cloudflare移行Phase 2(API・MCP・認証)の計画は`docs/superpowers/plans/2026-12-20-cloudflare-api-mcp-auth.md`とする。Workerの`POST /api/mcp`はCloud Runと同じ`handleMcpPost`を使い、`OPTIONS`・`GET`・`DELETE`は`src/lib/http/mcp-handlers.ts`を共有する。Workerの設定はvars(`cloudflare/wrangler.jsonc`には空値かdummyだけを書く)とsecrets(`LTM_MAINTENANCE_TOKEN`・`LTM_AUTO_MAINTENANCE_TOKEN`。wrangler.jsoncに書かない)で渡し、`nodejs_compat`で`process.env`にも入る。varsの`AUTH_REQUIRED=1`はworkerdで実行するルートのtestにも入るので、認証なしを前提にするtestは`vi.stubEnv`で明示する。新しいisolateの初回MCP requestのCPU時間はstagingでも10msを超えるが、Error 1102は0件だったので、MCPはWorkerで処理する(`docs/cloudflare-poc-results.md` 10.2節)。route handlerの本体は`src/lib/http/*`(Workers-safe)に置き、`HttpDeps`を受け取って`Request`から`Response`を返す。Next.jsのroute(`src/app/**/route.ts`)とHonoのroute(`cloudflare/src/routes/*`)は、それぞれ`nodeHttpDeps()`・`workerHttpDeps()`を渡す配線だけにし、処理を書かない。MCP toolsは`MemoryServicePort`だけに依存し、Workerでは`DoMemoryRouter`がprojectごとのDOへ転送する。Workerのweb APIは`ltm_session` cookieだけ、`/api/mcp`はBearerだけで認証し、状態を変える`/api/*`はmiddlewareのsame-origin guardを通す。Cloud RunとWorkerの挙動差と後続Phaseへの持ち越しは設計書9章に列挙する。ローカルsmokeは、`cloudflare/.dev.vars.example`から`.dev.vars`(commitしない)を作って`pnpm --dir cloudflare dev`を起動し、`node cloudflare/scripts/dev-bootstrap.mjs`(裏口なしで既存APIを呼び、PATを標準出力へ出す)のあと`scripts/cloud-run-smoke.ts`を`CLOUD_RUN_URL=http://localhost:8787`で実行する。手順の正本は`cloudflare/README.md`である。
- Cloudflare移行Phase 4(staging検証)の計画は`docs/superpowers/plans/2026-12-30-cloudflare-staging.md`とする。2026-12-30に完了し、結果は`docs/cloudflare-poc-results.md` 10章に記録した。`AUTH_REQUIRED`が`1`でないWorkerは、`cloudflare/src/routes/deploy-guard.ts`がloopback以外のhostで503にする。`/assets/*`だけはStatic AssetsでもWorkerを通し、存在しないfileを404にする(`cloudflare/src/routes/assets.ts`)。deployは`cloudflare/scripts/deploy.mjs`だけで行い、実値は`cloudflare/.deploy/`(commitしない)に置く。`supersedes`・`links`から`memories`を2回引くSQLは、plannerが記憶同士の総当たりを選ぶことがあるので、`EXPLAIN QUERY PLAN`を確かめ、必要なら`CROSS JOIN`で結合順を固定する。
- Cloudflare移行Phase 5(本番移行)の計画は`docs/superpowers/plans/2026-12-30-cloudflare-cutover.md`とする(2026-12-30にTask 8の切替を行った。結果は`docs/cloudflare-poc-results.md` 11.4節。全PCの再登録の確認と、Task 9の切替後2週間の確認が残る。Cloud Runへ戻す操作はユーザーの許可を得て行い、新環境へ書いた記憶は自動では戻らない)。移行scriptは`scripts/cloudflare/migration/`、手順は`cloudflare/README.md`に置く。書き出しは本番のFirestore/GCSを読み取るだけにし、データは`cloudflare/.deploy/migration/`(commitしない)以外に置かない。stagingに本番データを入れない。取り込みAPI(`/api/migration/*`)は専用secret `LTM_MIGRATION_TOKEN`だけで開き、D1に`projects`が1件でもあれば書き込みを409で拒否する。取り込みはD1を最後にし、移行が終わったらsecretを消す。scriptとAPIの出力・logには、件数と理由codeだけを出す。本番のWorker・D1・R2の名前は`ltm`・`ltm-core`・`ltm-markdown`に固定し、`deploy.mjs production`は未commitの変更がなく`origin/main`と同じcommitのときだけdeployする。repository variable `CLOUD_RUN_DEPLOY_ENABLED`を`0`にするとCloud Runの自動deployだけが止まる(未設定ならdeployする)。利用者向けの案内(`docs/post-mcp-setup.md`・`README.md`)には公開URLを書かない。
- Cloudflare移行Phase 3(UI)の計画は`docs/superpowers/plans/2026-12-29-cloudflare-spa.md`とする。2026-12-29に、実在するFirebaseアカウントでのGoogleログインの確認を終えて完了した(Email/Passwordのログインは未確認。`docs/cloudflare-poc-results.md` 9.5)。SPAは`cloudflare/web/`に置き、React Routerのloaderが読み取りAPI(`src/lib/http/view-handlers.ts`、配線は`cloudflare/src/routes/views.ts`)を呼ぶ。`src/components/views/`はNext.jsのpageとSPAが共有する画面のJSXで、データ取得を持たない。共有componentの`next/link`・`next/navigation`は、`cloudflare/web/vite.config.ts`のaliasと`web/tsconfig.json`の`paths`で`web/src/shims/`へ差し替えるので、新しい`next/*`のimportを足すときはshimも足す。Static Assetsの応答のsecurity header・CSPは`cloudflare/web/public/_headers`で付け、`web/test/headers.test.ts`が`src/routes/security-headers.ts`と`buildContentSecurityPolicy()`との一致を検査する。`cloudflare/dist/`はWorker、`cloudflare/dist-web/`はSPA(Static Assets)のbuild出力で、どちらもcommitしない。`web/src/zod-jitless.ts`は`main.tsx`の最初のimportに保つ(zodの`new Function`の試行がCSP違反になる)。`build:web`の`NODE_ENV=production`固定と、ルートと`cloudflare/`の`react`・`react-dom`の版の一致は`web/test/versions.test.ts`が検査する。Workerのtestを個別に実行するときは、先に`pnpm --dir cloudflare build:web`が必要である(`wrangler.jsonc`のassets directoryが`dist-web`)。`DashboardAggregator` DOは受け取った`scope`を信頼するので、呼び出し側が認可を済ませる。`projectIds`と`userId`は`AuthorizedDashboardScope`型で必須にし、省略(全利用者の集計)を型検査で拒否する。`superseded_by`の応答はobjectなので、記憶名は`Object.hasOwn`で引く。
- 同じ意味を持つstore実装は`tests/contracts/*.contract.ts`の契約testで揃え、ルート(better-sqlite3、FakeFirestore)とworkerd(DO SQLite、D1、R2)の両方で実行する。`IndexStore.transaction`の入れ子はsavepointの意味を持ち、DO SQLiteではSQLの`BEGIN`・`SAVEPOINT`を書かない。D1では対話的transactionを使わず、条件付き`UPDATE … RETURNING`か`batch`で原子性を保証する。D1のschemaは`cloudflare/migrations/`に置き、`0001_auth.sql`は`src/lib/auth/schema.sql`と一致させる(ルートのtestが差分を検出する)。`wrangler.jsonc`のD1 `database_id`はdummyのままcommitする。
- ホストが `NODE_ENV=development` を設定している場合、本番ビルド検証は `NODE_ENV=production pnpm build` で実行する。

<!-- ltm:begin -->
# long-term-memory MCP MUST rules

1. Before every non-trivial task, call search_memories at least once. Fetch the full body of relevant results with get_memory before acting.
2. Do not load the complete get_memory_index at session start. Use search_memories, search_by_tag, or list_memories_by_type as the entry point.
3. 機密情報は保存しない。Credentials, tokens, private data, and raw environment values never belong in memory.
4. 長期保存先は MCP側を優先し、クライアント固有の auto memory との二重保存を避ける。
5. Durable preferences, corrections, decisions, and reusable gotchas are written actively without確認不要の質問を挟まない。
6. subagent には、作業前に search_memories を呼び、関連結果を get_memory で読むことを明示する。
7. Pick the memory type by the first rule that fits: (1) work done or finished → `session`; (2) who the user is, not how they want work done → `user`; (3) where an external resource or system lives → `reference`; (4) a correction, an agreed way of working, or a technical finding that also applies to other projects → `feedback`; (5) a decision, spec, deadline or constraint of this project only → `project`.
<!-- ltm:end -->

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
