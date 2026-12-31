# Cloudflare移行 設計

- 作成日: 2026-11-28
- 状態: Phase 0(PoC)完了。2026-11-28にPoC結果(`docs/cloudflare-poc-results.md`)を反映した。言語はTypeScriptとする(Rust化は検討したが、ユーザー判断で不採用)
- 置き換える正本: `docs/superpowers/specs/2026-09-19-cloud-run-firebase-gcs-firestore-design.md` のうち実行基盤・データストア部分。認証(Firebase Authentication with Identity Platform、`functions/`のBlocking Functions)は本設計でも維持する。

## 1. 目的と背景

`long-term-memory` (MCP server + Web UI) の実行基盤をCloud Run/GCS/FirestoreからCloudflareへ移す。

ユーザーが挙げた理由は次の2つ。

1. **無料枠に収めたい**。Cloudflare Workers Free planだけで本番を運用する。
2. **Cloudflareの使い方を学びたい**。Workers、Durable Objects、D1、R2、Cron Triggers、Static Assetsを抽象化レイヤ越しではなく直接使う。

利用規模は個人(`@okakam.net`の数名)、project数は現状6(共有領域を含む。2026-12-30)、MCP呼び出しは1日数百〜数千件を想定する。

## 2. ゴール / 非ゴール / アンチゴール

### ゴール

- Workers Free planの制限内で、現行のMCP 17 tools、OAuth(DCR/PKCE)、PAT、プロジェクト管理画面、Dashboard、記憶閲覧・編集・検索・KGグラフ画面を同等に提供する。
- 認証はFirebase Authを維持し、membershipの主キー(Firebase UID)を変えない。
- 既存の本番データ(Markdown本文、memory metadata、membership、PAT、自動棚卸し設定・履歴、共有集約cursor、telemetry)を移行する。OAuthは公開URLの変更に伴い再認証とする(6.1)。
- Worker側にGCPの長期秘密情報(サービスアカウント鍵)を置かない。

### 非ゴール

- Firebase Auth/Identity Platformの置き換え。Cloudflare Accessや自前OIDCは使わない。
- curator(`scripts/curator/run-curation.sh`、systemd/launchd)のCloudflare移設。curatorはローカルのままで、接続先URLと資格情報だけを差し替える。
- 検索アルゴリズム(FTS5 trigram + BM25 + KG/PPR + RRF/rerank)の変更。
- telemetry保存期間・集計項目の変更。

### アンチゴール(動いても失敗とみなす状態)

- 有料plan(Workers Paid $5/月など)が必須になる構成。
- Workerに長期有効なGCPサービスアカウント鍵を置く構成。
- 記憶本文が失われる、又はMarkdown本文以外が本文の正本になる構成。
- 現行の認可境界(projectごとのmembership再評価、`__shared__` read-only、owner専用操作、curator専用の共有昇格)が緩む構成。

## 3. 制約

### Cloudflare Free planの制限(2026-11-28に公式文書で確認。詳細と出典は`docs/cloudflare-poc-results.md` 6章)

| 項目 | 想定する無料枠 | 設計への影響 |
|---|---|---|
| Workers リクエスト | 10万/日 | Static Assetsへのリクエストは課金対象外のため、UIはStatic Assetsで配信する |
| Workers CPU時間 | 1 invocationあたり10ms | Workerは認証・routing・軽いJSON処理だけを行い、検索・reindex・書き込みはDurable Objectへ委譲する |
| Worker script size | 非圧縮64MiB(2026-09に圧縮後3MBの制限は廃止)。起動時間1秒 | Next.js/OpenNextは使わない。PoCのWorker(MCP SDK、zod、jose、Hono込み)は非圧縮1.43MiB、起動50ms |
| Durable Objects (SQLite backend) | Free planで利用可。リクエスト10万/日、duration 13,000 GB-s/日、SQL rows read 500万/日・written 10万/日、storage合計5GB、1 objectあたり1GB | projectごとに1 DOとする。現行最大projectのmetadata・indexは数MB程度 |
| D1 | 読み取り500万行/日、書き込み10万行/日、5GB | 共通データとtelemetryを置く |
| R2 | 10GB、Class A 100万/月、Class B 1000万/月、egress無料 | Markdown本文を置く。アカウントへの支払い方法の登録が必要な場合がある |
| Cron Triggers | アカウントあたり5本 | TTL削除と孤立object掃除に使う |

### 既存方針で維持するもの

- Markdown本文が本文の唯一の正本である(`docs/reproduction-spec.md` 38行目)。DOのSQLiteとD1は本文全文を永続保存しない。FTS5は現行と同じく`content=''`のcontentless tableとする。
- Firestore path制約や`__shared__`→`_shared`写像はFirestore固有のため廃止するが、`__shared__` scopeの意味(read-only、curator専用write)は維持する。
- OAuthの仕様(DCRの`scope`/`application_type`、loopback callbackの検証、同意画面CSPの`form-action`、`MCP_PUBLIC_URL`基準のredirect)はそのまま移植する。
- MCP endpointはqueryなしの`POST /api/mcp`とし、`project_id` queryはHTTP 400、認証主体不在はHTTP 401、membership拒否はJSON-RPC tool error (`isError: true`)とする。
- 認証情報・`.env`をコミットしない。
- ユーザーへの文書は日本語で書く。

## 4. 検討した作り方(Approaches)

| 案 | 内容 | 判断 |
|---|---|---|
| 1. OpenNextでNext.jsをそのままWorkersに載せる | 既存コードを最も残せる | Workers Freeの3MB・10ms制限に当たる可能性が高く、Cloudflareを直接学ぶ機会も少ないため不採用 |
| **2. API/MCPを手書きWorker、UIをStatic Assets配信のSPAにする** | WorkerはHono、重い処理はDurable Object、UIはVite + React SPA | **採用**。無料枠と学習の両方の目的に合う。ユーザーが選び、Next.jsをやめることも承認した |
| 3. Workers Paidで案1を動かす | 最も楽 | 無料枠という目的に反するため不採用 |

データストアについては、ユーザーが「A: Firestore/GCSからD1・DO・R2へ移す」を選んだ。却下した「B: Firestore/GCSをREST APIで使い続ける」は、WorkersがWorkload Identity Federationもmetadata serverも使えず、長期有効なSA鍵が必要になるため不採用とした。

## 5. 全体構成

