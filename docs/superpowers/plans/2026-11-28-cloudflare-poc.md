# Cloudflare移行 Phase 0(PoC) 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cloudflare Workers Free planで設計どおりに動かせるかを、計測値で判定する。PoCで作るWorkerの雛形は、Phase 1以降も土台として使い続ける。

**Architecture:** `cloudflare/`に独立したpackageを作り、次を順に実装して計測する。Hono Worker + Static Assets、Durable Object `ProjectStore`(SQLite FTS5 trigram)、joseによるFirebase ID token検証、現行と同じ`McpServer` + `InMemoryTransport`方式による`POST /api/mcp`。あわせて、現行本番データの規模をローカルの計測scriptで調べる。

**Tech Stack:** Node.js 24(`.nvmrc`)、pnpm 11.1.3、TypeScript、Hono、jose、`@modelcontextprotocol/sdk` ^1.29.0、zod ^4.4.3、wrangler、`@cloudflare/vitest-pool-workers`、Vitest。計測scriptは既存の`firebase-admin`と`@google-cloud/storage`を使う。

**Spec:** `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(ロードマップ: `docs/superpowers/plans/2026-11-28-cloudflare-migration.md`)

## 全体制約

- Workers Free planの想定上限(設計書3章): 1 invocationあたりCPU 10ms、script圧縮後3MB、Workers 10万リクエスト/日、DO storage合計5GB、D1書き込み10万行/日、R2 10GB。PoCで最新値を確認し、結果文書に出典URLと確認日を書く。
- `cloudflare/`は独立したpackageとする。依存の導入と実行は`pnpm --dir cloudflare <cmd>`で行う。(2026-11-28訂正: 当初は`--ignore-workspace`を付ける記述だったが、pnpm 11では`cloudflare/pnpm-workspace.yaml`の`allowBuilds`が読まれず失敗するため付けない。以下の手順中の`--ignore-workspace`は読み替える。)ルートの`package.json`と`pnpm-lock.yaml`は、Task 1の計測scriptがルートの既存依存を使う場合でも変更しない。
- 依存の版は、`@modelcontextprotocol/sdk` ^1.29.0、zod ^4.4.3、TypeScript ^5、Node 24系の型をルートに揃える。wrangler、`@cloudflare/vitest-pool-workers`、vitestは互いに互換な最新安定版を選び、`cloudflare/pnpm-lock.yaml`に固定する。`@cloudflare/vitest-pool-workers`が対応するvitestの版を優先する。
- `wrangler.jsonc`の`compatibility_date`は実装日とする。`nodejs_compat`は、MCP SDKが必要とする場合だけ有効にし、有効にした理由を結果文書に書く。
- GCP本番データへのアクセスは、Task 1の読み取り専用計測だけとする。ユーザーの`gcloud auth application-default login`の認証で実行し、サービスアカウント鍵は作らない。
- このリポジトリはpublicである。計測結果に、project ID、UID、email、memory name、記憶本文、URL、トークンを書かない。合計値と最大値だけを書く。
- Cloudflareアカウントへのログイン(`wrangler login`)とdeployはユーザーの許可を得て行う。ログインは対話的な操作なので、ユーザーに`! pnpm --dir cloudflare --ignore-workspace exec wrangler login`を実行してもらう。
- 文書は日本語。ブランチは`feature/cloudflare-poc`(`develop`から作成)。各Taskの完了前に`git diff --check`を実行する。

## Review Focus

1. **2文字以下の日本語検索語**: trigram FTS5は3文字未満の語にmatchしない。現行は`src/lib/memory/cloud-service.ts:836`で3文字以上の語だけをFTSに使っている。PoCでも2文字の語(例「記憶」)で例外にならず、空の結果を返すことを確かめる(Task 3)。
2. **期限切れ・別projectのFirebase ID token**: `aud`が別のFirebase project、`exp`が過去、`email_verified=false`、`@okakam.net`以外のemail(例: `a@okakam.net.evil.com`)は、すべて拒否する(Task 4)。
3. **計測結果への識別子の混入**: publicリポジトリに、project IDやmemory nameが書き出されない(Task 1)。
4. **MCPの不正なbody**: JSONとして壊れたbodyや、`jsonrpc`のないmessageに対して、Workerが500ではなくJSON-RPCのparse error / invalid requestを返す(Task 5)。
5. **`/api/*`の未定義pathへのSPA fallback**: `/api/unknown`が`index.html`を返さず、JSONの404を返す(Task 2)。

---

### Task 1: 現行本番データの規模を計測する

**Files:**
- Create: `scripts/cloudflare/measure-production-data.ts`
- Create: `scripts/cloudflare/data-size.ts`
- Test: `tests/scripts/cloudflare-data-size.test.ts`
- Create: `docs/cloudflare-poc-results.md`(1章「データ規模」だけを書く)

**Interfaces:**
- Produces: `summarizeDataSize(input: DataSizeInput): DataSizeSummary`(`scripts/cloudflare/data-size.ts`)
  - `DataSizeInput = { projects: Array<{ memories: number; tombstones: number; revisions: number; markdownObjects: number; markdownBytes: number }>; telemetryEvents: number; mcpTokens: number; members: number }`
  - `DataSizeSummary = { projectCount: number; totals: { memories: number; tombstones: number; revisions: number; markdownObjects: number; markdownBytes: number; telemetryEvents: number; mcpTokens: number; members: number }; maxPerProject: { memories: number; markdownBytes: number }; freeTier: { r2BytesRatio: number; telemetryImportDays: number } }`
  - `r2BytesRatio = totals.markdownBytes / 10_000_000_000`、`telemetryImportDays = Math.ceil(telemetryEvents / 90_000)`。1日の上限10万行に対し、他の書き込み用に1万行の余裕を残す。

- [ ] **Step 1: `summarizeDataSize`の失敗するテストを書く**

```ts
it('合計・最大と無料枠の比率を計算する', () => {
  const s = summarizeDataSize({
    projects: [
      { memories: 10, tombstones: 1, revisions: 4, markdownObjects: 12, markdownBytes: 5_000 },
      { memories: 30, tombstones: 0, revisions: 9, markdownObjects: 31, markdownBytes: 20_000 },
    ],
    telemetryEvents: 180_001, mcpTokens: 3, members: 4,
  });
  expect(s.projectCount).toBe(2);
  expect(s.totals.memories).toBe(40);
  expect(s.maxPerProject).toEqual({ memories: 30, markdownBytes: 20_000 });
  expect(s.freeTier.r2BytesRatio).toBeCloseTo(25_000 / 10_000_000_000);
  expect(s.freeTier.telemetryImportDays).toBe(3);
});
it('結果のJSONにproject識別子のキーを持たない', () => {
  const json = JSON.stringify(summarizeDataSize({ projects: [], telemetryEvents: 0, mcpTokens: 0, members: 0 }));
  expect(json).not.toMatch(/project_id|projectId|name/);
});
```

- [ ] **Step 2: テストが失敗することを確認する**

Run: `pnpm vitest run tests/scripts/cloudflare-data-size.test.ts`
Expected: FAIL(`summarizeDataSize`が存在しない)

- [ ] **Step 3: `summarizeDataSize`を実装する。続けて、CLIの`measure-production-data.ts`を実装する**

CLIの仕様は次のとおり。
- `firebase-admin`(`applicationDefault()`)と`@google-cloud/storage`で、Firestoreの`projects`配下の`memories`・`tombstones`・`revisions`の件数を数える。件数は`count()`集計queryで取る。
- GCSは`LTM_GCS_BUCKET`/`LTM_GCS_PREFIX`配下のobjectを`getFiles`で列挙し、件数とbyte数を数える。
- あわせて、`telemetryEvents`、`mcpTokens`、members の件数を数える。
- collection名とpathは、`src/lib/storage/firestore-metadata.ts`と`src/lib/telemetry/firestore-store.ts`の定数を使う。
- `summarizeDataSize`の結果だけをstdoutにJSONで出す。project IDはstdoutにもファイルにも出さない。

- [ ] **Step 4: テストが通ることを確認する**

Run: `pnpm vitest run tests/scripts/cloudflare-data-size.test.ts`
Expected: PASS

- [ ] **Step 5: 本番で計測する(ユーザーの許可を得て実行する)**

Run: `GOOGLE_CLOUD_PROJECT=<GCP project> FIREBASE_PROJECT_ID=<同左> LTM_GCS_BUCKET=<bucket> LTM_GCS_PREFIX=<prefix> pnpm tsx scripts/cloudflare/measure-production-data.ts`
Expected: `DataSizeSummary`のJSONが出力される。値はユーザーに確認してもらう。実行コマンドに埋めた実値は文書に書かない。

- [ ] **Step 6: `docs/cloudflare-poc-results.md`の1章に結果を書き、commitする**

1章には、合計値・最大値・無料枠の比率と、判定を書く。判定は「R2・DO・D1の各無料枠の50%未満なら合格」とする。

```bash
git add scripts/cloudflare tests/scripts/cloudflare-data-size.test.ts docs/cloudflare-poc-results.md
git commit -m "chore: Cloudflare移行に向けて本番データ規模の計測scriptを追加する"
```

### Task 2: `cloudflare/` packageとHono Worker・Static Assetsの雛形

**Files:**
- Create: `cloudflare/package.json`(name `long-term-memory-cloudflare`、`"type": "module"`、scripts: `dev`=`wrangler dev`、`test`=`vitest run`、`typecheck`=`tsc --noEmit`、`build`=`wrangler deploy --dry-run --outdir dist`)
- Create: `cloudflare/pnpm-workspace.yaml`(ビルドscriptの許可設定。`functions/pnpm-workspace.yaml`と同じ考え方)
- Create: `cloudflare/wrangler.jsonc`、`cloudflare/tsconfig.json`、`cloudflare/vitest.config.ts`
- Create: `cloudflare/src/index.ts`、`cloudflare/src/env.ts`
- Create: `cloudflare/public/index.html`(PoC用のplaceholder。Phase 3でSPAのbuild出力に置き換える)
- Test: `cloudflare/test/routing.test.ts`
- Modify: `.github/workflows/test.yml`(cloudflare用のjobを追加する)
- Modify: `.gitignore`(`cloudflare/dist/`、`cloudflare/.wrangler/`、`cloudflare/.dev.vars`)

**Interfaces:**
- Produces: `cloudflare/src/env.ts`の`interface Env { ASSETS: Fetcher; FIREBASE_PROJECT_ID: string; ALLOWED_EMAIL_DOMAIN: string }`。Task 3で`PROJECT_STORE: DurableObjectNamespace<ProjectStore>`を、Task 6で`ALLOW_POC_SEED?: string`を追加する。
- Produces: `cloudflare/src/index.ts`の`export const app: Hono<{ Bindings: Env }>`と、`export default { fetch: app.fetch }`。以後のTaskはこの`app`にrouteを追加する。
- `wrangler.jsonc`の要点: `name: "ltm-poc"`、`main: "src/index.ts"`、`assets: { directory: "./public", binding: "ASSETS", not_found_handling: "single-page-application", run_worker_first: ["/api/*", "/oauth/*", "/.well-known/*"] }`、`observability: { enabled: true }`、`vars: { FIREBASE_PROJECT_ID: "", ALLOWED_EMAIL_DOMAIN: "okakam.net" }`。Firebase project IDの実値はcommitせず、`cloudflare/.dev.vars`とdeploy時の`--var`で渡す。

- [ ] **Step 1: routingの失敗するテストを書く**(`cloudflare:test`の`SELF.fetch`を使う)

```ts
it('GET /api/health は200のJSONを返す', async () => {
  const res = await SELF.fetch('https://example.com/api/health');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});
it('未定義の /api/* はSPAにfallbackせずJSONの404を返す', async () => {
  const res = await SELF.fetch('https://example.com/api/unknown');
  expect(res.status).toBe(404);
  expect(res.headers.get('content-type')).toMatch(/application\/json/);
});
it('UIのpathはindex.htmlを返す', async () => {
  const res = await SELF.fetch('https://example.com/p/some-project/memories');
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('<div id="root">');
});
```

- [ ] **Step 2: 依存を入れ、テストが失敗することを確認する**

Run: `pnpm --dir cloudflare --ignore-workspace install && pnpm --dir cloudflare --ignore-workspace test`
Expected: FAIL(routeが未実装)

- [ ] **Step 3: Hono appを実装する**

- `GET /api/health`は`{ ok: true }`を返す。
- `app.notFound`は`/api/`・`/oauth/`・`/.well-known/`配下に限り、`{ error: "not_found" }`を404で返す。
- `public/index.html`には`<div id="root"></div>`を置く。

- [ ] **Step 4: テストと型検査が通ることを確認する**

Run: `pnpm --dir cloudflare --ignore-workspace test && pnpm --dir cloudflare --ignore-workspace typecheck`
Expected: PASS

- [ ] **Step 5: CIにjobを追加する**

`.github/workflows/test.yml`に`cloudflare` jobを追加する。中身は、pnpm/node setup(`node-version-file: .nvmrc`)→`pnpm --dir cloudflare --ignore-workspace install --frozen-lockfile`→`test`→`typecheck`。

YAMLの構文を確認する: `python3 -c "import yaml,sys;yaml.safe_load(open('.github/workflows/test.yml'))"`
Expected: エラーなし

- [ ] **Step 6: Commit**

```bash
git add cloudflare .github/workflows/test.yml .gitignore
git commit -m "feat: Cloudflare WorkerとStatic Assetsの雛形を追加する"
```

### Task 3: Durable Object `ProjectStore`とSQLite FTS5 trigram

**Files:**
- Create: `cloudflare/src/project-store.ts`
- Modify: `cloudflare/wrangler.jsonc`(`durable_objects.bindings: [{ name: "PROJECT_STORE", class_name: "ProjectStore" }]`、`migrations: [{ tag: "v1", new_sqlite_classes: ["ProjectStore"] }]`)
- Modify: `cloudflare/src/index.ts`(`export { ProjectStore }`)
- Modify: `cloudflare/src/env.ts`(`PROJECT_STORE`を追加)
- Test: `cloudflare/test/project-store.test.ts`

**Interfaces:**
- Produces: `class ProjectStore extends DurableObject<Env>`。RPCメソッドは次の3つ。
  - `putDoc(doc: { id: string; name: string; description: string; body: string }): Promise<SqlStats>`
  - `removeDoc(id: string): Promise<SqlStats>`
  - `search(query: string, limit?: number): Promise<{ ids: string[]; stats: SqlStats }>`
  - `type SqlStats = { rowsRead: number; rowsWritten: number }`。値は`ctx.storage.sql.exec(...)`のcursorの`rowsRead`/`rowsWritten`を合計したもの。無料枠の見積もりに使う。
- schemaは、constructorの`ctx.blockConcurrencyWhile`内で作る。`docs(id TEXT PRIMARY KEY, rowid_ref INTEGER UNIQUE, name TEXT)`と、現行と同じ`CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(name, description, body, content='', contentless_delete=1, tokenize='trigram')`(`src/lib/db/schema.sql:66`)。
- `search`は、現行の`src/lib/memory/cloud-service.ts:820-843`と同じく、`[^\p{L}\p{N}]+`で語に分け、3文字以上の語だけをFTSのAND検索に使う。3文字以上の語がなければ、空の結果を返す。BM25順に並べる。

- [ ] **Step 1: 失敗するテストを書く**(`env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName('poc'))`でstubを取る)

```ts
it('日本語の3文字以上の語で検索できる', async () => {
  await stub.putDoc({ id: 'a', name: 'cloud-run-deploy', description: 'デプロイ手順', body: '長期記憶サービスの本番デプロイ' });
  await stub.putDoc({ id: 'b', name: 'other', description: '別件', body: '関係のない内容' });
  expect((await stub.search('長期記憶')).ids).toEqual(['a']);
});
it('2文字の語では例外にならず空の結果を返す', async () => {
  expect((await stub.search('記憶')).ids).toEqual([]);
});
it('removeDocのあとはmatchしない(contentless_delete)', async () => {
  await stub.removeDoc('a');
  expect((await stub.search('長期記憶')).ids).toEqual([]);
});
it('SqlStatsに読み書き行数が入る', async () => {
  const { stats } = await stub.search('デプロイ手順');
  expect(stats.rowsRead).toBeGreaterThan(0);
});
```

- [ ] **Step 2: テストが失敗することを確認する**

Run: `pnpm --dir cloudflare --ignore-workspace test test/project-store.test.ts`
Expected: FAIL(`ProjectStore`が未定義)

- [ ] **Step 3: `ProjectStore`を実装する**

FTS5またはtrigram tokenizerが使えず、schema作成で失敗した場合は、実装で回避しない。エラーメッセージを結果文書の3章に記録し、Task 7の判定へ進む。

- [ ] **Step 4: テストが通ることを確認する**

Run: `pnpm --dir cloudflare --ignore-workspace test test/project-store.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add cloudflare
git commit -m "feat: Durable ObjectのSQLiteでFTS5 trigram検索を試す"
```

### Task 4: Firebase ID tokenの検証(jose)

**Files:**
- Create: `cloudflare/src/auth/firebase-token.ts`
- Test: `cloudflare/test/firebase-token.test.ts`

**Interfaces:**
- Produces: `verifyFirebaseIdToken(token: string, options: { projectId: string; allowedEmailDomain: string; keys?: JWTVerifyGetKey; now?: () => number }): Promise<{ uid: string; email: string; authTime: number }>`
  - `keys`の既定値は、`createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'))`。module scopeで1回だけ作り、isolate内でcacheする。
  - 検証項目は次のとおり。`alg: RS256`、`iss === 'https://securetoken.google.com/' + projectId`、`aud === projectId`、`exp`、`iat`、`auth_time <= now`、`sub`が空でないこと、`email_verified === true`、emailのdomain部(最後の`@`より後)が`allowedEmailDomain`と大文字小文字を区別せず完全一致すること。
  - 失敗時は`FirebaseTokenError`(`code: 'invalid_token' | 'domain_not_allowed'`)を投げる。

- [ ] **Step 1: 失敗するテストを書く**

テストでは`generateKeyPair('RS256')`と`createLocalJWKSet`で鍵を作り、`SignJWT`でtokenを作る。`iss`、`aud`、`sub`、`email`、`email_verified`、`auth_time`は正常値を既定にし、ケースごとに1項目だけ変える。

```ts
it('正常なtokenからuidとemailを返す', async () => {
  await expect(verify(await sign({}))).resolves.toMatchObject({ uid: 'u1', email: 'a@okakam.net' });
});
it.each([
  ['別projectのaud', { aud: 'other-project' }, 'invalid_token'],
  ['期限切れ', { exp: past }, 'invalid_token'],
  ['email未確認', { email_verified: false }, 'invalid_token'],
  ['許可外domain', { email: 'a@okakam.net.evil.com' }, 'domain_not_allowed'],
  ['subdomain', { email: 'a@sub.okakam.net' }, 'domain_not_allowed'],
])('%sは拒否する', async (_l, claims, code) => {
  await expect(verify(await sign(claims))).rejects.toMatchObject({ code });
});
it('大文字のdomainは許可する', async () => {
  await expect(verify(await sign({ email: 'a@OKAKAM.NET' }))).resolves.toBeDefined();
});
```

- [ ] **Step 2: テストが失敗することを確認する**

Run: `pnpm --dir cloudflare --ignore-workspace test test/firebase-token.test.ts`
Expected: FAIL

- [ ] **Step 3: `verifyFirebaseIdToken`と`FirebaseTokenError`を実装する**(`jose`の`jwtVerify`を使う)

- [ ] **Step 4: テストが通ることを確認する**

Run: `pnpm --dir cloudflare --ignore-workspace test test/firebase-token.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add cloudflare
git commit -m "feat: WorkerでFirebase ID tokenをjoseで検証する"
```

### Task 5: `POST /api/mcp`のstateless通信をPoCで試す

**Files:**
- Create: `cloudflare/src/mcp/poc-server.ts`
- Modify: `cloudflare/src/index.ts`(`POST /api/mcp`を追加)
- Test: `cloudflare/test/mcp.test.ts`

**Interfaces:**
- Consumes: Task 3の`ProjectStore.search`
- Produces: `handleMcpRequest(request: Request, env: Env): Promise<Response>`
  - 現行の`src/lib/mcp/session.ts`と同じ方式で動かす。requestごとに`McpServer`(`@modelcontextprotocol/sdk/server/mcp.js`)と`InMemoryTransport.createLinkedPair()`を作り、受け取ったJSON-RPC messageを流して応答を待つ。
  - PoC用のtoolは`poc_search`の1つだけとする。入力は`{ project_id: string, query: string }`で、`ProjectStore.search`の結果を返す。
  - 認証はPoCでは行わない。Phase 2で、Task 4の検証とPAT・OAuthを組み込む。
  - `?project_id=`のqueryがあれば400を返す(現行の仕様)。
  - JSONとして解析できないbodyは、JSON-RPC `-32700`で返す。`jsonrpc: "2.0"`のないmessageは`-32600`で返す。どちらもHTTP 200とし、`id: null`にする。

- [ ] **Step 1: 失敗するテストを書く**

```ts
it('initialize → tools/list で poc_search が返る', async () => {
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  expect(init.result.serverInfo.name).toBe('long-term-memory');
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['poc_search']);
});
it('tools/call で DO の検索結果を返す', async () => { /* putDoc後にpoc_searchを呼び、idを含むことを確認 */ });
it('project_id queryは400', async () => {
  expect((await SELF.fetch('https://example.com/api/mcp?project_id=x', { method: 'POST', body: '{}' })).status).toBe(400);
});
it('壊れたJSONは -32700', async () => {
  const res = await SELF.fetch('https://example.com/api/mcp', { method: 'POST', body: '{', headers: { 'content-type': 'application/json' } });
  expect(res.status).toBe(200);
  expect((await res.json()).error.code).toBe(-32700);
});
it('jsonrpcのないmessageは -32600', async () => { /* 同上、error.code === -32600 */ });
```

- [ ] **Step 2: テストが失敗することを確認する**

Run: `pnpm --dir cloudflare --ignore-workspace test test/mcp.test.ts`
Expected: FAIL

- [ ] **Step 3: `handleMcpRequest`を実装する**

SDKのimportでWorkersのbuildが失敗した場合だけ、`nodejs_compat`を有効にしてよい。その場合は、失敗したimportと理由を結果文書の4章に書く。

- [ ] **Step 4: テストと型検査が通ることを確認する**

Run: `pnpm --dir cloudflare --ignore-workspace test && pnpm --dir cloudflare --ignore-workspace typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add cloudflare
git commit -m "feat: WorkerでMCPのstateless通信をPoCとして実装する"
```

### Task 6: bundle sizeとCPU時間を計測する(workers.devへdeploy)

**Files:**
- Create: `cloudflare/scripts/measure-bundle.mjs`
- Create: `cloudflare/scripts/load-poc.mjs`
- Modify: `cloudflare/src/index.ts`、`cloudflare/src/env.ts`(`ALLOW_POC_SEED`が`"1"`のときだけ有効な`POST /api/poc/seed`)
- Modify: `docs/cloudflare-poc-results.md`(2章「bundle size」、4章「CPU時間」)

**Interfaces:**
- `measure-bundle.mjs`: `wrangler deploy --dry-run --outdir dist`の出力を読み、`dist/`配下のJavaScriptを`zlib.gzipSync`で圧縮したbyte数を出す。出力は`{ rawBytes, gzipBytes, limitBytes: 3_000_000, ratio }`のJSON。
- `load-poc.mjs <base URL> <回数>`: 次の4種類のrequestを、それぞれ指定回数だけ順番に送る。`GET /api/health`、MCP `initialize`、`tools/list`、`tools/call poc_search`(日本語の3文字の語)。事前に`poc_search`用の文書を100件投入する。投入用には、PoC限定のrouteを`ALLOW_POC_SEED=1`のときだけ有効にする。

- [ ] **Step 1: bundle sizeを計測する**

Run: `pnpm --dir cloudflare --ignore-workspace build && node cloudflare/scripts/measure-bundle.mjs`
Expected: JSONが出力される。`gzipBytes < 3_000_000`なら合格。

- [ ] **Step 2: ユーザーにCloudflareへログインしてもらう**

ユーザーに`! pnpm --dir cloudflare --ignore-workspace exec wrangler login`を実行してもらい、`wrangler whoami`でアカウントを確認する。Free planであることもユーザーに確認してもらう。

- [ ] **Step 3: workers.devへdeployする(ユーザーの許可を得て実行する)**

Run: `pnpm --dir cloudflare --ignore-workspace exec wrangler deploy --var FIREBASE_PROJECT_ID:<値> --var ALLOW_POC_SEED:1`
Expected: `https://ltm-poc.<account subdomain>.workers.dev`が表示される。URLは文書に書かない。

