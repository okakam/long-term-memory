# Cloudflare移行 Phase 2(API・MCP・認証) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cloud Runの公開API(`/api/*`、`/oauth/*`、`/.well-known/*`)とMCP 17 toolsを、Phase 1のstore(DO SQLite、D1、R2)の上でHono Workerとして動かし、`scripts/cloud-run-smoke.ts`相当のsmokeを`wrangler dev`で通す。

**Architecture:** Phase 1と同じく実装を1つに保つ。Next.jsのroute handlerは既にWeb標準の`(Request) => Response`なので、本体を依存注入できる`src/lib/http/*`のhandlerへ移し、Next routeとHono routeは配線だけを持つ薄い層にする。MCP toolsは`MemoryServicePort`だけに依存させ、Workerではproject IDごとに`ProjectStore` DOへ転送する`DoMemoryRouter`を渡す。認証・OAuth・telemetry・web sessionはD1に置く。

**Tech Stack:** Hono 4、`@modelcontextprotocol/sdk`(stateless、`InMemoryTransport`)、Workers(`nodejs_compat`)、D1、Durable Objects、R2、jose、Vitest 4 + `@cloudflare/vitest-plugin`。

**Spec:** `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(5.1〜5.9、7章Phase 2、8章)。Phase 1の決定は同9章、PoCの計測は`docs/cloudflare-poc-results.md`。

## Global Constraints

- 移行完了(Phase 5)まではCloud Runが本番であり、既存のNext.jsアプリとCloud Run deployを壊さない。Next routeの挙動(status code、header、JSON)は変えない。`tests/app/*`はそのまま通す。
- 新コードは`cloudflare/`に置き、`pnpm --dir cloudflare <cmd>`で操作する。`--ignore-workspace`は付けない。
- Workersから読む`src/lib`のmoduleは`src/lib/workers-safe.ts`に追加し、`tests/lib/workers-safe.test.ts`で検査する。Node専用の既定配線は`*-core.ts`の継承か`*-default.ts`へ分ける(Phase 1の方式)。
- DO SQLiteではSQLの`BEGIN`・`SAVEPOINT`を書かない。D1では対話的transactionを使わず、条件付き`UPDATE … RETURNING`か`batch`で原子性を保証する。
- MCP endpointはqueryなしの`POST /api/mcp`。`project_id` queryはHTTP 400。認証主体が不在・無効ならHTTP 401、認証済みtool callのmembership/role拒否はHTTP 200のJSON-RPC tool error(`isError: true`)。
- 17 toolsのうち`list_projects`と`setup_client_environment`はproject指定なし、他の15 toolsは必須top-level `project_id`。`__shared__`はread-onlyで、書き込みはcurator UIDのPATと`LTM_MAINTENANCE_TOKEN`を要求する。WorkerはDOへ`grantsSharedWrite`の判定結果を渡し、DO側でも拒否する(設計書5.1)。
- `Mcp-Session-Id`はクライアントの実際の`initialize`応答だけで発行するUUIDで、telemetry集計専用。認可に使わない。
- telemetryは集計fieldだけを保存し、本文・tool inputを保存しない。`expires_at`は400日後。書き込みは2秒で打ち切り、MCP呼び出しを失敗させない。Workersでは`ctx.waitUntil`へ渡す。
- Web sessionはランダム256bitのIDを`HttpOnly; Secure; SameSite=Lax`のcookie(名前`ltm_session`、期限5日)で返し、D1にはそのhashだけを保存する。
- OAuth同意画面(`/oauth/authorize`)はWorkerがHTMLを返し、CSP `form-action`へ検証済みのloopback callback originだけを足す。他routeの`form-action 'self'`と共通security headersを維持する。
- 出典URL取得は設計書5.8の規則(https only、IPリテラル・`localhost`・`.local`・`.internal`・単一ラベルhostの拒否、`redirect: "manual"`で各hopを再検証、応答サイズ・時間・redirect回数の上限は現行値)とする。
- 認証情報・API key・実在の`.env`/`.dev.vars`をcommitしない。Cloudflareへのdeployはこの計画に含めない(Phase 4)。Worker URLやproject IDなどの識別子をpublicリポジトリの文書に書かない。
- 仕様書・計画書・運用文書は日本語で書く。Git Flow(`feature/*`→`develop`のPR)。

## Review Focus

1. **同じrequest内での複数projectへのアクセス**: `find_related`、共有昇格(`curation_apply`)、`list_projects`、引数なしの`reindex`は複数のproject/`__shared__`をまたぐ。1つのDOのCloudMemoryServiceは自分のprojectのmetadataしか持たない。期待: routerが対象projectごとにDOを呼び分ける。他projectのmetadataを空として扱って静かに欠落させない(Task 2で、2 projectと`__shared__`をまたぐworkerd testで固定する)。
2. **D1のprojectとDOのproject metadataの不一致**: D1にproject・membershipがあり、DOのmetadataがまだない(作成途中の失敗、Phase 5のimport途中)。期待: 最初の書き込みでrouterがD1を確認して`ensureProject`し、1回だけ再試行する。D1にないprojectはDOへ到達させない(Task 2)。
3. **新しいisolateの初回requestのCPU時間**: 17 toolsの登録とzod→JSON Schema変換で10msを超えやすい。期待: tool定義をisolate単位でcacheし、`wrangler dev`の計測値を記録する。恒常的に超える場合は設計書5.2の代替へ切り替える判断を文書に残す(Task 5)。
4. **cookieとBearerの混在・CSRF**: ブラウザのcookieを持つ状態で外部siteから`POST /api/projects`等を送る。期待: same-origin guardで403。`/api/mcp`はcookieを認証に使わずBearerだけで判定する(Task 4・5のtest)。
5. **telemetry・D1障害時のMCP**: D1書き込みが失敗・遅延しても、tool呼び出しの結果は変わらない(Task 3のtestで、例外を投げるstoreと応答の一致を確認する)。

---

## File Structure

- `src/lib/memory/port.ts`(新規、Workers-safe): `MemoryServicePort`。MCP tools・`MaintenanceServiceCore`・`CurationService`が使うmethodだけを列挙する。`MemoryService`と`CloudMemoryService`はこれを構造的に満たす。
- `src/lib/http/`(新規、Workers-safe): route handlerの本体。`HttpDeps`を受け取り、`Request`から`Response`を返す。
- `src/app/**/route.ts`(変更): `src/lib/http`のhandlerへNodeの既定depsを渡すだけにする。
- `cloudflare/src/routes/`(新規): Honoのroute定義。`HttpDeps`のWorkers実装を渡す。
- `cloudflare/src/memory/router.ts`(新規): `DoMemoryRouter implements MemoryServicePort`。
- `cloudflare/src/auth/`(変更): Firebase ID token検証(PoC)、web session、principal解決。
- `cloudflare/src/storage/d1-telemetry-store.ts`、`d1-web-session-store.ts`、`d1-user-directory.ts`(新規)。
- `cloudflare/src/maintenance/source-fetcher.ts`(新規): 設計書5.8の`FetchSource`。
- `cloudflare/src/cron.ts`(新規): `scheduled` handler。
- `cloudflare/migrations/0002_web.sql`(新規): `users`、`web_sessions`、`telemetry_events`。
- `cloudflare/scripts/dev-bootstrap.mjs`(新規): `wrangler dev`用のローカルD1へsmoke用user・project・PATを作る。
- `scripts/cloud-run-smoke.ts`(変更しない): 既に接続先(`CLOUD_RUN_URL`)・PAT(`LTM_MCP_TOKEN`)・project(`LTM_SMOKE_PROJECT_ID`)・自動棚卸しcredential(`LTM_AUTO_MAINTENANCE_TOKEN`)を環境変数で受けるので、`wrangler dev`へもそのまま向ける。

---

### Task 1: MCPとhandlerの依存をportへ寄せる(src/lib)

**Files:**
- Create: `src/lib/memory/port.ts`、`src/lib/auth/access-core.ts`、`src/lib/mcp/principal-core.ts`、`src/lib/mcp/session-core.ts`、`src/lib/telemetry/store-core.ts`、`src/lib/maintenance/source-policy.ts`
- Modify: `src/lib/mcp/context.ts`、`src/lib/mcp/server.ts`、`src/lib/mcp/tools/{meta,curation,maintenance,read,write}.ts`、`src/lib/mcp/session.ts`、`src/lib/mcp/transport.ts`、`src/lib/mcp/principal.ts`、`src/lib/auth/access.ts`、`src/lib/telemetry/{store,recorder,instrument}.ts`、`src/lib/maintenance/service-core.ts`、`src/lib/maintenance/source-fetcher.ts`、`src/lib/curation/service.ts`、`src/lib/workers-safe.ts`
- Test: `tests/lib/workers-safe.test.ts`、既存の`tests/lib/mcp/*`、`tests/app/*`

**Interfaces:**
- Produces:
  - `interface MemoryServicePort`: 型は`CloudMemoryService`の現行signatureをそのまま写す。次のmethodとpropertyを持つ。
    - MCP toolsが呼ぶもの: `saveAsync`、`updateAsync`、`forgetAsync`、`linkMemoriesAsync`、`get`、`listSummaries`、`searchAssociative`、`searchByTagSummaries`、`findRelated`、`supersededByMap`、`listProjects`、`reindex`
    - `MaintenanceServiceCore`・`CurationService`・shared復元・maintenance履歴が呼ぶもの: `applyMutationAsync`、`listMaintenanceMemories`、`listCurationMemories`、`listArchivedMaintenanceMemories`、`getMaintenanceMemory`、`maintenanceNameExists`、`listRevisionsAsync`
    - property: `maintenanceStore: MaintenanceStore`、`curationStore: CurationStore`

    Step 1で、これらのclassとroute handlerが呼ぶ`svc`のmethodを`grep`で洗い出し、漏れがあれば足す。
  - `ToolContext`に`svc: MemoryServicePort`、`authStore: AuthStoreLike`、`fetchSource: FetchSource`を持たせる。
    - `tools/meta.ts`・`tools/curation.ts`は`getAuthStore()`をやめて`ctx.authStore`を使う。
    - `tools/maintenance.ts`は`MaintenanceService`(Node既定の`fetchPublicSource`を値importする)をやめて、`new MaintenanceServiceCore(ctx.svc, { fetchSource: ctx.fetchSource })`を使う。
    - Nodeの配線は`fetchPublicSource`を、Workerの配線はTask 8の`workerFetchSource`を渡す。Task 8までは、Workerの配線は`FetchSource`の失敗(取得不可)を返す仮の関数を渡す。
  - `src/lib/maintenance/source-policy.ts`(Workers-safe): 応答サイズ・時間・redirect回数の上限と、URL規則のうちNode APIを使わない部分を`source-fetcher.ts`から移す。`source-fetcher.ts`はこれをimportする。
  - `assertProjectAccess(principal, projectId, action, store: AuthStoreLike)`(`access-core.ts`、storeは必須)。`access.ts`は既定storeを補う薄い層。
  - `resolveMcpPrincipal(request, deps: { authStore: AuthStoreLike; oauth: OAuthServiceCore | null }): Promise<McpPrincipal>`(`principal-core.ts`)。`principal.ts`はNodeの既定depsを渡す。
  - `handleMcpPost(request, deps: McpDeps): Promise<Response>`(`session-core.ts`)。`McpDeps = { svc; authStore; oauth; telemetry: TelemetryStoreLike; waitUntil?(p: Promise<unknown>): void }`。現行`transport.ts`+`session.ts`の処理(query拒否、JSON検証、principal解決、automation credential、stateless exchange、`Mcp-Session-Id`発行、401/403応答)をここへ移し、`transport.ts`は既定depsを渡すだけにする。
  - `telemetry/store-core.ts`: `TelemetryStoreLike`、`TelemetryRow`、in-memory `TelemetryStore`。`user_id`をproject指定のないeventだけに入れる判定は、現行どおり`instrumentRegistrar`が行う。storeは受け取った`userId`をそのまま保存する。`recordToolCall`・`recordConnect`は`store`を引数で受ける形を追加し、`instrumentRegistrar`は`ToolContext`から渡されたstoreへ記録する。
  - `MaintenanceServiceCore`・`CurationService`の`svc`型を`MemoryServicePort`にする。

- [ ] **Step 1:** `WORKERS_SAFE_MODULES`に`mcp/server`、`mcp/session-core`、`mcp/principal-core`、`mcp/context`、`mcp/tools/*`(8 files)、`auth/access-core`、`telemetry/store-core`、`telemetry/instrument`、`memory/port`、`maintenance/source-policy`を追加し、`pnpm vitest run tests/lib/workers-safe.test.ts`が失敗することを確認する。
- [ ] **Step 2:** 上のInterfacesのとおりに分割する。process.envの読み方(`authRequired()`、`getOAuthConfiguration()`、`LTM_CURATOR_USER_ID`、`LTM_MAINTENANCE_TOKEN`)は変えない(Workersでは`nodejs_compat`がvars・secretsを`process.env`へ入れる。Task 5で確認する)。
- [ ] **Step 3:** ルートの`pnpm test`、`pnpm lint`、`tsc --noEmit`が通り、`tests/app/*`と`tests/lib/mcp/*`の件数が変わらないことを確認する。
- [ ] **Step 4:** commitする。

### Task 2: `DoMemoryRouter`(projectごとのDOへの転送)

**Files:**
- Create: `cloudflare/src/memory/router.ts`、`cloudflare/src/memory/proxies.ts`
- Modify: `cloudflare/src/project-store.ts`
- Test: `cloudflare/test/memory-router.test.ts`

**Interfaces:**
- Consumes: `MemoryServicePort`(Task 1)、`ProjectStore`(Phase 1)、`D1AuthStore`(Phase 1)。
- Produces:
  - `ProjectStore.invoke(projectId: string, method: PortMethod, args: unknown[], options: { grantsSharedWrite: boolean }): Promise<unknown>`。`PortMethod`は`MemoryServicePort`のproject単位methodの名前のunion。許可しない名前は拒否する。`__shared__`へのwrite系methodは`grantsSharedWrite=false`なら`AuthorizationError('shared scope is read-only')`を投げる。既存の`save`・`get`・`search`・`reindex` RPCは`invoke`へ置き換えて削除する。
  - `ProjectStore.maintenance(projectId, method, args)`と`ProjectStore.curation(method, args)`(`__shared__` DOだけが受ける)。
  - `ProjectStore.stats(projectId): Promise<{ count: number; updated_at: string | null }>`。
  - `class DoMemoryRouter implements MemoryServicePort { constructor(env: Env, authStore: D1AuthStore, options: { grantsSharedWrite: boolean }) }`。
    - project単位のmethodは、methodごとに決めた位置からproject IDを取り出して`env.PROJECT_STORE.idFromName(projectId)`へ転送する。転送先は`router.ts`の表`PROJECT_ARG: Record<PortMethod, (args) => string>`で決める。ほとんどは`args[0]`だが、`applyMutationAsync`は`args[0].project_id`である。表にないmethodは転送せずに拒否する。testでは、全`PortMethod`が表にあることを型と実行の両方で確かめる。
    - `listProjects()`はD1の`projects`と各DOの`stats`から組み立て、`__shared__`を`shared: true`で加える。
    - 引数なしの`reindex()`はD1の全projectと`__shared__`へ順に転送する。
    - `maintenanceStore`・`curationStore`は`proxies.ts`のproxyで、それぞれproject DOと`__shared__` DOへ転送する。
    - DOが`project not found`を返したら、D1にprojectがあるときだけ`ensureProject(projectId, owner_user_id)`して1回だけ再試行する。D1にないprojectは`AuthorizationError`にする。
  - 複数projectにまたがる処理: 他projectのmetadataを読むのは、引数なしの`reindex`(`reindexUnlocked`)だけである(2026-12-20のレビューで確認)。`listProjects`は上のとおりrouterで組み立てる。`findRelated`は1 project内を走査し、`__shared__`はtool側が別に呼ぶ。共有昇格は`CurationService`がproject IDを指定して呼ぶので、routerの表で転送できる。実装時に`CloudMemoryService`へ他projectを読む処理が増えていれば、routerで対象projectごとに分けて呼ぶ。

- [ ] **Step 1:** `cloudflare/test/memory-router.test.ts`を書き、失敗を確認する。testは次のとおり。
  - project `alpha`へsaveし、`get`・`searchAssociative`で読める。
  - `listProjects`が`alpha`と`__shared__`を返す。
  - `CurationService`(routerを渡す)で`alpha`の記憶を`__shared__`へ昇格し、`__shared__`で読める。
  - `grantsSharedWrite=false`のrouterでは`__shared__`への書き込みが拒否される。
  - D1にprojectがあってDOが空なら、saveが`ensureProject`を経て成功する。
  - D1にないprojectはDOを作らずに拒否される。
- [ ] **Step 2:** 実装して通す。DO RPCの例外はmessageとnameだけが届くので、`AuthorizationError`・`MemoryConflictError`・`NotFoundError`をnameで復元する関数を`router.ts`に置く。
- [ ] **Step 3:** `pnpm --dir cloudflare test`とルートの全testを通してcommitする。

### Task 3: D1のtelemetry・web session・user directory

**Files:**
- Create: `cloudflare/migrations/0002_web.sql`、`cloudflare/src/storage/d1-telemetry-store.ts`、`cloudflare/src/storage/d1-web-session-store.ts`、`cloudflare/src/storage/d1-user-directory.ts`、`tests/contracts/telemetry-store.contract.ts`
- Modify: `cloudflare/test/d1-helpers.ts`(新しい表も空にする)
- Test: `tests/lib/telemetry/store.contract.test.ts`(in-memory)、`cloudflare/test/d1-telemetry-store.test.ts`、`cloudflare/test/d1-web-session-store.test.ts`

**Interfaces:**
- Produces:
  - `0002_web.sql`:
    - `users(uid TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, display_name TEXT, last_sign_in_at TEXT NOT NULL)`
    - `web_sessions(id_hash TEXT PRIMARY KEY, uid TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)`、index `(uid)`
    - `telemetry_events`: `TelemetryRow`と同じ列に加えて`expires_at TEXT NOT NULL`を持つ。index `(ts)`、`(project_id, ts)`、`(expires_at)`。
  - `D1TelemetryStore implements TelemetryStoreLike`。`recordToolCall`・`recordConnect`は1文のINSERT。`rows({ from, to, projectId })`は`ts`範囲で読む。`expires_at`は`ts`の400日後。
  - `D1WebSessionStore`:
    - `create(uid, now): Promise<{ id: string; expiresAt: string }>`。idは256bitの乱数をbase64urlにし、hashだけを保存する。
    - `verify(id, now): Promise<{ uid: string } | null>`
    - `revoke(id, now): Promise<boolean>`
    - `revokeAllForUser(uid, now): Promise<number>`
  - `D1UserDirectory`:
    - `upsert(user: { uid; email; display_name }, now)`
    - `findByEmail(email): Promise<{ uid; email; display_name } | null>`
    - `get(uid)`

- [ ] **Step 1:** `defineTelemetryStoreContract(name, open)`を書く。testは次のとおり。
  - tool callとconnectを記録し、期間とprojectで絞って読める。
  - 受け取った`userId`・`projectId`を変えずに保存する。project指定のないeventだけに`user_id`を入れる判定は`instrumentRegistrar`の責務なので、Task 5のtestで確かめる。
  - 本文に相当するfieldを持たない(行のkeyが`TelemetryRow`のkeyと一致する)。

  ルートのin-memory `TelemetryStore`で通し、D1で失敗することを確認する。
- [ ] **Step 2:** web session storeのtestを書く。
  - 作成したIDで検証できる。
  - D1には平文のIDが保存されない(`SELECT * FROM web_sessions`の全列にIDが現れない)。
  - 期限切れ・失効後は`null`になる。
  - `revokeAllForUser`は本人のsessionだけを失効する。
- [ ] **Step 3:** 実装して通し、`0001`と同じく`applyD1Migrations`で適用されることを確認してcommitする。

### Task 4: Worker上の認証(web session、PAT、OAuth access token)とauth API

**Files:**
- Create: `src/lib/http/deps.ts`、`src/lib/http/auth-handlers.ts`、`cloudflare/src/auth/web-session.ts`、`cloudflare/src/auth/principal.ts`、`cloudflare/src/routes/auth.ts`、`cloudflare/src/deps.ts`
- Modify: `src/app/api/auth/{session,config,tokens,oauth-grants}/route.ts`、`cloudflare/src/index.ts`
- Test: `cloudflare/test/auth-routes.test.ts`。既存の`tests/app/auth.routes.test.ts`・`auth.firebase-routes.test.ts`・`oauth-grants.routes.test.ts`は変えずに通す。

**Interfaces:**
- Produces:
  - `interface HttpDeps`:
    - `authStore: AuthStoreLike`
    - `oauthStore: OAuthStoreLike`
    - `sessions: WebSessionPort`
    - `users: UserDirectoryPort`
    - `memory(principal): MemoryServicePort`
    - `telemetry: TelemetryStoreLike`
    - `now(): string`
    - `secureCookies: boolean`
    - `waitUntil?(p): void`
  - `WebSessionPort`:
    - `createFromIdToken(idToken: string): Promise<{ cookieValue: string; maxAge: number }>`
    - `principal(request): Promise<WebPrincipal | null>`
    - `revoke(request): Promise<void>`
  - Node実装は現行のFirebase session cookie(`src/lib/auth/session.ts`、`firebase.ts`)を包む。Worker実装はPoCの`verifyFirebaseIdToken`(jose、JWKSはisolate内メモリ+Cache API)、`D1WebSessionStore`、`D1UserDirectory.upsert`を使う。
  - `src/lib/http/auth-handlers.ts`: `postSession`、`deleteSession`、`getAuthConfig`、`listTokens`、`createToken`、`revokeToken`、`listOAuthGrants`、`revokeOAuthGrant`。各関数は`(request, deps)`を受け、現行route.tsと同じstatus・header・bodyを返す。cookie文字列の組み立ては現行の`cookie()`をそのまま移す。
  - `resolveWorkerPrincipal(request, deps)`: Bearer(PATかOAuth access token)を`resolveMcpPrincipal`(Task 1)で解決する。web routeではcookieを`sessions.principal`で解決する。`/api/mcp`はcookieを見ない。
  - same-origin guard(`assertSameOrigin`)は状態を変える全web API(POST・PUT・PATCH・DELETE)にかける。現行の`assertSameOrigin`は、`Origin`をrequestのhost・protocolと比べる。`MCP_ALLOWED_ORIGINS`は`/api/mcp`のCORSだけに使う(Task 5)。
  - cookieの`Secure`: 現行のNext routeは`NODE_ENV=production`のときだけ付ける。handlerは`HttpDeps.secureCookies: boolean`で受ける。Nodeは現行どおり`NODE_ENV === 'production'`、Workerは常に`true`を渡す(`http://localhost`のwrangler devでもbrowserは受け付ける)。

- [ ] **Step 1:** `cloudflare/test/auth-routes.test.ts`を書き、失敗を確認する。
  - 有効なFirebase ID token(PoCのtest用鍵で署名)で`POST /api/auth/session`が204と`ltm_session`の`HttpOnly; Secure; SameSite=Lax; Max-Age=432000`を返し、`users`がupsertされる。
  - 別`aud`・期限切れ・`email_verified=false`・`@okakam.net`以外は401か403(現行と同じ)。
  - cookieで`GET /api/auth/tokens`が読め、`DELETE /api/auth/session`後は401。
  - 別originからの`POST /api/auth/tokens`は403。
  - PATの作成・一覧・失効(本人のみ)。
- [ ] **Step 2:** handlerを`src/lib/http`へ移し、Next routeを薄くする。ルートの`tests/app/*`が変更なしで通ることを確認する。
- [ ] **Step 3:** Worker側の配線を書いて通し、commitする。

### Task 5: MCP endpoint(17 tools)とCPU計測

**Files:**
- Modify: `cloudflare/src/index.ts`
- Create: `cloudflare/src/routes/mcp.ts`
- Delete: `cloudflare/src/mcp/poc-server.ts`
- Rewrite: `cloudflare/test/mcp.test.ts`

**Interfaces:**
- Consumes: `handleMcpPost`(Task 1)、`DoMemoryRouter`(Task 2)、`D1TelemetryStore`(Task 3)、`resolveWorkerPrincipal`(Task 4)。
- Produces:
  - `POST /api/mcp` → `handleMcpPost(request, workerMcpDeps(env, ctx))`。`waitUntil`には`ctx.waitUntil`を渡す。
  - 現行`src/app/api/mcp/route.ts`と同じく、`OPTIONS`は`MCP_ALLOWED_ORIGINS`に基づくCORS応答、`GET`・`DELETE`は405を返す。
  - `cloudflare/src/env.ts`と`wrangler.jsonc`の`vars`に、Workerが読む設定を列挙する。vars: `AUTH_REQUIRED`、`MCP_OAUTH_ENABLED`、`MCP_PUBLIC_URL`、`MCP_ALLOWED_ORIGINS`、`FIREBASE_PROJECT_ID`、`ALLOWED_EMAIL_DOMAIN`、`LTM_CURATOR_USER_ID`。secrets: `LTM_MAINTENANCE_TOKEN`、`LTM_AUTO_MAINTENANCE_TOKEN`。実値はcommitしない。
  - tool定義(zodのinput schemaとJSON Schema変換の結果)をisolate単位でcacheする。`McpServer`はrequestごとに作るが、`registerTool`へ渡すschema objectは再利用する。

- [ ] **Step 1:** `cloudflare/test/mcp.test.ts`を書き換え、失敗を確認する。
  - `initialize`が`Mcp-Session-Id`(UUID)を返し、connect eventが`telemetry_events`に1行入る。
  - `tools/list`が17 toolsを返す。名前の一覧はルートの`tests/lib/mcp`の期待値と同じ。
  - PATで`remember_reference`→`get_memory`→`update_memory`→`link_memories`→`reindex`→`search_memories`→`forget_memory`が通る。
  - credentialなしは401(`WWW-Authenticate`付き)。
  - memberでないprojectは200の`isError: true`。
  - `project_id` queryは400。`OPTIONS`は許可originにCORS headerを返し、`GET`・`DELETE`は405。
  - curator以外のPATで`__shared__`への書き込みは`isError: true`。
  - `telemetry`のstoreが例外を投げても応答は同じ。
  - `telemetry_events`の`user_id`は、`list_projects`などproject指定のないtool callの行だけに入り、`project_id`付きの行では`NULL`になる。
  - process.envにvars・secretsが入っている(`authRequired()`がvarsの`AUTH_REQUIRED`を反映する)。
- [ ] **Step 2:** 実装して通す。
- [ ] **Step 3:** CPU時間を計測する。`wrangler dev`で新しいisolateの初回とその後の各20回、`tools/list`と`search_memories`を呼び、`wrangler dev`のログ又は`performance.now()`のserver-timingで中央値・最大値を取る。`docs/cloudflare-poc-results.md`に「Phase 2計測」として追記する。初回が恒常的に10msを超えるなら、設計書5.2の代替を採るかをこの文書と設計書9章に記録し、ユーザーの判断を仰ぐ(実装は切り替えない)。
- [ ] **Step 4:** commitする。

### Task 6: OAuth authorization server

**Files:**
- Create: `src/lib/http/oauth-handlers.ts`、`cloudflare/src/routes/oauth.ts`
- Modify: `src/app/oauth/{authorize,register,token,revoke}/route.ts`、`src/app/.well-known/**/route.ts`
- Test: `cloudflare/test/oauth-routes.test.ts`。既存の`tests/app/oauth-*.test.ts`は変えずに通す。

**Interfaces:**
- Consumes: `OAuthServiceCore`(Phase 1)、`D1OAuthStore`(Phase 1)、`WebSessionPort`(Task 4。identity providerはweb sessionのprincipal)。
- Produces: `getAuthorizationServerMetadata`、`getProtectedResourceMetadata`、`postRegister`、`getAuthorize`、`postAuthorize`、`postToken`、`postRevoke`を`(request, deps)`で提供する。`/oauth/authorize`のCSPは現行`authorization-csp.ts`の関数を使う。未ログインで`/oauth/authorize`に来た場合のログイン画面への戻り先(continuation)は、`MCP_PUBLIC_URL`を基準に組み立てる。`Request.url`・`Host`・forwarded-hostは使わない。Phase 3のSPAが`/sign-in`を提供するまでは、`/sign-in`はStatic Assetsのfallbackでよい。

- [ ] **Step 1:** workerd testを書き、失敗を確認する。
  - DCR(scope省略・`mcp:access`・`application_type: native`。それ以外は拒否)。
  - authorize(cookieあり→同意画面HTML。CSPの`form-action`は`'self'`と検証済みcallback originだけ)、approve→code→token→refresh rotation→revoke。
  - Codex用`http://127.0.0.1:<port>/<path>`とClaude Code用`http://localhost:<port>/<path>`のcallbackだけを許可し、IPv6・HTTPS・port 0・root path・query・fragmentを拒否する。
  - rate limit超過は429。