```
Codex / Claude Code ──POST /api/mcp──┐
ブラウザ(SPA) ──/api/*, /oauth/*────┤
curator(ローカル) ──/api/mcp─────────┤
                                     ▼
              Worker "ltm" (Hono, Workers Free)
              ├─ Static Assets: Vite + React SPA (dist/)
              ├─ 認証: Firebase ID token検証(jose + Google JWKS)、自前session cookie、PAT、OAuth access token
              ├─ D1 "ltm-core": users, projects, members, sessions, mcp_tokens, oauth_*, telemetry_events, rate_limits
              ├─ Durable Object "ProjectStore" (idFromName(project_id)、projectごとに1つ)
              │    └─ SQLite: memories metadata, tombstones, revisions, tags, links, supersedes,
              │               memories_fts(trigram, contentless), KG tables, maintenance_*, curation cursor/manifest
              ├─ R2 "ltm-markdown": <project_id>/memories/<name>/<sha256>.md (immutable)
              └─ Cron Triggers: telemetry/OAuth期限切れ削除、R2孤立object掃除
Firebase Auth / Identity Platform + Blocking Functions (GCP、変更なし)
```

### 5.1 Worker (Hono)

- 担当: routing、CORS/Origin検証、security headers・CSP、認証(principalの解決)、D1上のmembership/role判定、telemetry記録、Static Assetsのfallback。
- `wrangler.jsonc`の`assets`で`not_found_handling: "single-page-application"`とし、`run_worker_first`で`/api/*`、`/oauth/*`、`/.well-known/*`、`/assets/*`をWorkerへ通す。
- Web UI routeのログイン必須判定(現行`src/proxy.ts`)は、SPA側のrouterと`/api/*`側の401で行う。静的ファイル自体は秘密を含まないため公開してよい。
- project指定のあるtool callは、Workerでmembershipとtool別権限を確認したあと`ProjectStore` DOのRPCメソッドを呼ぶ。DOは呼び出し元を信頼し、認可を二重に実装しない。ただし`__shared__`のwrite可否はWorkerが判定した`grantsSharedWrite`をDOへ引数で渡し、DO側でも拒否する(防御の二重化)。

### 5.2 MCP処理の置き場所

- 第一案(PoCの結果、採用): WorkerでMCP SDKのWeb標準Streamable HTTP transport(stateless)を動かし、tool実装からDO RPCを呼ぶ。PoCのCPU時間は定常1〜3msだったが、新しいisolateの初回requestは9〜11msで上限付近だった(`docs/cloudflare-poc-results.md` 4章)。Phase 2では`McpServer`の構築とtool定義(zod→JSON Schema変換)をisolate単位でcacheし、17 toolsで再計測する。stagingの実測では初回が10msを超えたが、Error 1102と`exceededCpu`は0件だったので、第一案を維持する。どちらかが出たら、tool定義の変換を起動時へ移し、それでも出る場合に次の代替を採る(`docs/cloudflare-poc-results.md` 10.2節)。
- CPU時間の上限で実際に失敗する場合の代替: MCP JSON-RPCの処理全体を`McpRouter` DO(singleton又はUIDごと)へ移す。DOにはWorkersの10ms制限がかからない。
- 代替案を採る場合、`McpRouter`はsingletonにせず、認証済みprincipal(UID、又はPAT/maintenance token単位)ごとに`idFromName`で分ける。これで利用者間の直列化を避ける。DOリクエストは1回のMCP呼び出しにつき最大2回(router + ProjectStore)消費するが、想定規模では10万/日に十分収まる。
- 現行の`Mcp-Session-Id`(telemetry集計専用のUUID)は、`initialize`応答で発行してtelemetryに記録する挙動を維持する。sessionは認可に使わない。

### 5.3 ProjectStore Durable Object

- `env.PROJECT_STORE.idFromName(projectId)`でprojectごとに1インスタンス。`__shared__`も同じクラスの1インスタンスとする。
- 内蔵SQLite(`ctx.storage.sql`)に、現行`src/lib/db/schema.sql`のうちmemory・KG・maintenance系tableと、Firestore metadataが持っていたfield(R2 key、content hash、frontmatter由来metadata、status、revision)を持たせる。これがmetadataの正本になる。
- 意味検索のベクトル`memory_embeddings`も同じSQLiteに置く(2026-12-31追加。`2026-12-31-semantic-search-design.md`)。
- DOはリクエストを1本ずつ処理するため、`KeyedMutex`(`src/lib/lock/project-lock.ts`)を置き換える。ただし`await`中に別リクエストが割り込める点に注意する。R2の`await`をまたぐ一連の更新は、`blockConcurrencyWhile`又はDO内の明示的なキューで直列化する。
- 書き込み順序: (1) 本文をR2の新しいimmutable key(`sha256`入り)へ`put`する。(2) DO SQLiteのtransactionでmetadata・index・FTSを更新する。(3) 旧keyの削除は後回しにしてよい。(2)が失敗した場合、(1)の新objectは孤立objectとしてCronで掃除する(現行`reconcile-objects.ts`の考え方を引き継ぐ)。
- reindex: R2の`list`と本文の`get`からDO SQLiteのindexを作り直せるようにする(現行の「cacheが空でもreindexできる」契約を、正本metadataとR2の照合として維持する)。
- 共有集約の日次cursor、hash manifest、page outcomeは`__shared__` DOに保存し、本文は保存しない。

### 5.4 D1 "ltm-core"

- 現行の`src/lib/auth/schema.sql`(projects、project_members、mcp_tokens、oauth_*、oauth_rate_limits)をD1のschemaの土台にする。
- 追加するtable:
  - `users(uid, email, display_name, last_sign_in_at)`: 初回ログイン時と毎回のsession作成時にupsertする。member追加時のemail検索に使う(現行の`getUserByEmail`の代わり)。
  - `web_sessions(id_hash, uid, created_at, expires_at, revoked_at)`: 自前session cookieの失効管理に使う。
  - `telemetry_events`: 現行Firestore `telemetryEvents`と同じ集計fieldだけを持つ。本文・tool inputは保存しない。`expires_at`は400日後とし、Cronで削除する。
  - `maintenance_settings`と自動棚卸し履歴のうち、project横断で一覧するもの。project内で完結するものはDO側に置く。どちらに置くかはbuilderの判断に任せる。
- D1 migrationは`wrangler d1 migrations`で管理する。

### 5.5 R2 "ltm-markdown"

- key: `<project_id>/memories/<name>/<sha256>.md`(GCSの現行形式からprefixだけを外す)。
- 書き込みは`onlyIf`(etag)と`sha256`チェックサムを使い、`ifMatch`と`contentHash`の現行契約(`MarkdownWriteOptions`)を保つ。
- Workerからはbinding経由でアクセスし、S3 API鍵は発行しない。

### 5.6 認証

