# Cloudflare移行 Phase 4(staging)Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** staging用のWorkerをCloudflareへdeployし、smokeと、Codex・Claude Codeの実機OAuthを通す。あわせて、MCP初回requestのCPU時間を実測し、処理の置き場所を決める。

**Architecture:** 公開前に必要な修正(Task 1〜3)を先に済ませる。deploy設定は、commit済みの`wrangler.jsonc`へローカルの非公開設定を重ねて生成する(Task 4)。stagingは本番予定のWorkerとは別の名前・D1・R2・DO namespaceを使い、Cloud Runの本番には触れない。

**Tech Stack:** wrangler 4.168、Hono、Durable Objects、D1、R2、Vitest 4、Node.js 24

**Spec:** `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(5.2、5.6、5.9、7章、9章の持ち越し)。ロードマップは`docs/superpowers/plans/2026-11-28-cloudflare-migration.md`。

## Global Constraints

- Workers Free planだけで動かす。有料planが必須になったら作業を止め、設計書を改訂する。
- 移行完了(Phase 5)まではCloud Runが本番である。Next.jsアプリの挙動を変えず、`tests/app/*`は変更せずに通す。
- Cloudflareへのdeploy、FirebaseのAuthorized domainsの変更、Cloudflare上のリソースの削除は、その都度ユーザーの許可を得てから行う。
- Worker URL、account ID、D1の`database_id`、Firebaseの設定値、UID、email、token、記憶本文を、コード・文書・commit・PR・logに書かない。値はgitignoreしたファイルだけに置く。
- stagingに本番の記憶、PAT、maintenance tokenを入れない。maintenance tokenはstaging用に新しく生成する。
- 既存の別アプリのWorker・D1には触れない。Free planの枠はaccount単位で共有するので、投入データは記憶300件までにする。
- `cloudflare/`のpnpmコマンドに`--ignore-workspace`を付けない。Node.jsは`.nvmrc`の24を使う。
- 文書は日本語。コードを変えるtaskは失敗するtestを先に書き、`git diff --check`を通してcommitする。
- 対象外: 本番データの移行、GitHub Actionsからのdeploy、`setup_client_environment`のURL変更(以上Phase 5)、claude.aiのconnector対応(loopback以外のcallbackの許可は認可境界の変更になり、別の設計が要る)。

## 事前調査で確かめた事実(2026-12-30)

- 調査時はR2が未有効だった(code 10042)。同日にユーザーが有効にし、`wrangler r2 bucket list`が成功することを確かめた。
- `wrangler`はログイン済みで、D1・Workers・tailの権限がある。PoCのWorker`ltm-poc`は2026-11-28のまま残っている。
- subrequestの上限は、外部宛が50、Cloudflare内部サービス宛が1,000である。DOの呼び出しがどちらに入るかは公式文書に書かれていない(Task 7で確かめる)。
- Cache APIについて、公式文書は「custom domainでは機能する」とだけ書いており、`workers.dev`での動作は書かれていない。失敗しても検証は続く実装なので、影響は新しいisolateでの最初のログイン時に公開鍵を1回取り直すことだけである。CF-8は対応不要とする。
- CPU時間には「まれな超過」への許容があると公式文書に書かれている。超過が続くとError 1102になる。
- `better-sqlite3`で`json_each(?)`によるID集合の絞り込みが動く。DO SQLiteのbind変数は1文100個までなので、`IN (?, ?, …)`は使わない。
- `typescript`の`parseConfigFileTextToJson`で`wrangler.jsonc`をコメント付きのまま読める。

## Review Focus

1. **`AUTH_REQUIRED`を誤ったままdeployしたとき**: 記憶を認証なしで公開せず、全requestを503で止める(Task 1)。
2. **deploy後に、古い画面が消えた`/assets/*.js`を読みに行ったとき**: HTMLを1年間cacheさせず、404を返す(Task 2)。
3. **設定ファイルの書き忘れ・取り違え**: dummyの`database_id`、portやpath付きのURL、Worker名と違うURLでは、deployの前に失敗する(Task 4)。
4. **タグやリンクのない記憶、0件のproject**: 一覧をまとめ読みにしても、空配列と元の並び順を保つ(Task 3)。
5. **OAuthの接続を失効したあと**: 発行済みaccess tokenでの次の呼び出しが401になる(Task 6)。

## File Structure

| ファイル | 責務 |
|---|---|
| `cloudflare/src/routes/deploy-guard.ts` | `AUTH_REQUIRED`が`1`でない公開Workerを止めるmiddleware |
| `cloudflare/src/routes/assets.ts` | `/assets/*`の配信。cache headerと404 |
| `src/lib/memory/cloud-service.ts`、`service.ts` | 一覧のtags・linksのまとめ読み |
| `cloudflare/scripts/deploy-config.mjs` | 非公開設定の検査と、deploy用wrangler設定の生成(純粋関数) |
| `cloudflare/scripts/deploy.mjs` | 設定生成 → build → migration → deploy |
| `cloudflare/scripts/tail-summary.mjs` | `wrangler tail --format json`の集計 |
| `cloudflare/.deploy/`(gitignore) | 非公開の設定とsecrets |
| `cloudflare/wrangler.deploy.*.json`(gitignore) | 生成したwrangler設定。相対pathを保つため`cloudflare/`直下に置く |

---

### Task 1: 誤設定のWorkerを公開しない(T7-M4)

**Files:**
- Create: `cloudflare/src/routes/deploy-guard.ts`
- Modify: `cloudflare/src/index.ts`、`cloudflare/wrangler.jsonc`
- Test: `cloudflare/test/deploy-guard.test.ts`、`cloudflare/test/oauth-routes.test.ts`

**Interfaces:**
- Produces: `export const deployGuard: MiddlewareHandler`。`securityHeaders`の直後、他の全routeより前に登録する。

- [x] **Step 1: 失敗するtestを書く**

`vi.stubEnv('AUTH_REQUIRED', value)`で`process.env`を変え、`createApp().fetch`を呼ぶ。

```ts
test.each(['0', '', 'true'])('AUTH_REQUIRED=%jの公開hostは、全routeを503で止める', async (value) => {
  vi.stubEnv('AUTH_REQUIRED', value);
  for (const [method, path] of [['POST', '/api/mcp'], ['PUT', '/api/memories/x'], ['GET', '/api/health'], ['GET', '/oauth/authorize']]) {
    const response = await call(`https://ltm.example.test${path}`, { method });
    expect(response.status, path).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.json()).toEqual({ error: 'server_misconfigured' });
  }
});
test.each(['http://localhost:8787', 'http://127.0.0.1:8787'])('%sではAUTH_REQUIRED=0でも止めない', async (origin) => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  expect((await call(`${origin}/api/health`)).status).toBe(200);
});
test('AUTH_REQUIRED=1の公開hostは通す', async () => {
  expect((await call('https://ltm.example.test/api/health')).status).toBe(200);
});
test('localhostで始まる別のhostは公開hostとして扱う', async () => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  expect((await call('https://localhost.example.test/api/health')).status).toBe(503);
});
```

- [x] **Step 2: 失敗を確かめる**

Run: `pnpm --dir cloudflare build:web && pnpm --dir cloudflare exec vitest run test/deploy-guard.test.ts`
Expected: 503を期待するtestが、200・401等で失敗する

- [x] **Step 3: `deployGuard`を実装する**

判定は共有コードと同じ`authRequired()`(`src/lib/auth/config.ts`、`process.env`を読む)で行う。`src/lib/workers-safe.ts`にない場合は追加する。hostは`new URL(c.req.url).hostname`が`localhost`か`127.0.0.1`と完全一致するときだけ許す。

- [x] **Step 4: 既存testの期待値を更新する**

`oauth-routes.test.ts`の「`MCP_OAUTH_ENABLED=1`かつ`AUTH_REQUIRED=0`」は、公開hostでは500ではなく503 `server_misconfigured`になる。ほかに`AUTH_REQUIRED`を外すtestが失敗したら、意図した変更かを1件ずつ確かめる。

- [x] **Step 5: 検索語をlogに残さない**

`wrangler.jsonc`の`observability`を`{ "enabled": true, "logs": { "invocation_logs": false } }`にする。invocation logにはrequest URLが入り、`/api/views/search?q=`の検索語が残るため。コードが出す`console.*`は従来どおり残る。`pnpm --dir cloudflare build`が警告なしで通ることを確かめる。

- [x] **Step 6: 全testを通してcommitする**

Run: `pnpm --dir cloudflare test`、`pnpm --dir cloudflare typecheck`、`pnpm test`(並行可)
Expected: すべてPASS

```bash
git commit -m "feat(cloudflare): AUTH_REQUIREDが1でない公開Workerを503で止める"
```

### Task 2: 存在しない`/assets/*`を404にする

**Files:**
- Create: `cloudflare/src/routes/assets.ts`
- Modify: `cloudflare/src/index.ts`、`cloudflare/wrangler.jsonc`、`cloudflare/web/public/_headers`
- Test: `cloudflare/test/routing.test.ts`、`cloudflare/web/test/headers.test.ts`

**Interfaces:**
- Produces: `export function assetRoutes(): Hono<{ Bindings: Env }>`(`GET /assets/*`)

- [x] **Step 1: 失敗するtestを書く**

`routing.test.ts`の既存の「`/assets/*.js`を返す」testに`cache-control`が`public, max-age=31536000, immutable`であることを足し、次を加える。

```ts
it('存在しない/assets/*は、HTMLではなくcacheしない404を返す', async () => {
  const res = await fetchWorker('/assets/index-missing.js');
  expect(res.status).toBe(404);
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('content-type')).not.toMatch(/html/);
});
```

`headers.test.ts`は、`_headers`のruleが`/*`だけであることを期待する形に変える。

- [x] **Step 2: 失敗を確かめる**

Run: `pnpm --dir cloudflare build:web && pnpm --dir cloudflare exec vitest run test/routing.test.ts`
Expected: 404を期待するtestが200で失敗する

- [x] **Step 3: 実装する**

`run_worker_first`へ`"/assets/*"`を足し、`_headers`から`/assets/*`のruleを消す。handlerは`ASSETS.fetch`の応答の`content-type`が`text/html`で始まれば404(本文`Not Found`、`text/plain`、`no-store`)、それ以外は応答を複製して長期の`Cache-Control`を付ける。304もそのまま返す。画面を開くたびのWorker requestはJSとCSSの2件増えるが、2回目以降はbrowserのcacheが効く。

- [x] **Step 4: `wrangler dev`で確かめる**

`curl -sI`で、実在するJS(200・immutable)、存在しないJS(404・no-store)、`/p/x/memories`(200・HTML・security header)を確かめる。

- [x] **Step 5: 全testを通してcommitする**

```bash
git commit -m "fix(cloudflare): 存在しない/assets/*をHTMLではなく404で返す"
```

### Task 3: 一覧のtags・linksをまとめて読む

**Files:**
- Modify: `src/lib/memory/cloud-service.ts`、`src/lib/memory/service.ts`
- Test: `tests/contracts/cloud-memory-service.contract.ts`、`tests/lib/memory/view-reads.test.ts`

**Interfaces:**
- Produces: `private summaries(...)`の戻り値の型と順序は変えない。`listSummaries`・`searchByTagSummaries`・`searchSummaries`・`readKgGraph`がそのまま恩恵を受ける。

- [x] **Step 1: 失敗するtestを書く**

契約testへ、記憶30件(タグ・リンクの0件、1件、複数件を混ぜる)を保存し、`IndexStore.query`の呼び出し回数を数えるtestを足す。

```ts
expect(summaries.map((item) => item.name)).toEqual(expectedNamesInUpdatedOrder);
expect(byName.get('no-tags')).toMatchObject({ tags: [], links: [] });
expect(byName.get('many-tags')!.tags).toEqual(['zeta', 'alpha']); // 保存した順
expect(queryCount).toBeLessThanOrEqual(3); // 一覧・tags・links
expect(await service.listSummaries('empty-project')).toEqual([]);
```

- [x] **Step 2: 失敗を確かめる**

Run: `pnpm vitest run tests/lib/memory`、`pnpm --dir cloudflare exec vitest run test/cloud-memory-service.test.ts`
Expected: `queryCount`だけが61で失敗する

- [x] **Step 3: 実装する**

tagsとlinksをそれぞれ1文で読み、`memory_id`ごとの`Map`へまとめる。0件ならSQLを実行しない。

```sql
SELECT memory_id, tag FROM tags WHERE memory_id IN (SELECT value FROM json_each(?)) ORDER BY rowid
SELECT src_id, dst_name FROM links WHERE src_id IN (SELECT value FROM json_each(?)) ORDER BY rowid
```

- [x] **Step 4: 通ることと、速くなったことを確かめる**

`docs/cloudflare-poc-results.md` 9.7節と同じ方法で、記憶2,500件の一覧を`wrangler dev`で測り直す(変更前の中央値は1,382 ms)。結果は9.7節へ書いた。測定で、主因は`supersededByMap`の総当たりJOINと分かったため、結合順の固定もこのTaskで行った。

- [x] **Step 5: 全testを通してcommitする**

```bash
git commit -m "perf(memory): 一覧のtags・linksをまとめて読む"
```

`/graph`とtagで絞った一覧に件数の上限は足さない。現行の本番は72件(2026-11-28時点)で、Cloud Runにも上限がない。検索のprojectごとのDO呼び出しも、project数が3のため変えない。

### Task 4: deploy設定の生成と手順

**Files:**
- Create: `cloudflare/scripts/deploy-config.mjs`、`cloudflare/scripts/deploy.mjs`、`cloudflare/deploy-settings.example.json`
- Modify: `.gitignore`(`/cloudflare/.deploy/`、`/cloudflare/wrangler.deploy.*.json`)、`cloudflare/package.json`(`"deploy:staging": "node scripts/deploy.mjs staging"`)、`cloudflare/README.md`
- Test: `tests/scripts/cloudflare-deploy-config.test.ts`

**Interfaces:**
- Produces: `renderDeployConfig(base: object, settings: DeploySettings): object`。不正な設定は`Error`を投げ、messageには項目名だけを入れて値を入れない。

```ts
interface DeploySettings {
  workerName: string;        // 例: ltm-staging。'ltm-poc'は不可
  publicUrl: string;         // https://<workerName>.<subdomain>.workers.dev
  d1DatabaseName: string;
  d1DatabaseId: string;      // UUID。dummy(すべて0)は不可
  r2BucketName: string;
  curatorUserId: string;
  firebase: { projectId: string; apiKey: string; authDomain: string; appId: string };
}
```

- [x] **Step 1: 失敗するtestを書く**

```ts
test('stagingの値を重ね、認証とOAuthを必ず有効にする', () => {
  const config = renderDeployConfig(base, settings);
  expect(config).toMatchObject({
    name: 'ltm-staging',
    d1_databases: [{ binding: 'DB', database_name: 'ltm-core-staging', database_id: settings.d1DatabaseId, migrations_dir: 'migrations' }],
    r2_buckets: [{ binding: 'MARKDOWN', bucket_name: 'ltm-markdown-staging' }],
    vars: { AUTH_REQUIRED: '1', MCP_OAUTH_ENABLED: '1', MCP_PUBLIC_URL: settings.publicUrl, MCP_ALLOWED_ORIGINS: settings.publicUrl },
  });
  expect(config.migrations).toEqual(base.migrations);
  expect(config.vars.ALLOWED_EMAIL_DOMAIN).toBe('okakam.net');
});
test.each([
  ['publicUrl', 'http://ltm-staging.example.workers.dev'],
  ['publicUrl', 'https://ltm-staging.example.workers.dev:8443'],
  ['publicUrl', 'https://ltm-staging.example.workers.dev/path'],
  ['publicUrl', 'https://other.example.workers.dev'],
  ['d1DatabaseId', '00000000-0000-0000-0000-000000000000'],
  ['workerName', 'ltm-poc'],
  ['curatorUserId', ''],
])('%s=%jを拒否し、値をmessageに出さない', (key, value) => {
  expect(() => renderDeployConfig(base, { ...settings, [key]: value })).toThrow(key);
});
test('baseのAUTH_REQUIREDが0でも、出力は1になる', () => { /* baseのvarsを変えて確かめる */ });
```

最後のtestは`renderDeployConfig({ ...base, vars: { ...base.vars, AUTH_REQUIRED: '0' } }, settings).vars.AUTH_REQUIRED`が`'1'`であることを検査する。`base`は実際の`cloudflare/wrangler.jsonc`を読んで使う。

- [x] **Step 2: 失敗を確かめる**

Run: `pnpm vitest run tests/scripts/cloudflare-deploy-config.test.ts`
Expected: moduleがなく失敗する

- [x] **Step 3: `deploy-config.mjs`と`deploy.mjs`を実装する**

`deploy.mjs <env>`は次の順に実行し、どこかで失敗したら止まる。`<env>`は`staging`だけを受ける(本番はPhase 5で足す)。

1. `cloudflare/.deploy/<env>.json`を読み、`cloudflare/wrangler.deploy.<env>.json`を生成する。
2. `build:web`を実行する。
3. `wrangler d1 migrations apply <d1DatabaseName> --remote --config <生成した設定>`
4. `wrangler deploy --config <生成した設定> --secrets-file .deploy/<env>.secrets.json`

secretsファイルはJSONにする(dotenv形式は環境変数を展開するため)。keyは`LTM_MAINTENANCE_TOKEN`と`LTM_AUTO_MAINTENANCE_TOKEN`の2つで、どちらかがない・空ならdeploy前に失敗させる。`--dry-run`を付けたら1・2のあと`wrangler deploy --dry-run`だけを行う。

- [x] **Step 4: 生成物がcommitされないことを確かめる**

見本の値で`.deploy/staging.json`を作り、`node cloudflare/scripts/deploy.mjs staging --dry-run`を実行する。`git status --short`に`.deploy/`と`wrangler.deploy.staging.json`が出ないことを確かめる。

- [x] **Step 5: READMEに手順を書き、全testを通してcommitする**

```bash
git commit -m "feat(cloudflare): stagingのdeploy設定を非公開の値から生成する"
```

ここまでをPRにし、`develop`へマージしてからTask 5へ進む。

### Task 5: stagingへdeployしてsmokeを通す

**ユーザーの作業と許可が必要な操作を含む。** 許可なしにStep 2以降へ進まない。

- [x] **Step 1(ユーザー): R2を有効にする**(2026-12-30に完了)

Cloudflare DashboardのR2で申し込み手続きを行う。支払い方法の登録を求められたら、登録するかはユーザーが判断する。登録しない場合はこのtaskで止まり、本文の置き場所を設計から見直す。

- [x] **Step 2: リソースを作る**

`wrangler d1 create ltm-core-staging --update-config=false`と`wrangler r2 bucket create ltm-markdown-staging --update-config=false`を実行する(`wrangler.jsonc`へ実在のIDを書き込ませない)。出力のIDは`cloudflare/.deploy/staging.json`だけに書く。maintenance token 2つは`openssl rand -hex 32`で作り、`.deploy/staging.secrets.json`(mode 600)へ直接書く。画面には出さない。

- [x] **Step 3: deployする**

Run: `pnpm --dir cloudflare deploy:staging`
Expected: deploy成功。`/api/health`が200、`/api/views/projects`が401、`/assets/index-missing.js`が404、tokenなしの`POST /api/mcp`が401、`/.well-known/oauth-authorization-server`の`issuer`が`publicUrl`と一致

- [x] **Step 4: FirebaseのAuthorized domainsへstagingのhostを追加する**

本番と共有する設定なので、変更前の一覧を控え、1件の追加だけを行う。追加後の一覧が「変更前+1件」であることを確かめる。

- [x] **Step 5(ユーザー): browserでログインする**(2026-12-30に完了。Email/Passwordは未確認)

Googleログイン、再読み込み、ログアウトを確かめる。続けて再ログインし、`/projects`で`smoke`を作って自動棚卸しを有効にし、`/settings/tokens`でPATを発行する。PATはチャットに貼らず、`cloudflare/.deploy/staging.pat`(mode 600)へ保存する。

可能なら、Phase 3で未確認のEmail/Passwordのログインも確かめる。

- [x] **Step 6: smokeを実行する**(2026-12-30にPASS)

`scripts/cloud-run-smoke.ts`を変更せずに、`CLOUD_RUN_URL`・`LTM_MCP_TOKEN`・`LTM_SMOKE_PROJECT_ID=smoke`・`LTM_AUTO_MAINTENANCE_TOKEN`をstagingの値にして実行する。
Expected: `Cloud Run smoke: PASS`

### Task 6: Codex・Claude Codeの実機OAuth

本番の接続`long-term-memory`を変えないよう、別名`ltm-staging`で登録する。`setup_client_environment`が返す手順は本番のURLを含むので、stagingでは適用しない。

- [x] **Step 1: 登録する**

```sh
claude mcp add --transport http ltm-staging "$STAGING_URL/api/mcp"
codex mcp add ltm-staging --url "$STAGING_URL/api/mcp"
```

- [x] **Step 2(ユーザー): 認証する**

Claude Codeは`/mcp`の`Authenticate`、Codexは`codex mcp login ltm-staging`で、同意画面からcallbackまで進む。同意画面でCSP違反が出ないことをDevToolsのConsoleで確かめる。

- [x] **Step 3: 各clientからtoolを呼ぶ**(Codexのtoken更新は未確認)

`list_projects`、`remember_reference`、`search_memories`、`forget_memory`を`smoke`に対して実行し、4つとも成功することを確かめる。access tokenの期限(15分)を過ぎてからもう一度`list_projects`を呼び、refreshが働くことを確かめる。

- [x] **Step 4: 失効を確かめる**(Codexの失効後の拒否は未確認)

`/settings/tokens`でClaude Codeの接続を失効し、次の呼び出しが認証エラーになること、画面を再読み込みしても一覧に戻らないことを確かめる。

- [x] **Step 5: 登録を外す**

`claude mcp remove ltm-staging`と`codex mcp remove ltm-staging`を実行し、本番の`long-term-memory`の登録が残っていることを確かめる。

### Task 7: 実測と判断

**Files:**
- Create: `cloudflare/scripts/tail-summary.mjs`
- Test: `tests/scripts/cloudflare-tail-summary.test.ts`
- Modify: `docs/cloudflare-poc-results.md`(10章)

**Interfaces:**
- Produces: `summarizeTail(events: object[]): Array<{ target: string; count: number; first: number; p50: number; max: number; exceeded: number }>`。`target`はDOなら`<entrypoint>`、Workerなら`<method> <pathname>`とし、queryを捨て、`/projects/`と`/p/`の直後の値を`:id`に置き換える。`exceeded`は`outcome`が`exceededCpu`の件数。

- [x] **Step 1: 失敗するtestを書き、実装してcommitする**

合成したevent(DO、cron、query付きURL、`exceededCpu`)で上の規則を検査する。出力にquery・project名・headerが含まれないことも検査する。

- [x] **Step 2: MCPの初回CPU時間を測る(USER-DECISION-1)**

`initialize`・`tools/list`・`search_memories`のそれぞれについて、「再deploy → 同じrequestを10回」を3回行い、`wrangler tail --format json`の`cpuTime`と`outcome`を集計する。tailはイベントを間引くので、取得できた件数も書く。HTTP側でも503(Error 1102)の件数を数える。

判断は次の規則で行う。

| 結果 | 対応 |
|---|---|
| `exceededCpu`と1102が0件 | 第一案(WorkerでMCPを処理)を維持し、設計書5.2の「判断待ち」を解消する |
| 1件以上 | tool定義のJSON Schema変換を起動時へ移して測り直す |
| 起動時へ移しても1件以上 | 作業を止め、`McpRouter` DOの案をユーザーに諮る |

- [x] **Step 3: 画面のAPIとDashboardを測る**

`smoke`へ記憶300件を入れ、記憶一覧・graph・検索・Dashboardを各20回呼ぶ。WorkerとDOの`cpuTime`、D1の読み取り行数(`wrangler d1 insights`)を記録する。Workerのp50が10 msを超えたAPIは、原因と対応案を書いてユーザーに諮る。

- [x] **Step 4: subrequestの上限を確かめる(CF-9)**

project`limit-01`〜`limit-26`を作り、`maintenance_list_projects`を呼ぶ(DO呼び出しは2N+1で50を超える)。成功すれば、DO呼び出しは内部サービスの1,000に数えられると判断し、Cronの開始位置を回す処理(CF-13)は作らない。失敗したら、Cronの開始位置を日付で回す修正を別PRで行う。

- [x] **Step 5: Cronを確かめる(CF-13)**

03:17 UTCの実行をまたいで`wrangler tail`を取り、`scheduled: finished`が1件出ること、`skipped_projects`が0、`outcome`が`ok`であることを確かめる。CPU時間も記録する。

- [x] **Step 6: 結果を書く**

`docs/cloudflare-poc-results.md`の10章へ、方法・結果・判断と、Task 3の改善前後の値を書く。識別子は書かない。

### Task 8: 後片付けと文書

**Files:**
- Modify: `AGENTS.md`、`cloudflare/README.md`、設計書(5.2と9章の持ち越し)、ロードマップ(Phase 4の状態)、この計画のcheckbox

- [x] **Step 1: 文書を更新する**

CF-8・CF-9・CF-10・CF-13・T7-M4、`/assets/*`、一覧のCPU時間を解消済みにする。

- [x] **Step 2: stagingのデータを片付ける**

投入した記憶300件と`limit-*`のprojectを消し、発行したPATを失効させる(画面に失効のボタンがないので、web APIで行う)。stagingのWorker・D1・R2は、Phase 5の移行リハーサルに使うので残す。

- [x] **Step 3(許可を得てから): PoCのWorker`ltm-poc`を削除する**

合成データしか入っていないこと、別アプリから使われていないことを確かめてから削除する。

- [x] **Step 4: 識別子が混ざっていないことを確かめ、PRを作る**

`git diff origin/develop`に対し、`.deploy/staging.json`の各値と`workers.dev`の実subdomainを検索し、0件であることを確かめる(値は画面に出さない)。

## 完了条件

- `scripts/cloud-run-smoke.ts`がstagingでPASSする。
- Codex・Claude CodeのOAuthが、同意・callback・tool呼び出し・refresh・失効まで実機で確認できている。(2026-12-30: Claude Codeは全項目を確認。Codexのrefreshと失効後の拒否は未確認)
- 5.2の処理の置き場所が、実測に基づいて決まっている。