- [ ] **Step 2:** handlerを移してNext routeを薄くし、ルートのtestが変更なしで通ることを確認する。
- [ ] **Step 3:** Worker側を配線して通し、commitする。

### Task 7: project・member・maintenance・memory API

**Files:**
- Create: `src/lib/http/project-handlers.ts`、`src/lib/http/maintenance-handlers.ts`、`src/lib/http/memory-handlers.ts`、`cloudflare/src/routes/projects.ts`
- Modify: `src/app/api/projects/**/route.ts`、`src/app/api/memories/[id]/route.ts`
- Test: `cloudflare/test/project-routes.test.ts`。既存の`tests/app/{project-membership,maintenance.routes,shared-restore.routes,api.memories}.test.ts`は変えずに通す。

**Interfaces:**
- Consumes: `HttpDeps`(Task 4)、`DoMemoryRouter`(Task 2)。
- Produces:
  - project作成はD1の`createProject`(batch)のあとにDOの`ensureProject`を呼ぶ。DOが失敗しても、Task 2のrouterが次の書き込みで補う。
  - member追加のemail検索は`HttpDeps.users.findByEmail`で行う。Nodeは現行のFirebase `getUserByEmail`、Workerは`D1UserDirectory`。一度もログインしていない人は追加できない(設計書9章)。
  - 最後のownerの削除・member化は拒否する。ownerだけが登録済み許可domainのemailでmemberを管理する。
  - maintenance設定・履歴・archive復元はowner専用で、更新・復元の直前にmembershipを再取得する。shared履歴はcurator UIDだけが読める。shared復元はrequest作成だけを許可する。履歴応答に本文・source URL・内部object keyを含めない。