- **Firebase ID token**: ブラウザはFirebase JS SDKでログインし、ID tokenを`POST /api/auth/session`へ送る。Workerは`jose`でGoogleの公開鍵(`https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`)を使い、`iss`、`aud`(Firebase project ID)、`exp`、`auth_time`、`email_verified`、`@okakam.net` domainを検証する。JWKSはCache APIとisolate内メモリにキャッシュする。
- **Web session**: 検証に成功したら、ランダムな256bitのsession IDを`HttpOnly; Secure; SameSite=Lax`のcookieで返し、D1 `web_sessions`にはそのhashを保存する。期限は現行と同じ5日。ログアウトとOAuth grant失効画面から`revoked_at`を設定できる。署名鍵が要らないので、秘密情報を増やさずに済む。
- **PAT / OAuth access token**: 現行どおりtokenのhashをD1で引く。`LTM_MAINTENANCE_TOKEN`と`LTM_AUTO_MAINTENANCE_TOKEN`はWorkers Secretに置く。
- Blocking Functions(`functions/`)とIdentity Platformの設定は変更しない。Firebase Hosting等も使わない。
- サインインは現行と同じく、Googleは`signInWithPopup`、Email/Passwordは`signInWithEmailAndPassword`とする(`cloudflare/web/src/firebase-client.ts`)。redirect方式と`/__/auth/*`のproxyは使わない。新しい公開originは、Firebase AuthenticationのAuthorized domainsへ追加する。
- same-origin guard、owner再確認(設定更新・復元の直前にmembershipを再取得)は現行の仕様どおり移植する。

### 5.7 Web UI (Vite + React SPA)

- 現行のpage(`/`、`/dashboard`、`/projects`、`/search`、`/settings/tokens`、`/p/[slug]/...`、`/sign-in`、`/sign-up`)をclient-side routing(React Router等)で再現する。
- `src/components/`のReact componentはできるだけ流用する(Phase 6aで`cloudflare/web/src/components/`へ移し、SPAだけが使う)。Server Componentでデータを読んでいた箇所は、`/api/*`のJSON APIを呼ぶ形に書き換える。現行に存在しない読み取りAPI(記憶一覧・詳細、Dashboard集計、KG view、検索)を新設する。
- OAuth同意画面(`/oauth/authorize`)は、CSPの`form-action`をtransactionごとに変えるため、SPAにせずWorkerがHTMLを返す。

### 5.8 出典URL取得(source fetcher)のSSRF対策

現行の`src/lib/maintenance/source-fetcher.ts`は、`node:dns`で名前を解決し、解決後のIPがpublicか検証し、`node:https`の接続先をそのIPに固定している(DNS rebinding対策)。WorkersではDNS解決も接続先IPの固定もできないため、次の方針に置き換える(設計者の判断)。

- Workersの`fetch`はCloudflareのedgeから出て、利用者の私設網やクラウドのmetadata serverには届かない。現行が守っていた主な脅威(Cloud Runからの内部アドレス・metadata serverへの到達)は、構造的になくなる。
- それでも次の制限は維持する。`https:`だけを許可する。IPリテラル(IPv4/IPv6)・`localhost`・`.local`・`.internal`・単一ラベルのhostを拒否する。redirectは`redirect: "manual"`で受け、各hopのURLを同じ規則で再検証する(上限回数も現行を維持)。応答サイズと時間の上限を維持する。
- 残るリスク(DNS rebindingで解決先がprivate IPになっても、Cloudflare edgeからはそこに到達しない)を、本節に記録して受け入れる。
- 現行の単体テストのうち、DNS解決・IP固定に依存するものは、上の規則のテストに置き換える。

### 5.9 Cron Triggers

1. 毎日: `telemetry_events`、OAuthの期限切れcode/token/rate limit、`web_sessions`の期限切れ行を削除する。
2. 毎日: R2の孤立object(どのDOのmetadataからも参照されないkey)を、作成から24時間以上経ったものに限って削除する。
3. 予備(PoCで必要になれば): DOの整合性チェック。

curatorの日次実行は引き続きローカルのtimerで行い、Cloudflare Cronは使わない。

## 6. データ移行

旧Vercel→GCP移行時の「fresh start」方針は今回適用しない。本番データを移す。

1. **export**(GCP側、ローカルから実行): GCSの全Markdown object、Firestoreの全collection(projects/members/memories/names/tombstones/revisions/maintenance/curation/mcpTokens/telemetryEvents。OAuth関連は対象外)をJSONLとMarkdownファイルへ書き出す。ユーザーの`gcloud`認証で実行し、SA鍵は作らない。
2. **import**: R2の本文、各`ProjectStore` DOの文書、D1の共通データの順に入れる。R2とDOへは、専用のsecret `LTM_MIGRATION_TOKEN`だけを受け付ける取り込みAPI(`/api/migration/*`)からpage単位で入れる。既存のmaintenance tokenでは開かず、secretを消すとAPIは404になる。D1へはwranglerで直接入れる。D1に`projects`が1件でもあれば書き込みは409になるので、D1を最後に入れた時点で取り込みは閉じ、切替後に古いデータで上書きできない。D1へ入れる前に、R2とDOの内容を書き出しと照合する。
3. **verify**: project別の記憶件数、name一覧、content hash、tombstone、membership、PAT件数、telemetry件数を旧新で比較し、全一致で合格とする。どこからも参照されていないGCS objectは移さず、件数だけを記録する。削除済みの記憶(tombstone)の本文は削除時に消えているので、存在を求めない。
4. telemetryは移行対象とする(400日保存の方針を維持)。PoC時点の件数は326件で、D1の書き込み上限(10万行/日)に対して1日で投入できる。切替時点で10万行に近づいている場合だけ、数日に分けて投入する。

### 6.1 公開URLの変更(ユーザー決定)

公開URLは`ltm.okakam.net`から`https://<worker名>.<account subdomain>.workers.dev`へ変える。`okakam.net`のDNSはCloudflareへ移さない。この決定から次のことが決まる。

- `MCP_PUBLIC_URL`(OAuth issuer、resource URL)が変わるため、OAuth client・grant・authorization code・access token・refresh tokenは**移行しない**(設計者の判断)。Codex(`codex mcp login long-term-memory`)とClaude Code(`/mcp`の`Authenticate`)は、新URLでMCP登録とDCR/OAuthをやり直す。
- PATのhashは移行し、有効なまま使えるようにする。curatorと手動smokeは接続先URLだけを差し替える(`scripts/curator/`、systemd/launchdの設定、`docs/mcp-config.cloud-run.json`の後継ファイル)。
- `setup_client_environment`が返すguide・assetsにURLが含まれていれば、新URLへ更新し、asset hashを更新する。
- Firebase AuthenticationのAuthorized domainsに、新しい`workers.dev`のhostを追加する。`MCP_ALLOWED_ORIGINS`も新originに揃える。
- `ltm.okakam.net`のCloud Run domain mappingは、Phase 6の後片付けまで残す(ロールバック先)。MCPのPOSTは別originへredirectできないため、旧URLから新URLへの転送は行わない。