- [ ] **Step 4: 負荷をかけ、CPU時間を読む**

Run: `node cloudflare/scripts/load-poc.mjs https://ltm-poc.<...>.workers.dev 50`

Cloudflare dashboardのWorkers Observability(又はWorkers Metrics)で、request種別ごとのCPU時間p50/p99を読む。`ProjectStore`のDO側のCPU時間・durationも別に記録する。

Expected: Workerのp99が10ms未満なら合格。超えた種別があれば、その種別と値を記録する。この場合、設計書5.2の代替案(MCP処理を`McpRouter` DOへ移す)の採用候補とする。

- [ ] **Step 5: PoCのseed routeを無効にして再deployする。続けて結果を記録し、commitする**

Run: `pnpm --dir cloudflare --ignore-workspace exec wrangler deploy --var FIREBASE_PROJECT_ID:<値>`

```bash
git add cloudflare/scripts docs/cloudflare-poc-results.md
git commit -m "docs: Cloudflare PoCのbundle sizeとCPU時間を記録する"
```

### Task 7: 判定と文書の更新

**Files:**
- Modify: `docs/cloudflare-poc-results.md`(5章「判定」、6章「無料枠の上限値の確認」)
- Modify: `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(PoC結果で変わる点だけ)
- Modify: `docs/superpowers/plans/2026-11-28-cloudflare-migration.md`(Phase 0の状態を完了にする)
- Modify: `AGENTS.md`(`cloudflare/` packageの存在、`pnpm --dir cloudflare --ignore-workspace`での操作、PoC結果文書の場所、Cloud Runは移行完了まで本番であること)

- [ ] **Step 1: 無料枠の上限値を最新の公式文書で確認し、6章に書く**

対象は、Workers、DO、D1、R2、Cron Triggersの各pricing/limitsページ。出典URLと確認日も書く。

- [ ] **Step 2: 5章に判定を書く**

判定する項目は6つ。データ規模(Task 1)、bundle size(Task 6)、CPU時間(Task 6)、FTS5 trigram(Task 3)、MCP通信(Task 5)、ID token検証(Task 4)。それぞれを「合格 / 代替案で合格 / 不合格」で書く。

1つでも不合格があれば、Phase 1へ進まない。設計書の改訂案をユーザーに提示する。有料planへの切り替えは提案しない(アンチゴール)。

- [ ] **Step 3: 設計書・ロードマップ・`AGENTS.md`を更新する**

5.2で代替案を採用した場合は、その採用を設計書に反映する。

- [ ] **Step 4: 全体を検証する**

Run: `pnpm --dir cloudflare --ignore-workspace test && pnpm --dir cloudflare --ignore-workspace typecheck && pnpm vitest run tests/scripts/cloudflare-data-size.test.ts && git diff --check`
Expected: すべてPASSし、差分に問題がない。

- [ ] **Step 5: Commit**

```bash
git add docs AGENTS.md
git commit -m "docs: Cloudflare PoCの判定を記録し設計とAGENTS.mdを更新する"
```