- [ ] **Step 1:** workerd testを書き、失敗を確認する。
  - project作成でD1とDOの両方にprojectができる。
  - ownerによるmember追加・role変更・削除と、最後のowner保護。
  - 未ログインのemailは追加できない。
  - memberはmaintenance設定を変更できない(403)。
  - 履歴応答のkeyに`body`・`url`・`content_key`がない。
  - `PUT /api/memories/:id`・`DELETE`の認可。
- [ ] **Step 2:** handlerを移し、ルートのtestが変更なしで通ることを確認する。
- [ ] **Step 3:** Worker側を配線して通し、commitする。

### Task 8: 出典URL取得とCron

**Files:**
- Create: `cloudflare/src/maintenance/source-fetcher.ts`、`cloudflare/src/cron.ts`
- Modify: `cloudflare/wrangler.jsonc`(`"triggers": { "crons": ["17 3 * * *"] }`)、`cloudflare/src/index.ts`(`scheduled`を加える)、`cloudflare/src/project-store.ts`(`referencedContentKeys`)、`cloudflare/src/deps.ts`(Task 1の仮の`fetchSource`を`workerFetchSource`へ置き換える)
- Test: `cloudflare/test/source-fetcher.test.ts`、`cloudflare/test/cron.test.ts`

**Interfaces:**
- Produces:
  - `workerFetchSource: FetchSource`(`MaintenanceServiceCore`の`fetchSource`へ渡す)。規則は設計書5.8。上限値(応答サイズ、時間、redirect回数)とNode APIを使わないURL規則は、Task 1で分けた`src/lib/maintenance/source-policy.ts`から読む。`source-fetcher.ts`はNode専用moduleを値importするので、Workerから読まない。
  - `runScheduled(env, now)`は次を行う。
    - D1の`telemetry_events`・OAuthの期限切れcode/access token/refresh token/transaction・`oauth_rate_limits`・`web_sessions`の期限切れ行を削除する。
    - R2の各project prefixを`list`し、作成から24時間以上経っていて、そのprojectのDOの`referencedContentKeys`に含まれないobjectを削除する。

    1回の実行で消すobject数に上限を置く(1,000)。
  - `ProjectStore.referencedContentKeys(projectId): Promise<string[]>`は、active・revision・tombstoneが参照するcontent keyを返す。