### 6.2 停止時間と巻き戻し(ユーザー決定)

- 切替時は数時間の書き込み停止を許容する。差分同期や二重書き込みは作らない。停止は、アプリのmaintenanceモードではなく、Cloud Runのingressを`internal`にして行う。読み取りも止まるが、本番コードを変えずに済み、切替後に古いURLへ書き込む事故も防げる。自動deployで戻らないように、先にrepository variable `CLOUD_RUN_DEPLOY_ENABLED`を`0`にする。
- telemetryは移行する。D1の書き込み上限(10万行/日)に当たる件数の場合は、切替後に古いものから数日に分けて投入する。投入が終わるまでDashboardの過去分が欠けることを許容する。
- 切替後にCloud Runへ戻す場合、切替後に新環境へ書き込まれた記憶は捨てる。逆移行の仕組みは作らない。巻き戻しは切替後数日以内の重大障害に限り、失われた記憶は新環境のexport(R2のMarkdown)を見て手作業で再登録する。

## 7. 段階計画

| Phase | 内容 | 完了条件 |
|---|---|---|
| 0. PoC | 現行本番データの規模(project別のmemory件数、Markdown合計サイズ、tombstone/revision件数、telemetryEvents件数)を計測し、無料枠(R2 10GB、DO 5GB、D1書き込み10万行/日)に対する余裕を記録する。続けて`wrangler`の雛形、Hono Worker、Static Assets、DO SQLiteのFTS5 trigramによる日本語検索、MCP SDKのstateless通信、joseによるFirebase ID token検証、bundle size・CPU時間の計測 | データ規模と3MB・10msに収まる(又は5.2の代替で収まる)ことを数値で記録する。無料枠に収まらないと判明した場合はPhase 1へ進まず、有料planへ切り替えずに本書を改訂する(アンチゴール)。FTS5 trigramが使えない場合は検索方式を再設計して本書を改訂する |
| 1. コア移植 | `src/lib`のドメインロジック(memory service、rerank、graph、maintenance、curation、OAuth service)を、Node API(`node:fs`、`better-sqlite3`、`firebase-admin`)から切り離してWorkersで動かす。store interfaceにD1/DO/R2実装を追加する | 既存の単体テストがWorkers実装に対しても通る |
| 2. API・MCP・認証 | Hono routes、MCP 17 tools、OAuth、session、PAT、telemetry | `cloud-run-smoke.ts`相当のsmokeがローカル(`wrangler dev`)で通る |
| 3. UI | Vite + React SPAと新設の読み取りAPI | 全画面の手動確認 |
| 4. staging | staging Worker(別名、別D1/R2/DO namespace)へdeployし、Codex・Claude CodeのOAuth同意とcallbackを実機で確認 | smokeと実機のOAuthがPASS |
| 5. 本番移行 | Cloud Runの停止(ingressを`internal`)→ export → import(R2 → DO → 照合 → D1)→ verify → smoke → 新URLの案内 | verifyが全一致、smokeがPASS |
| 6. 後片付け | 2週間問題がなければCloud Run、GCS bucket、Firestoreの非認証データ、WIF、Artifact Registry、関連Secretを削除。`AGENTS.md`、`docs/reproduction-spec.md`、`docs/`配下のデプロイ文書、`.devcontainer`(`wrangler`追加)、GitHub Actions(`wrangler deploy`)を更新 | 文書とCIが新構成に一致 |

新URLの案内では、Codex・Claude Codeの再登録と再認証、curatorの接続先URL差し替えを行う。

ロールバック: Phase 5の後2週間はCloud RunとGCP上のデータを残す。切替後の書き込みは捨てる(6.2)。

## 8. 開発・CI

- ツール: `wrangler`(devDependency)、`@cloudflare/vitest-plugin`でWorkers実行環境のテストを書く。Node.js 24とpnpmは維持する。
- `cloudflare/`は独自の`pnpm-workspace.yaml`(`allowBuilds`でesbuild・workerdを許可)を持つworkspace rootである。pnpm 11では`--ignore-workspace`を付けるとこの設定が読まれず、build scriptが拒否されて`pnpm-workspace.yaml`がplaceholderに書き換わる。`pnpm --dir cloudflare <cmd>`又は`cloudflare/`内で`--ignore-workspace`なしに実行する(`functions/`とは扱いが異なる)。
- GitHub Actions: `main`へのmerge後、verify job → `wrangler deploy`(Cloudflare API tokenはEnvironment secret)。手動dispatchもmainだけ、同時実行禁止という現行ルールを維持する。
- ローカル開発は`wrangler dev`(Miniflare)で、D1/R2/DOのローカル実体を使う。Workerは実質的に`AUTH_REQUIRED=1`を前提にする(`wrangler.jsonc`と`.dev.vars.example`も`1`)。`AUTH_REQUIRED=0`は共有codeの一部にしか効かず、Workerでは中途半端に開く(9章「Cloud RunとWorkerの挙動差」)ため、ローカルでも使わない。ローカルの認証済みsessionとPATは`cloudflare/scripts/dev-bootstrap.mjs`で作る。
- 既存の`local`ストレージモード(`LTM_STORAGE_DRIVER=local`、ファイルシステム)は廃止し、ローカルもMiniflareに一本化する(builder判断で残してもよいが、二重実装の保守コストを考えて廃止を推奨)。

## 9. 決めたこと / builderに任せること

### ユーザーが決めたこと

- 移行先はCloudflare、無料枠に収める、学習目的もある。
- 認証はFirebase Authを維持する。
- データはD1/DO/R2へ移す(案A)。
- 構成は案2(手書きWorker + SPA)。Next.jsは廃止してよい。
- 公開URLは`workers.dev`へ変え、`okakam.net`のDNSは移さない。
- 切替時は数時間の書き込み停止を許容する。telemetryは移行する。巻き戻すときは切替後の書き込みを捨てる。

### 設計者(Claude)の判断

- UIはVite + React SPA、API/MCPはHono。
- Markdown本文はR2を正本とし、metadataの正本はprojectごとのDO SQLiteに置く。
- Web sessionはD1管理のランダムIDのcookieとする(署名鍵を持たない)。
- member追加時のemail検索は、ログイン時にupsertするD1 `users`で行う。一度もログインしていない人はmemberに追加できない(現行も、Firebaseに登録済みのユーザーしか追加できない)。
- curatorはローカルのまま。
- OAuth client・grant・tokenは移行せず、全クライアントが新URLで再認証する(PATは移行する)。
- 出典URL取得のSSRF対策は5.8の規則に置き換え、DNS rebindingの残存リスクを受け入れる。
- MCP処理をDOへ寄せる代替案では、routerをprincipalごとに分ける。
- Phase 0で現行データの規模を測り、無料枠に収まらなければ設計を改訂する。
- ローカルストレージモードは廃止を推奨。
- Phase 1(2026-12-20)で次を決めた。
  - `cloudflare/`は`src/lib`を`@/`で直接importして共有する。Workersから読むmoduleは、Node専用の既定配線(firebase-admin、better-sqlite3、`node:fs`等)を別moduleへ分け、`src/lib/workers-safe.ts`の一覧をルートの`tests/lib/workers-safe.test.ts`がimport graphで検査する。
  - 記憶metadata・maintenance・curationは、既存の`FirestoreMetadataStore`・`FirestoreMaintenanceStore`・`FirestoreCurationStore`をそのまま使い、`FirestoreGateway`をDO SQLiteの文書表(`ltm_documents`)で実装する。検索indexは既存の`IndexStore`とschemaをDO SQLiteへ置く。
  - DO SQLiteはSQLの`BEGIN`・`SAVEPOINT`を拒否するため、`IndexStore.transaction`の入れ子をsavepointの意味に定める(DOは`storage.transaction`の入れ子、better-sqlite3は`SAVEPOINT`)。reindexのmemory単位rollbackはこれで表す。
  - D1には対話的なtransactionがないため、原子性は条件付き`UPDATE … RETURNING`の1文か`batch`で保証する。code・authorization transactionの消費とrefresh rotationは、同時実行でも成功が1本だけになることを契約testで確認した。
  - `src/lib`の`node:crypto`を使うため`nodejs_compat`を有効にした。
  - PoCのseed route(`/api/poc/seed`)と負荷計測scriptは削除した。MCPのPoC tool(`poc_search`)はPhase 2で17 toolsに置き換える。
  - Markdown本文はfs実装とR2実装で共有する契約testを作らず、R2実装はGCS実装と同じ意味(条件付き書き込み、存在しないkeyの例外)をtestで確認した。
  - Cloud Runの`/tmp`揮発を前提にした契約test(新しいinstanceでcacheを再構築する)は、DO SQLiteが永続なのでworkerdでは実行しない。
- Phase 2(2026-12-20、計画`docs/superpowers/plans/2026-12-20-cloudflare-api-mcp-auth.md`)で次を決めた。
  - **handlerの共有**: route handlerの本体は`src/lib/http/*`(Workers-safe)に置き、`HttpDeps`(認証store、web session、memory、OAuth、telemetry等)を受け取って`Request`から`Response`を返す。Next.jsのroute(`src/app/**/route.ts`)は`nodeHttpDeps()`を、Honoのroute(`cloudflare/src/routes/*`)は`workerHttpDeps()`を渡すだけの配線にする。Cloud Runの挙動(status code、header、JSON)は変えず、`tests/app/*`は無変更で通る。
  - **`MemoryServicePort`と`DoMemoryRouter`**: MCP tools・`MaintenanceServiceCore`・`CurationService`は`MemoryServicePort`(`src/lib/memory/port.ts`)だけに依存する。Workerでは`DoMemoryRouter`(`cloudflare/src/memory/router.ts`)が、引数のproject IDごとに`ProjectStore` DOへ転送する。転送できるmethodは表(`cloudflare/src/memory/methods.ts`)で列挙し、`__shared__`への書き込みはWorkerが判定した`grantsSharedWrite`がないとDOへ届ける前に拒否する。DOも同じ値で再び拒否する。複数projectにまたがる`list_projects`・`find_related`・引数なしの`reindex`・共有昇格は、projectごとにDOを呼び分ける。D1にないprojectはDOへ到達させない。D1にあってDOに未作成のprojectは、最初の呼び出しでD1のownerを使って`ensureProject`し、1回だけ再試行する。
  - **D1の新しい表**(`cloudflare/migrations/0002_web.sql`): `users`(一度Webでログインしたuser。emailは小文字でUNIQUE)、`web_sessions`(cookie値のSHA-256の小文字hexだけを`id_hash`に持つ。IDは32 byteの乱数のbase64url)、`telemetry_events`(集計fieldと`expires_at`だけ)。自動棚卸しの設定・履歴・revisionはD1に置かず、projectごとのDO(`maintenanceStore`)とR2に置く。
  - **telemetryの停止範囲**(R6): 書き込みに失敗したstoreを以後使わない仕組みは、module全体ではなくstore instance単位にする。Cloud Runはstoreが1つなので従来どおりprocessの寿命の間止まる。Workerはrequestごとに`D1TelemetryStore`を作るので、D1の一時的な失敗はそのrequestの記録だけを止める。書き込みは`ctx.waitUntil`へ渡し、2秒で打ち切る。
  - **CPU時間**(Task 5): `tools/list`のzod→JSON Schema変換はisolate単位でcacheする(`src/lib/mcp/tool-list-cache.ts`)。`McpServer`はrequestごとに作る。`wrangler dev`では、新しいisolateの初回requestが21〜34 msで、10 msを恒常的に超えた。後続は中央値3 ms・最大5 msである。PoCのローカル/本番比(約2倍)で換算すると、本番の初回は約10〜17 msの見込みになる。
  - **5.2は第一案(WorkerでMCPを処理する)を維持する**(USER-DECISION-1、2026-12-30に解消)。stagingの実測で、Error 1102と`exceededCpu`が0件だったためである。ただし初回のCPU時間は公称の10 msを超える(`docs/cloudflare-poc-results.md` 10.2節)。1102が出たら、(1) tool定義の変換を起動時へ移す、(2) `McpRouter` DOへ移す、の順に検討する。
  - Workerは、`handleMcpPost`が認証と`canWriteShared`の判定を終えてから、`svc`をfactoryとして呼ぶ。判定結果は、そのまま`DoMemoryRouter`の`grantsSharedWrite`になる。
  - MCPの設定はvars(`AUTH_REQUIRED`、`MCP_OAUTH_ENABLED`、`MCP_PUBLIC_URL`、`MCP_ALLOWED_ORIGINS`、`LTM_CURATOR_USER_ID`、`FIREBASE_*`等)とsecrets(`LTM_MAINTENANCE_TOKEN`、`LTM_AUTO_MAINTENANCE_TOKEN`)で渡す。どちらも`nodejs_compat`で`process.env`に入り、共有codeはそこから読む。`wrangler.jsonc`には空値かdummyだけを書き、ローカルは`cloudflare/.dev.vars`(`.dev.vars.example`から作る。commitしない)で渡す。
  - **出典URL取得**(5.8): Content-Typeの検査・charsetの復号・HTMLのテキスト化は`src/lib/maintenance/source-text.ts`をCloud RunとWorkerで共有し、同じ応答から同じcontent hashにする。Workerだけの規則は`cloudflare/src/maintenance/source-fetcher.ts`に置く。
  - **Cron**(5.9): `17 3 * * *`(UTC)に1日1回動かす。D1の期限切れ行(`telemetry_events`、OAuthのtransaction・code・access token・refresh token・rate limit、`web_sessions`)を表ごとに1文で削除し、1表の失敗で他の表を止めない。R2の孤立objectは、D1の`projects`にあるprojectと`__shared__`のprefixだけを対象にし、作成から24時間以上経った`.md`のうちDOの`referencedContentKeys`に含まれないものを、1回1,000件まで削除する。DOを呼べなかったprojectは丸ごと飛ばし、未初期化のDOは例外にして空扱いしない。
  - **web sessionとemail衝突**(R7): ログイン時に`users`のemailが別のuidに登録済み(`UserEmailConflictError`)なら、Firebaseで本人確認は済んでいるのでログインは成功させ、`users`の更新だけを飛ばしてwarningを出す(logにemailを出さない)。古い行が残る間は、emailでのmember追加が古いuidを指す。古い行は、古いuidの資格情報を失効させてから運用で消す(手順は`cloudflare/README.md`の「emailを別の人へ割り当て直す」)。
  - **OAuth tokenのrotationと失効**: D1ではrotationが「旧tokenの確保」と「新tokenの挿入」の2回に分かれ、間に接続の失効が入りうる。新tokenは`oauth_grants`が有効なときだけ挿入し、挿入できなければ`invalid_grant`にする。tokenの読み取りも`oauth_grants.revoked_at`を反映し、失効した接続のtokenは行が残っていても使わせない。
  - **ローカルsmoke**: `cloudflare/scripts/dev-bootstrap.mjs`は裏口のrouteを作らず、ローカルD1へsmoke用userとweb session(hashだけ)を入れ、そのcookieと`Origin`で実際のweb API(`POST /api/projects`、`PATCH /api/projects/smoke/maintenance`、`POST /api/auth/tokens`)を呼んでPATを作る。最後にsessionを失効させる。`scripts/cloud-run-smoke.ts`は変えずに`wrangler dev`へ向けて通した(`docs/cloudflare-poc-results.md` 8章)。