- [ ] **Step 1:** testを書き、失敗を確認する。
  - source fetcherは次を拒否する。`http:`、`https://127.0.0.1/`、`https://[::1]/`、`https://localhost/`、`https://foo.local/`、`https://metadata.internal/`、`https://intranet/`、同じ規則に反するredirect先、redirect回数超過、サイズ超過。
  - 公開hostの200は本文を返す(`fetchMock`又は`fetch`差し替え)。
  - cronは期限切れの行だけを消す。参照中のobjectと作成24時間以内の孤立objectを消さない。
- [ ] **Step 2:** 実装して通し、commitする。

### Task 9: ローカルsmokeと文書

**Files:**
- Create: `cloudflare/scripts/dev-bootstrap.mjs`、`cloudflare/.dev.vars.example`
- Modify: `docs/superpowers/plans/2026-11-28-cloudflare-migration.md`、`docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(9章)、`docs/cloudflare-poc-results.md`、`AGENTS.md`、`cloudflare/README.md`(なければ作る)

**Interfaces:**
- Produces:
  - `dev-bootstrap.mjs`は、裏口を作らずに既存のAPIを使ってsmokeの前提を作る。
    1. `wrangler d1 migrations apply ltm-core --local`を実行する。
    2. `wrangler d1 execute ltm-core --local`で、smoke用の`users`の行と`web_sessions`の行を投入する。session IDはscriptが生成し、D1にはhashだけを保存する。
    3. そのsession cookieと`Origin: http://localhost:8787`で、実際のAPIを順に呼ぶ。
       - `POST /api/projects`: project `smoke`を作る。D1とDOの両方にできる。
       - `PATCH /api/projects/smoke/maintenance`: 自動棚卸しを有効にする(Cloud Run・既存UIと同じmethod。現在の設定を`GET`で読み、`version`を付けて送る)。設定はDOの`maintenanceStore`に入る。D1には入れない。
       - `POST /api/auth/tokens`: PATを作る。
    4. PATを標準出力へ出し、session cookieは失効させる。値はファイルへ書かない。

    `LTM_AUTO_MAINTENANCE_TOKEN`は`.dev.vars`の値を使う。
  - `.dev.vars.example`には変数名とダミー値だけを書く(`AUTH_REQUIRED=1`、`MCP_OAUTH_ENABLED=0`(OAuthはportなしのHTTPSの公開URLを要するため、ローカルでは無効にしてPATでsmokeする)、`MCP_PUBLIC_URL=http://localhost:8787`、`FIREBASE_PROJECT_ID=`、`LTM_MAINTENANCE_TOKEN=`等)。

- [ ] **Step 1:** `pnpm --dir cloudflare dev`を起動する。`dev-bootstrap.mjs`のあと、`CLOUD_RUN_URL=http://localhost:8787 LTM_MCP_TOKEN=<bootstrapの出力> LTM_SMOKE_PROJECT_ID=smoke LTM_AUTO_MAINTENANCE_TOKEN=<.dev.varsの値> pnpm dlx tsx scripts/cloud-run-smoke.ts`(CIと同じ起動方法)が通ることを確認し、出力を記録する。token値は記録しない。
- [ ] **Step 2:** 文書を更新する。
  - ロードマップ: Phase 2を完了にし、この計画のpathを書く。
  - 設計書9章: Phase 2の決定。handler共有、`MemoryServicePort`とrouter、D1の新table、CPU計測の結論、Cronの時刻と上限。
  - PoC結果: Phase 2計測。
  - AGENTS.md: `src/lib/http`の共有方針と、ローカルsmokeの手順。
- [ ] **Step 3:** 最終確認をする。
  - ルート: `pnpm test`、`pnpm lint`、`tsc --noEmit`、`NODE_ENV=production pnpm build`。
  - Cloudflare: `pnpm --dir cloudflare test`、`typecheck`、`build`(bundle sizeを記録)。
  - `git diff --check`。
- [ ] **Step 4:** commitし、`develop`向けのPRを作る(push・PRは最終レビューの後にユーザーの確認を得て行う)。