- Phase 3(2026-12-29、計画`docs/superpowers/plans/2026-12-29-cloudflare-spa.md`)で次を決めた。結果は`docs/cloudflare-poc-results.md` 9章。実在するFirebaseアカウントでのGoogleログインは確認済みで、Email/Passwordのログインは未確認である。
  - **読み取りAPI**: Workerだけが持つ。handlerは`src/lib/http/view-handlers.ts`、応答型は`src/lib/http/view-types.ts`、配線は`cloudflare/src/routes/views.ts`に置く。認証は`ltm_session` cookieだけで、応答は`cache-control: no-store`。project単位の読み取りはrequestごとに`assertProjectAccess`を通し、memberでないprojectと存在しないprojectは同じ403を返す。本文を返すのは記憶の詳細だけである。
    - `GET /api/auth/me`(本人のUIDと、`__shared__`の管理を表示してよいか)
    - `GET /api/views/projects`(読めるprojectの一覧)
    - `GET /api/views/projects/:id`(種別ごとの件数)
    - `GET /api/views/projects/:id/memories?type=&tag=`(一覧)
    - `GET /api/views/projects/:id/memories/:name`(本文を含む詳細)
    - `GET /api/views/projects/:id/graph`(knowledge graph)
    - `GET /api/views/search?q=`(読める全projectの検索)
    - `GET /api/views/dashboard?days=&project=`(利用状況の集計)
  - **Dashboardの集計はDurable Object**(`DashboardAggregator`、利用者ごとに1つ): 数千行の集計はWorkerの10 msに収まらない。実装前の試作で、集計(JSON parseを除く)はNode.jsの中央値で1,000行3.1 ms、5,000行12.5 ms、20,000行54.8 ms、D1応答相当のJSON parseは5,000行で6.3 msだった。DOはD1の`telemetry_events`を読むだけで何も保存しない。認可はWorkerのhandlerが済ませ、DOは受け取った`scope`を信頼するので、`projectIds`と`userId`は`AuthorizedDashboardScope`型で必須にする(`loadDashboard`は省略すると全件を数えるため、省略を型検査で拒否する)。
  - **画面JSXの共有**: 画面のJSXは`src/components/views/`へ切り出し、Next.jsのpageと`cloudflare/web/`のSPAが同じcomponentを使う。データの取得はpageとSPAのloaderが行う。共有componentが使う`next/link`と`next/navigation`は、Viteのaliasとtsconfigの`paths`で`cloudflare/web/src/shims/`(React Router)へ差し替える。Phase 6でNext.jsを削除するときに、componentのimportを`react-router`へ置き換えてshimを消す。→ Phase 6a(`docs/superpowers/plans/2026-12-30-remove-nextjs.md`)で解消した。componentは`cloudflare/web/src/components/`へ移り、shimはない。
  - **bundleは分割しない**: 1ファイルなら、deploy後に古い画面が消えたchunkを読みに行かない。実装後のJSは878.66 kB(gzip 270.23 kB、`vite build`の表示)である(計画時の試作は703 KBと見積もっていた)。
  - **buildとCSP**: `build:web`は`NODE_ENV=production`に固定する(開発コンテナは`development`を設定しており、そのままではViteが開発用のReactを出力する)。zodの`new Function`の試行がCSP違反になるので、`cloudflare/web/src/zod-jitless.ts`を`main.tsx`の最初のimportにする。
  - **CF-11は解消した**: Static Assetsの応答には`cloudflare/web/public/_headers`でWorkerと同じsecurity headerとCSPを付ける。値の一致は`cloudflare/web/test/headers.test.ts`が検査し、`wrangler dev`のHTMLとJSの応答に付くことを確かめた。

### Cloud RunとWorkerの挙動差(Phase 2)

Cloud Runの挙動は変えていない。Workerだけが次のように振る舞う。Phase 5の切替で利用者から見える差になりうるので、Phase 3以降で揃えるかどうかを判断する。

- 認証・web session(Task 4)
  - Workerのweb API(`/api/*`のうち`/api/mcp`以外)は`ltm_session` cookieだけで認証し、Bearer(PAT・OAuth access token・Firebase ID token)は401にする。Cloud RunはFirebase ID tokenのBearerも受け付ける。`/api/mcp`は逆にBearerだけを使い、cookieを見ない。
  - `POST /api/auth/session`(ログイン)と`DELETE /api/auth/session`(ログアウト)にもsame-origin guardをかける。Cloud Runはかけていない。
  - Firebase ID tokenの`email_verified`がtrueでなければ401にする。Cloud Runより厳しい。
  - 状態を変える`/api/*`(POST・PUT・PATCH・DELETE)の別origin・Originなしは、handlerへ届く前にmiddlewareが403 `forbidden`(`cache-control: no-store`)を返す。Cloud Runはhandlerの`assertSameOrigin`で拒否し、本文はrouteごとに違う(`project access denied`等)。statusは同じ。
- OAuth authorization server(Task 6)
  - 同意のPOST(`/oauth/authorize`)にもsame-origin guardをかける。Cloud RunはCSRF token(double-submit cookie)と`SameSite=Lax`だけで守る。
  - rate limitの接続元IPは`CF-Connecting-IP`(なければ1つの鍵`unknown`)を使い、`X-Forwarded-For`は使わない。Cloud Runは`X-Forwarded-For`の先頭を使う。
  - HSTSを常に付ける。Cloud Runは`NODE_ENV=production`のときだけ付ける。
  - 共通security header・CSPは、Workerを通る応答だけに付く。`run_worker_first`でないStatic Assets(SPAの画面)には、Phase 3で追加した`_headers`が同じ値を付ける(CF-11、解消済み)。
  - 定義していないmethod(例: `GET /oauth/token`、`PUT /api/mcp`)はJSONの404にする。Next.jsは405を返す。
  - transaction・CSRF cookieには常に`Secure`を付ける。
- project・member・棚卸し・記憶編集のAPI(Task 7)
  - 別originの状態変更は上記のmiddlewareで403 `forbidden`になる。
  - web APIはcookieだけを受け付ける(Firebase ID tokenのBearerは401)。
  - 定義していないmethodはJSONの404(Next.jsは405)。
  - project作成はD1へ書いたあとDOの`ensureProject`も呼ぶ。DOの失敗は許容し、`DoMemoryRouter`が最初の書き込みで補う。
  - member追加のemail検索と表示emailは、D1の`users`(一度Webでログインした許可domainのuser)だけを見る。Cloud RunはFirebase Adminの`getUserByEmail`を使うので、ログインしたことのないFirebase userも追加できる。
  - 自動棚卸しの設定・履歴・revisionはProjectStore DO(SQLite)とR2(`<project>/maintenance/revisions/...`)に置く。Cloud RunはFirestoreとGCS(`<prefix>/<project>/...`)に置く。
  - DO RPCを越えた例外はclassを失うため、handlerはnameでも判定する(cursor、conflict)。観測できる挙動は同じ。
  - 棚卸し設定の更新はどちらも`PATCH /api/projects/:id/maintenance`である(差ではない)。
- MCP(Task 2)
  - `MemoryServicePort.listProjects`(principalなしの`list_projects`と`maintenance_list_projects`の元になる一覧)は、D1の全project(記憶が0件のものも)と`__shared__`を常に返す。Cloud Runの`CloudMemoryService.listProjects`は記憶のあるprojectだけを返す。D1のproject数だけDO呼び出しも増える。
- ログアウト・cookie・`AUTH_REQUIRED`(Phase 2の最終レビュー)
  - `DELETE /api/auth/session`はD1の`web_sessions`の行を失効させるので、同じcookie値はその時点から401になる。Cloud Runの`revoke`は何もせず、Firebaseのsession cookieは期限(5日)まで有効なままである(cookieを消すだけ)。
  - ログアウトは、D1の障害で失効に失敗しても204とcookieを消す`Set-Cookie`を返す(logにはerrorのnameだけを出す)。browserのcookieは消えるが、D1の行は期限まで有効なまま残りうる。共有handlerの変更だが、Cloud Runの`revoke`は失敗しないので挙動は変わらない。
  - `ltm_session` cookieには常に`Secure`を付ける(`cloudflare/src/deps.ts`の`secureCookies: true`)。`http://localhost`で`Secure` cookieを受け付けるかはbrowserによるので、ローカルのWeb UI確認ではbrowserを選ぶ。Cloud Runは`NODE_ENV=production`のときだけ付ける(`src/lib/http/deps-default.ts`)。
  - `AUTH_REQUIRED=0`(正確には未設定を含む`1`以外)は、Workerでは一部にしか効かない。Cloud Runはweb APIもlocal user(`LTM_LOCAL_USER_ID`、既定`local-user`)として通す。Workerは次のようになる(2026-12-23にworkerdで確認)。このためWorkerは`AUTH_REQUIRED=1`だけを前提にし、ローカル開発も`1`とdev-bootstrapで行う。
    - `/api/mcp`: 共有の`handleMcpPost`とtool contextが認証とmembershipの確認を省くので、credentialなしで全projectを読み書きできる(`MCP_OAUTH_ENABLED=0`のとき。`1`なら`getOAuthConfiguration()`が例外になり500を返す)。`__shared__`へは、curatorのPATがなくても`LTM_MAINTENANCE_TOKEN`だけで書ける。
    - `PUT`・`DELETE /api/memories/:id`: sessionもmembershipも確かめず、local userとして通る(same-origin guardと`__shared__`の拒否は残る)。
    - `/api/projects`(memberを含む)・`/api/auth/tokens`・`/api/auth/oauth-grants`: `WorkerWebSessions.principal`が`AUTH_REQUIRED`を見ないので、cookieがなければ401のままである。
    - projectの棚卸しAPI(設定・履歴・復元): cookieがなければ401、あってもuidがlocal userでなければ、projectのownerでも403になる。`__shared__`の履歴と復元requestは、`AUTH_REQUIRED`に関係なくcurator UIDだけが使える。
- 出典URL取得とCron(Task 8)
  - Workerだけ、`localhost`・`*.localhost`・`*.local`・`*.internal`・単一ラベルのhostを名前で拒否する(末尾のdotは1つ外して比べ、空ラベルは`unsupported_url`)。Cloud RunはDNSの解決結果(publicなIPか)で判定する。
  - 本文の読み取り中の例外は、Workerでは`network_error`、Cloud Runでは`parse_error`(decompressの失敗等)になる。
  - Workersの`fetch`はgzip・brを自動で解凍する前提で、サイズ上限は解凍後に読んだbyte数で数える。deflateの自動解凍はtestで確かめていない。
  - Cronは期限切れのOAuth refresh tokenの行も削除する。そのため、rotation済みrefresh tokenの再利用検出(family失効)は期限(30日)までで終わり、それ以降の提示は単なる不正tokenとして扱われる。Cloud RunはOAuth tokenを削除しない。

### Cloud RunとWorkerの挙動差(Phase 3の画面)

- Workerの`/`は、本人がmemberのprojectと`__shared__`を、記憶が0件でも表示する。Cloud Runは記憶のあるprojectだけを表示する。
- project画面(`/p/:slug`)の種別ごとの件数は、500件で頭打ちにならない。Cloud Runは種別ごとに500件まで数える。
- 種別もtagも指定しない記憶一覧は、合計2,500件までを返す。Cloud Runは種別ごとに500件までである。
- 未ログイン時の移動先は、`?redirect=`のない`/sign-in`である。
- 手で入力した`/dashboard?days=`(値が空)は、SPAでは30日、Cloud Runでは1日になる。
- 既知の制限(Cloud Runと同じ): sessionの確認自体が失敗すると(D1の障害など)、APIは401を返し、SPAは`/sign-in`へ移る。

Next.jsと共有するcomponent・CSSの不具合(両方で起きうる)は、`docs/cloudflare-poc-results.md` 9.3節に記録した。扱いはユーザーの判断を待つ。

### 後続Phaseへの持ち越し(Phase 3で判明)

- 記憶の一覧のCPU時間(Phase 4で一部確認): stagingの300件で、Workerは中央値3 msだった。DOは、graph・検索と合わせた値(最大7 ms)だけがある(`docs/cloudflare-poc-results.md` 10.3節)。2,500件はstagingでは測っていない。Phase 4のTask 3で、置き換え済みの対応表の結合順の固定と、tags・linksのまとめ読みを行い、ローカルのwall時間は同じデータで約2.2秒から約66 msになった(`docs/cloudflare-poc-results.md` 9.7節)。
- `/graph`とtagで絞り込んだ一覧には、行数の上限がない(未対応)。300件のgraphのCPU時間は、Workerで中央値3 msだった。
- Dashboard(Phase 4で確認済み): DOのCPU時間は中央値4 ms、D1の読み取りは1回あたり平均719行だった。読み取り行数は利用履歴の件数に比例する(`docs/cloudflare-poc-results.md` 10.3節)。
- 検索は、読めるprojectごとにDOを2回呼ぶ(Phase 4で確認、現状維持)。WorkerのCPU時間は2 projectで中央値3 ms、28 projectで12 msだった。20 projectに近づいたら、`stats`の呼び出しを省く(`docs/cloudflare-poc-results.md` 10.3節)。
- 存在しない`/assets/*`は404(`no-store`)で返す(Phase 4で対応済み)。`/assets/*`だけは`run_worker_first`でWorkerを通し、`cloudflare/src/routes/assets.ts`がSPA fallbackのHTMLを404へ置き換え、実在するfileに1年の`immutable`を付ける。assetの読み込みもWorkerのrequest数に数えられる。

### 後続Phaseへの持ち越し(Phase 2で判明)

- CF-8(Phase 4で判断、未測定。対応なし): Firebaseの公開鍵(JWKS)のcacheに使うCache APIは、`workers.dev`では効かない可能性がある。公式資料に明記がなく、stagingでも効いているかは測っていない。効かなくても、新しいisolateが公開鍵を1回取り直すだけで、stagingのログインは成功している。
- CF-9・CF-13(Phase 4で確認、対応なし): `maintenance_list_projects`はDO呼び出しが2N+1(Nはproject数)、Cronは本文のあるprojectごとに最大約3回(R2 list・DO・delete)になる。stagingで、1回に55件と56件のDO呼び出しが成功したので、Free planの50/invocationには数えられないと判断し、Cronの開始位置を回す処理は作らない。多数のprojectを巡回するCronは実機では通していない(`docs/cloudflare-poc-results.md` 10.4・10.5節)。
- CF-10(Phase 4で対応済み): `MCP_OAUTH_ENABLED`は既定`0`だが、deploy用の設定では必ず`1`になる。`MCP_PUBLIC_URL`には、portなしのHTTPSの`publicUrl`を入れる。
- CF-11(Phase 3、解消済み): Static AssetsのSPAの応答には、`cloudflare/web/public/_headers`でsecurity header・CSPを付ける。
- CF-12(Phase 5): データ取り込みの順序。R2へ本文をuploadしてからDOへmetadataを取り込むまでに24時間を超えると、D1に登録済み・DO初期化済みのprojectでは本文が孤立objectとしてCronに消される。取り込み中はCronを止めるか、D1とDOを先に揃えてからR2を入れる。また、Cronの`referencedContentKeys`呼び出しは、一度も使われていないprojectのDOにも空のstorageを作る。
- T7-M4(Phase 4で対応済み): 上記のとおり`AUTH_REQUIRED`が`1`でないWorkerは一部のAPIを認証なしで開く。そこで`cloudflare/src/routes/deploy-guard.ts`が、`AUTH_REQUIRED`が`1`でないときは、hostが`localhost`・`127.0.0.1`でないrequestを503(`server_misconfigured`)で止める。`cloudflare/scripts/deploy-config.mjs`も、deploy用の設定の`AUTH_REQUIRED`と`MCP_OAUTH_ENABLED`を必ず`1`にする。
- 既存の不具合(USER-NOTE-1、Cloud Runにもある): `last_checked_at`のないURL出典を持つ記憶を、bodyを変えずに書き直す(`update_memory`、棚卸しのarchive等)とYAMLExceptionになっていた。`parseMemoryString`が未確認の出典に`last_checked_at: undefined`を付けていたのが原因で、keyを付けないように直した(`bugfix/url-source-yaml-undefined`)。

### builderに任せること

- Hono以外のrouter、React Router以外のrouterの採用可否。
- D1とDOのどちらに置くか未指定のmaintenance系table。
- テストの移植単位と順序。
- PoCで判明したCPU時間に応じた、MCP処理の置き場所(5.2の第一案か代替か)。

## 10. 未決事項

なし。公開URL(`workers.dev`へ変更)、停止時間(数時間を許容)、telemetry(移行する)、巻き戻し(切替後の書き込みは捨てる)は、2026-11-28にユーザーが決定した。
