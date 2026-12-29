# Cloudflare移行 Phase 3(UI)Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 現行のWeb UIの全画面を、Workerの新しい読み取りAPIとStatic Assets配信のVite + React SPAで動かす。

**Architecture:** 読み取りAPIのhandlerは`src/lib/http/view-handlers.ts`(Workers-safe)に置き、Worker(`/api/views/*`、`/api/auth/me`)だけが配線する。画面のJSXは`src/components/views/*`へ切り出し、Next.jsのpageとSPAが同じcomponentを使う。SPAは`cloudflare/web/`に置き、React Routerのloaderでデータを読む。Dashboardの集計はWorkerのCPU上限を超えるため、専用のDurable Objectで行う。

**Tech Stack:** React 19.3.0、React Router 8.5(data mode)、Vite 8、Vitest 4 + happy-dom + Testing Library、Hono、Durable Objects、D1

**Spec:** `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(5.1、5.6、5.7、7章、9章のCF-11)。ロードマップは`docs/superpowers/plans/2026-11-28-cloudflare-migration.md`。

## Global Constraints

- Cloudflare Workers Free planだけで動かす。WorkerのCPU時間は1 requestあたり10 ms。
- 移行完了(Phase 5)まではCloud Runが本番である。Next.jsアプリの挙動・URL・HTMLを変えない。`tests/app/*`と`tests/components/*`は**変更せずに**通す。
- 認可境界を緩めない。project単位の読み取りは毎回`assertProjectAccess(principal, projectId, 'read', deps.authStore)`を通し、`__shared__`はread-only。
- Workerのweb APIは`ltm_session` cookieだけで認証する。Bearerは401。
- Markdown本文の正本はR2。D1・DO SQLite・telemetryに本文を保存しない。
- サインインは`signInWithPopup`と`signInWithEmailAndPassword`。redirect方式と`/__/auth/*`のproxyは使わない。
- OAuth同意画面(`/oauth/authorize`)はSPAにせず、WorkerがHTMLを返す。
- `react`・`react-dom`は`19.3.0`に固定し、ルートと`cloudflare/`で同じ版にする。`cloudflare/`のpnpmコマンドに`--ignore-workspace`を付けない。
- `cloudflare/src`が値importする`@/lib`のmoduleは`src/lib/workers-safe.ts`へ追加する。
- deployしない(Phase 4)。project ID、email、UID、URL、token、記憶本文をコード・文書・logに書かない。
- 文書は日本語。各taskは失敗するtestを先に書き、`git diff --check`を通してcommitする。
- 対象外: Cloud Run側への新しい読み取りAPIの追加、画面デザインの変更、ログイン後に元のURLへ戻す機能(Cloud Runの`?redirect=`も現在使われていない)、CF-8・CF-9・CF-10・CF-12・CF-13・T7-M4。

## 事前検証で確かめた事実(2026-12-29、一時コピーでの試作)

- `wrangler dev`では、`_headers`の`/*`がSPA fallbackの応答(`/p/foo/memories`等)にも付く。`/api/*`の応答には付かない(Workerのmiddlewareが付ける)。
- `next/link`と`next/navigation`をViteのaliasとtsconfigの`paths`で差し替えると、既存componentは無変更でbuild・型検査・testを通る。
- `src/`のcomponentはルートの`node_modules`、SPAは`cloudflare/node_modules`からReactを解決する。`resolve.dedupe: ['react', 'react-dom']`がないとReactが2つになる。
- `firebase-client.ts`は`process.env.NEXT_PUBLIC_FIREBASE_*`を読む。browserに`process`はないので、Viteの`define`で`undefined`に置き換える。置き換え後は既存の`/api/auth/config`経路が使われる。
- 主要componentを含むbundleは703 KB(gzip 219 KB)。分割しない。1ファイルなら、deploy後に古い画面が消えたchunkを読みに行く事故も起きない。
- Dashboardの集計(JSON parseを除く)は、Node.jsの中央値で1,000行3.1 ms、5,000行12.5 ms、20,000行54.8 msだった。D1応答相当のJSON parseは5,000行で6.3 ms。Workerの10 msに収まらない。

## Review Focus

1. **編集画面を別の記憶へ切り替えたとき**: 前の記憶の入力値が残り、別の記憶へ保存されてはならない(Task 6)。
2. **OAuthの接続中にログインしたとき**: 続きの`/oauth/authorize?...`はWorkerのHTMLなので、SPA内の遷移ではなくページ全体を読み込む(Task 4)。
3. **使用中にsessionが切れたとき**: 401なら`/sign-in`へ移る。一方、500や通信断ではログイン画面へ飛ばさず、エラーと再試行を表示する(Task 4、Task 5)。
4. **memberでないproject・存在しないprojectのURLを開いたとき**: どちらも同じ403の表示にし、projectの有無を漏らさない(Task 2、Task 5)。
5. **削除済み・打ち間違いの記憶のURLを開いたとき**: 白い画面ではなく、ナビゲーションを残したまま「見つかりません」を表示する(Task 5)。

## File Structure

| ファイル | 責務 |
|---|---|
| `src/lib/memory/port.ts`、`cloud-service.ts`、`service.ts` | 一覧用の読み取りmethod(本文を読まない) |
| `src/lib/telemetry/dashboard.ts` | telemetry行からDashboard表示用データを作る純粋関数 |
| `src/lib/http/view-types.ts` | 読み取りAPIの応答型。SPAとhandlerが共有する(型だけ) |
| `src/lib/http/view-handlers.ts` | 読み取りAPIのhandler |
| `cloudflare/src/dashboard-aggregator.ts` | D1を読んで集計するDO |
| `cloudflare/src/routes/views.ts` | Honoの配線 |
| `src/components/views/*.tsx` | 画面のJSX。データ取得を持たない |
| `cloudflare/web/` | SPA(`index.html`、`vite.config.ts`、`tsconfig.json`、`public/_headers`、`src/`、`test/`) |
| `cloudflare/dist-web/` | SPAのbuild出力(commitしない)。`cloudflare/dist/`はWorkerの出力なので分ける |

---

### Task 1: 本文を読まない一覧method

Cloud Runの画面は件数や検索結果の表示のために全記憶の本文を読んでいる。WorkerではR2の読み取りになるため、SQLだけで済むmethodを加える。

**Files:**
- Modify: `src/lib/memory/port.ts`、`src/lib/memory/cloud-service.ts`、`src/lib/memory/service.ts`、`cloudflare/src/memory/methods.ts`、`cloudflare/src/memory/router.ts`、`cloudflare/test/port-samples.ts`
- Test: `tests/contracts/cloud-memory-service.contract.ts`、`tests/lib/memory/view-reads.test.ts`(新規、local `MemoryService`)、`cloudflare/test/memory-router.test.ts`

**Interfaces:**
- Produces(`MemoryServicePort`へ追加):
  - `searchSummaries(projectId: string, query: string, options?: { limit?: number }): Awaitable<MemorySummary[]>`
  - `countByType(projectId: string): Awaitable<Record<MemoryType, number>>`
  - `readKgGraph(projectId: string): Awaitable<KgGraphData>`(実装は両serviceに既にある)
  - `listProjects(options?: { only?: readonly string[] }): Awaitable<ProjectSummary[]>`。`only`があれば、そのIDだけを返す。省略時の結果は変えない。
- `methods.ts`: 3つの新しいmethodを`PROJECT_ARG`(`args[0]`)と`PORT_METHOD_ACCESS`(`'read'`)へ加える。

- [x] **Step 1: 失敗するtestを書く**

契約test(ルートとworkerdの両方で動く)に加える。serviceと書き込みの用意は、このファイルの既存testと同じ方法を使う。

```ts
test('searchSummaries は searchFulltext と同じ順で、本文を含めずに返す', async () => {
  // 'architecture' を description に持つ記憶、本文だけに持つ記憶、supersedesで置き換え済みの記憶を保存しておく
  const full = await service.searchFulltext(project, 'architecture', { limit: 50 });
  const summaries = await service.searchSummaries(project, 'architecture', { limit: 50 });
  expect(full).toHaveLength(3);
  expect(summaries.map((item) => item.name)).toEqual(full.map((item) => item.name));
  for (const item of summaries) expect(item).not.toHaveProperty('body');
});
test('countByType は active の記憶だけを数え、0件の種別も返す', async () => {
  // project 2件(うち1件をarchive)、feedback 1件
  expect(await service.countByType(project)).toEqual({ user: 0, feedback: 1, project: 1, reference: 0, session: 0 });
});
```

`tests/lib/memory/view-reads.test.ts`では、local `MemoryService`で同じ2点を確かめる(archiveは除く)。`memory-router.test.ts`には次を加える。

```ts
test('listProjects({ only }) は指定したprojectのDOだけを呼ぶ', async () => {
  // D1にalpha・betaがある
  const result = await router.listProjects({ only: ['alpha'] });
  expect(result.map((item) => item.id)).toEqual(['alpha']);
});
test('readKgGraph・countByType・searchSummaries は __shared__ でも grantsSharedWrite なしで読める', async () => {
  expect((await router.readKgGraph('__shared__')).memories).toEqual([]);
  expect((await router.countByType('__shared__')).project).toBe(0);
  expect(await router.searchSummaries('__shared__', 'x', { limit: 5 })).toEqual([]);
});
```

- [x] **Step 2: 失敗を確認する**

Run: `pnpm exec vitest run tests/lib/memory/view-reads.test.ts`と`pnpm --dir cloudflare exec vitest run test/memory-router.test.ts test/cloud-memory-service.test.ts`
Expected: FAIL(`searchSummaries is not a function`等)

- [x] **Step 3: 実装する**

`CloudMemoryService.searchSummaries`は、`fulltextRows`の結果を`hydrateSearchRows`と同じ`rerank`・`limit`にかけ、`hydrate`の代わりに`summary`を使う。並び替え部分は両者で共有する。`countByType`は`GROUP BY type`の1文。local `MemoryService`は既存の`searchFulltext`・SQLから組み立てる。routerの`listProjects({ only })`はD1の全件一覧を読まず、`only`の各IDを`withProject`へ渡す。

- [x] **Step 4: 通ることを確認する**

Run: Step 2のコマンド、`pnpm exec tsc --noEmit`、`pnpm --dir cloudflare typecheck`、`pnpm exec vitest run tests/lib/workers-safe.test.ts`
Expected: PASS

- [x] **Step 5: Commit** — `feat(cloudflare): 本文を読まない一覧methodを記憶serviceへ追加`

### Task 2: 読み取りAPI(project・記憶・検索・graph・本人)

**Files:**
- Create: `src/lib/http/view-types.ts`、`src/lib/http/view-handlers.ts`、`cloudflare/src/routes/views.ts`
- Modify: `cloudflare/src/index.ts`、`src/lib/workers-safe.ts`
- Test: `cloudflare/test/view-routes.test.ts`(`project-routes.test.ts`の`call`・`signedIn`と同じ作り方)

**Interfaces:**
- Consumes: Task 1のport method、`requirePrincipal(request, deps)`、`assertProjectAccess`、`assertProjectId`・`assertMemoryName`(`@/lib/slug`)。
- Produces(`view-types.ts`):

```ts
export interface MeResponse { user_id: string; can_manage_shared: boolean }
export interface ProjectsViewResponse { projects: ProjectSummary[] }
export interface ProjectViewResponse { project_id: string; counts: Record<MemoryType, number> }
export interface MemoriesViewResponse { memories: MemorySummary[]; superseded_by: Record<string, string> }
export interface MemoryViewResponse { memory: Memory; superseded_by: string | null }
export interface SearchViewResponse { results: Array<{ project_id: string; memory: MemorySummary }> }
```

- Produces(`view-handlers.ts`。すべて`Promise<Response>`、成功時はJSONと`cache-control: no-store`):

| 関数 | route | 処理 |
|---|---|---|
| `getMe(request, deps)` | `GET /api/auth/me` | `can_manage_shared`は`LTM_CURATOR_USER_ID`が空でなくuidと一致するとき`true` |
| `viewProjects(request, deps)` | `GET /api/views/projects` | 本人のprojectと`__shared__`を`listProjects({ only })`で返す |
| `viewProject(request, id, deps)` | `GET /api/views/projects/:id` | `countByType` |
| `viewMemories(request, id, deps)` | `GET /api/views/projects/:id/memories?type=&tag=` | `tag`があれば`searchByTagSummaries(id, [tag], 'any')`を`type`で絞る。なければ`listSummaries(id, { type, limit })`(`type`ありは500、なしは2,500)。未知の`type`は無視する。並びは`updated_at`の降順、同じなら名前順 |
| `viewMemory(request, id, name, deps)` | `GET /api/views/projects/:id/memories/:name` | `get`と`supersededByMap` |
| `viewGraph(request, id, deps)` | `GET /api/views/projects/:id/graph` | `KgGraphData`をそのまま返す |
| `viewSearch(request, deps)` | `GET /api/views/search?q=` | `viewProjects`と同じproject順に`searchSummaries(id, q, { limit: 50 })`。空の`q`は検索せず`[]` |

エラーは本文`text/plain`で、401 `authentication required`、403 `project access denied`、404 `memory not found`、400(slug不正)、その他500 `request failed`。500の原因は`error.name`だけをlogへ出す。

- [x] **Step 1: 失敗するtestを書く**

```ts
test.each(['/api/auth/me', '/api/views/projects', '/api/views/projects/p', '/api/views/projects/p/memories',
  '/api/views/projects/p/memories/m', '/api/views/projects/p/graph', '/api/views/search?q=x'])('%s はcookieなし・Bearerだけなら401', async (path) => {
  expect((await call(path)).status).toBe(401);
  expect((await call(path, { headers: { authorization: `Bearer ${pat}` } })).status).toBe(401);
});
test('memberでないprojectと存在しないprojectは、同じ403と本文を返す', async () => {
  for (const suffix of ['', '/memories', '/memories/m', '/graph']) {
    const other = await call(`/api/views/projects/${othersProject}${suffix}`, { session });
    const missing = await call(`/api/views/projects/no-such-project${suffix}`, { session });
    expect([other.status, await other.text()]).toEqual([403, 'project access denied']);
    expect([missing.status, await missing.text()]).toEqual([403, 'project access denied']);
  }
});
test('project一覧と検索は、memberのprojectと__shared__だけを含む', async () => {
  const { projects } = await (await call('/api/views/projects', { session })).json<ProjectsViewResponse>();
  expect(projects.map((item) => item.id).sort()).toEqual(['__shared__', mine].sort());
  // mine・othersProjectの両方に「検索語」を含む記憶がある
  const { results } = await (await call('/api/views/search?q=検索語', { session })).json<SearchViewResponse>();
  expect(results.map((item) => item.project_id)).toEqual([mine]);
  expect(results[0]!.memory).not.toHaveProperty('body');
});
test('記憶の一覧はtype・tagで絞れ、置き換え先を返す', async () => {
  // old(project, tag a)、new(project, tag a, supersedes: [old])、note(feedback, tag a)
  const body = await (await call(`/api/views/projects/${mine}/memories?type=project&tag=a`, { session })).json<MemoriesViewResponse>();
  expect(body.memories.map((item) => item.name).sort()).toEqual(['new', 'old']);
  expect(body.superseded_by).toEqual({ old: 'new' });
});
test('記憶の詳細は本文を返し、ない名前は404', async () => {
  const found = await (await call(`/api/views/projects/${mine}/memories/old`, { session })).json<MemoryViewResponse>();
  expect(found.memory.body).toBe('本文');
  expect(found.superseded_by).toBe('new');
  expect((await call(`/api/views/projects/${mine}/memories/missing`, { session })).status).toBe(404);
});
test('不正なslugは400、__shared__は誰でも読める', async () => {
  expect((await call('/api/views/projects/Bad_Slug', { session })).status).toBe(400);
  expect((await call('/api/views/projects/__shared__', { session })).status).toBe(200);
});
test('can_manage_shared はcuratorだけtrue', async () => {
  expect(await (await call('/api/auth/me', { session })).json()).toEqual({ user_id: 'user-1', can_manage_shared: false });
  expect(await (await call('/api/auth/me', { session: curatorSession })).json()).toEqual({ user_id: 'curator-1', can_manage_shared: true });
});
test('応答はcacheさせない', async () => {
  expect((await call('/api/views/projects', { session })).headers.get('cache-control')).toBe('no-store');
});
```

- [x] **Step 2:** `pnpm --dir cloudflare exec vitest run test/view-routes.test.ts`で、404によるFAILを確認する。
- [x] **Step 3:** 上の表のとおりhandlerと`viewRoutes(deps: (c: WorkerContext) => HttpDeps): Hono<{ Bindings: Env }>`を実装し、`index.ts`へ加える。DO RPCを越えたエラーは`memory-handlers.ts`と同じく`name`でも判定する。
- [x] **Step 4:** Step 2のコマンド、`pnpm --dir cloudflare typecheck`、`pnpm exec vitest run tests/lib/workers-safe.test.ts`がPASSすることを確認する。
- [x] **Step 5: Commit** — `feat(cloudflare): Web UI用の読み取りAPIを追加`

### Task 3: Dashboard集計とそのDO

**Files:**
- Create: `src/lib/telemetry/dashboard.ts`、`cloudflare/src/dashboard-aggregator.ts`
- Modify: `src/app/dashboard/page.tsx`、`src/lib/http/view-types.ts`、`src/lib/http/view-handlers.ts`、`cloudflare/src/routes/views.ts`、`cloudflare/src/deps.ts`、`cloudflare/src/env.ts`、`cloudflare/src/index.ts`(DO classのexport)、`cloudflare/wrangler.jsonc`、`src/lib/workers-safe.ts`
- Test: `tests/lib/telemetry/dashboard.test.ts`、`cloudflare/test/dashboard-view.test.ts`。`tests/app/dashboard.test.ts`は無変更で通す。

**Interfaces:**
- Produces:

```ts
// src/lib/telemetry/dashboard.ts
export function parseDays(value: string | null | undefined): number; // 1〜365の整数へ丸める。数値でなければ30
export interface DashboardScope { days: number; projectIds?: string[]; userId?: string; selectedProject?: string }
export interface DashboardData {
  days: number; window_start: string; window_end: string; telemetry_unavailable: boolean;
  summary: TelemetrySummary; previous: TelemetrySummary; series: DailyMetric[]; tools: ToolMetric[];
  projects: ProjectMetric[]; errors: ErrorMetric[]; curator_runs: CuratorRunStatus[] | null;
  curator_copy_outdated: boolean; project_facts: number; session_summaries: number;
}
/** `load`が失敗したら0件で集計し、`telemetry_unavailable: true`・`curator_runs: null`にする。 */
export async function loadDashboard(load: (range: { from: Date; to: Date }) => TelemetryRow[] | Promise<TelemetryRow[]>, scope: DashboardScope, now?: Date): Promise<DashboardData>;

// view-types.ts
export type DashboardViewResponse = DashboardData & { selected_project: string | null; accessible_projects: AccessibleProject[] };

// view-handlers.ts
export interface DashboardDeps extends HttpDeps { dashboard(userId: string, scope: DashboardScope): Promise<DashboardData> }
export function viewDashboard(request: Request, deps: DashboardDeps): Promise<Response>; // GET /api/views/dashboard?days=&project=

// cloudflare/src/dashboard-aggregator.ts
export class DashboardAggregator extends DurableObject<Env> { load(scope: DashboardScope): Promise<DashboardData> }
```

- `AccessibleProject`(`{ project_id; role }`)は`view-types.ts`へ移し、`ProjectManagementPanel.tsx`から再exportする。
- DOは`env.DASHBOARD.idFromName(userId)`で選び、`D1TelemetryStore`から読むだけで、何も保存しない。`wrangler.jsonc`へbinding `DASHBOARD`とmigration `{ "tag": "v2", "new_sqlite_classes": ["DashboardAggregator"] }`を**追加**する(`v1`は変えない)。
- `workerHttpDeps`の戻り値は`DashboardDeps & { authStore: D1AuthStore }`にする。認可(project絞り込みの`assertProjectAccess`と、絞り込みなしの`projectIds`=本人のproject + `__shared__`)はhandlerが済ませ、DOは受け取ったscopeを信頼する。

- [x] **Step 1: 失敗するtestを書く**

```ts
// tests/lib/telemetry/dashboard.test.ts
test.each([[null, 30], ['abc', 30], ['0', 1], ['7.9', 7], ['999', 365]])('parseDays(%s) = %i', (value, days) => {
  expect(parseDays(value)).toBe(days);
});
test('対象外projectと他人のproject指定なしeventを除き、前期間と分けて集計する', async () => {
  // 当期間: 'mine' 2件・'other' 1件・__global__(u1) 1件・__global__(u2) 1件。前期間: 'mine' 1件。
  const data = await loadDashboard(() => rows, { days: 7, projectIds: ['mine', '__shared__'], userId: 'u1' }, NOW);
  expect(data.summary.calls).toBe(3);
  expect(data.previous.calls).toBe(1);
  expect(data.series).toHaveLength(7);
  expect(data.projects.map((item) => item.project_id)).toEqual(['__global__', 'mine']);
});
test('読み取りに失敗したら、0件と「読めなかった」ことを返す', async () => {
  const data = await loadDashboard(async () => { throw new Error('down'); }, { days: 7 }, NOW);
  expect(data).toMatchObject({ telemetry_unavailable: true, curator_runs: null, summary: { calls: 0 } });
});

// cloudflare/test/dashboard-view.test.ts
test('memberでないprojectの指定は403で、集計を呼ばない');  // 403 'project access denied'、D1のtelemetry_eventsを読まない
test('自分のprojectの件数だけを返す');                      // othersProjectの行が projects・summary に含まれない
test('project指定なしなら accessible_projects にroleを付けて返す');
test('telemetry_eventsが読めなくても200で telemetry_unavailable: true');  // tableをDROPして確かめる
```

- [x] **Step 2:** `pnpm exec vitest run tests/lib/telemetry/dashboard.test.ts`と`pnpm --dir cloudflare exec vitest run test/dashboard-view.test.ts`でFAILを確認する。
- [x] **Step 3:** `dashboard/page.tsx`の集計部分を`loadDashboard`へ移し、pageもそれを呼ぶ。`load`が失敗したときのlogは現行の文言のままにする。続けてDO・handler・配線を実装する。
- [x] **Step 4:** Step 2のコマンド、`pnpm exec vitest run tests/app/dashboard.test.ts tests/lib/workers-safe.test.ts`、両方の型検査がPASSすることを確認する。
- [x] **Step 5: Commit** — `feat(cloudflare): Dashboardの集計をDurable Objectで行う`

### Task 4: SPAの土台(build、router、ログイン、header)

**Files:**
- Create: `cloudflare/web/index.html`、`cloudflare/web/vite.config.ts`、`cloudflare/web/tsconfig.json`、`cloudflare/web/public/_headers`、`cloudflare/web/src/{main.tsx,routes.tsx,api.ts}`、`cloudflare/web/src/shims/{next-link.tsx,next-navigation.ts}`、`cloudflare/web/src/pages/{ErrorPage.tsx,SignPage.tsx}`
- Delete: `cloudflare/public/index.html`
- Modify: `cloudflare/package.json`、`cloudflare/pnpm-lock.yaml`、`cloudflare/wrangler.jsonc`(`assets.directory`を`./dist-web`)、`.gitignore`(`/cloudflare/dist-web/`)、`eslint.config.mjs`(`cloudflare/dist-web/**`を除外)
- Test: `cloudflare/web/test/{router.test.tsx,headers.test.ts,versions.test.ts}`、`cloudflare/test/routing.test.ts`

**Interfaces:**
- Consumes: `GET /api/auth/me`(Task 2)。
- Produces:
  - `apiGet<T>(path: string, signal?: AbortSignal): Promise<T>`: 401は`redirect('/sign-in')`をthrow、その他の非2xxは`ApiError`をthrow。`class ApiError extends Error { readonly status: number }`。
  - `routes: RouteObject[]`。`Header`を持つ外枠の下に、公開の`/sign-in/*`・`/sign-up/*`と、`id: 'session'`のloader(`apiGet<MeResponse>('/api/auth/me')`)を持つ保護layoutを置く。Task 5・6は保護layoutの`children`へ加える。
  - `ErrorPage`: 保護layout自身(sessionの確認の失敗)と、その内側の各routeの`errorElement`。どちらもHeaderは残る。表示は403「このプロジェクトへのアクセス権がありません。」、404「見つかりませんでした。」、その他「読み込みに失敗しました。」と、`useRevalidator().revalidate`を呼ぶ「再試行」ボタン。未定義のURL(`path: '*'`)も404の表示にする。
  - `useRouter(): { push(href: string): void; refresh(): void; back(): void }`: `push`は`/oauth/`・`/api/`で始まるURLなら`window.location.assign`、それ以外は`navigate`。`refresh`は`revalidate`。
- script(`cloudflare/package.json`):
  - `"build:web": "vite build -c web/vite.config.ts"`
  - `"test": "pnpm build:web && vitest run && vitest run -c web/vite.config.ts"`
  - `"typecheck": "tsc --noEmit && tsc --noEmit -p web/tsconfig.json"`
  - `"build": "pnpm build:web && wrangler deploy --dry-run --outdir dist"`
  - `"dev": "pnpm build:web && wrangler dev"`、`"dev:web": "vite build -c web/vite.config.ts --watch"`

- [x] **Step 1: 依存と設定を加える**

`pnpm --dir cloudflare add -E react@19.3.0 react-dom@19.3.0`、`pnpm --dir cloudflare add react-router@^8.5.5`、`pnpm --dir cloudflare add -D vite@^8.4.4 @vitejs/plugin-react@^6.4.0 @types/react@^19 @types/react-dom@^19 happy-dom@^21 @testing-library/react@^16.3.3`。

`vite.config.ts`で決めておく値: `root`は`cloudflare/web`、`build.outDir`は`cloudflare/dist-web`(`emptyOutDir: true`)、`chunkSizeWarningLimit: 1500`、`server.fs.allow`はリポジトリroot、aliasは`@`→`src`・`next/link`・`next/navigation`→shims、`dedupe: ['react', 'react-dom']`、`define`で`process.env.NEXT_PUBLIC_FIREBASE_{API_KEY,AUTH_DOMAIN,PROJECT_ID,APP_ID}`→`'undefined'`、testは`environment: 'happy-dom'`。`tsconfig.json`は`../tsconfig.json`を継承し、`lib`にDOM、`jsx: react-jsx`、aliasと同じ`paths`を持つ。`main.tsx`は`src/app/globals.css`を読む。`index.html`は`lang="ja"`、titleは`long-term-memory`、inline scriptなし。

- [x] **Step 2: 失敗するtestを書く**

`router.test.tsx`は`createMemoryRouter(routes, { initialEntries })`をrenderし、`fetch`を差し替える。`@/lib/auth/firebase-client`は`vi.mock`する。

```tsx
test('sessionがなければ /sign-in へ移る', async () => {
  respond({ '/api/auth/me': 401 });
  const router = open('/projects');
  await screen.findByRole('heading', { name: 'ログイン' });
  expect(router.state.location.pathname).toBe('/sign-in');
});
test.each([500, 'network-error'])('sessionの確認が%sで失敗したら、ログインへ移さず再試行できる', async (failure) => {
  respond({ '/api/auth/me': failure });
  const router = open('/projects');
  await screen.findByText('読み込みに失敗しました。');
  expect(router.state.location.pathname).toBe('/projects');
  expect(screen.getByRole('button', { name: '再試行' })).toBeTruthy();
});
test('ログアウト後のrefreshで /sign-in へ移る', ...);        // AuthControlsの「ログアウト」を押し、meを401に変えて確かめる
test('OAuthの途中でログインしたら、ページ全体を同意画面へ移す', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  const transaction = `ltm_oatx_${'b'.repeat(43)}`;
  open(`/sign-in?oauth_transaction=${transaction}`);
  await signInWithPasswordForm();                            // フォームへ入力して送信する
  await waitFor(() => expect(assign).toHaveBeenCalledWith(`/oauth/authorize?oauth_transaction=${transaction}`));
});
test('不正な oauth_transaction は無視して / へ移る', ...);   // `?oauth_transaction=//evil.example` でassignが呼ばれず、pathnameが'/'
test('未定義のURLは「見つかりませんでした。」とHeaderを表示する', ...);
```

`headers.test.ts`(CF-11):`web/public/_headers`を読み、`/*`のheaderが`COMMON_SECURITY_HEADERS`の全項目と`Content-Security-Policy: ${buildContentSecurityPolicy()}`に**過不足なく**一致すること、`/assets/*`が`Cache-Control: public, max-age=31536000, immutable`だけを持つこと、各行が2,000文字以下であることを確かめる。
`versions.test.ts`: ルートと`cloudflare/`の`package.json`で`react`・`react-dom`が同じ文字列である。
`routing.test.ts`へ加える: `/p/x/memories`のHTMLが`/assets/`のscriptを参照し、その`/assets/*.js`が200で`text/javascript`を返す。`/api/views/unknown`はJSONの404のまま。

- [x] **Step 3:** `pnpm --dir cloudflare exec vitest run -c web/vite.config.ts`でFAILを確認する。
- [x] **Step 4:** 上のInterfacesのとおり実装する。`SignPage({ mode })`は`<main className="auth-shell">`に`FirebaseAuthForm`を置き、`continuation`は`oauthAuthorizationContinuation(searchParams.get('oauth_transaction'))`とする。`index.ts`の`notFound`の挙動は変えない。
- [x] **Step 5:** `pnpm --dir cloudflare test`、`pnpm --dir cloudflare typecheck`、`pnpm --dir cloudflare build`、`pnpm lint`がPASSし、`grep -c 'process\.env' cloudflare/dist-web/assets/*.js`が`0`であることを確認する。
- [x] **Step 6: Commit** — `feat(cloudflare): Vite + React SPAの土台とログインを追加`

### Task 5: 読むだけの画面(一覧・検索・project・記憶・graph)

**Files:**
- Create: `src/components/views/{ProjectsView,SearchView,ProjectView,MemoriesView,MemoryDetailView,GraphView}.tsx`、`cloudflare/web/src/pages/read-pages.tsx`
- Modify: `src/app/page.tsx`、`src/app/search/page.tsx`、`src/app/p/[slug]/page.tsx`、`src/app/p/[slug]/graph/page.tsx`、`src/app/p/[slug]/memories/page.tsx`、`src/app/p/[slug]/memories/[name]/page.tsx`、`cloudflare/web/src/routes.tsx`
- Test: `cloudflare/web/test/read-pages.test.tsx`。`tests/app/pages.test.ts`は無変更で通す。

**Interfaces:**
- Consumes: Task 2の応答型、`apiGet`、`routes`。
- Produces(現行pageのJSXをそのまま移す。文言・class・hrefを変えない):
  - `ProjectsView({ projects }: { projects: ProjectSummary[] })`
  - `SearchView({ query, results }: { query: string; results: SearchViewResponse['results'] })`
  - `ProjectView({ slug, counts }: { slug: string; counts: Record<MemoryType, number> })`
  - `MemoriesView({ slug, type, tag, memories, supersededBy }: { slug: string; type?: MemoryType; tag: string; memories: MemorySummary[]; supersededBy: Record<string, string> })`
  - `MemoryDetailView({ slug, memory, replacement }: { slug: string; memory: Memory; replacement?: string })`
  - `GraphView({ slug, data }: { slug: string; data: KgGraphData })`
- `<form method="get">`はそのまま使う。SPAでもページを読み込み直し、Static Assetsのfallbackを経て同じURLが開く。
- slug・nameの検査はloaderの先頭で行い、不正なら通信せずに現行と同じ`Invalid project slug.`を表示する。

- [x] **Step 1: 失敗するtestを書く**

```tsx
test('/ はproject一覧を表示する', ...);                       // 名前のリンク先 /p/alpha、件数、sharedの印、未更新は「—」
test('/search?q=語 は語をAPIへ渡し、結果を表示する', ...);     // fetch先が /api/views/search?q=%E8%AA%9E、空のqは案内文
test('/p/alpha は種別ごとの件数と合計を表示する', ...);        // {project: 2, feedback: 1, 他0} で '3 memories'
test('/p/alpha/memories?type=project&tag=a は条件をAPIへ渡し、置き換え先を示す', ...);
test('__shared__ の一覧と詳細には Delete・Edit を出さない', ...);
test('/p/alpha/memories/m は本文をMarkdownとして表示し、javascript: のリンクを無効にする', async () => {
  // body: '# 見出し\n\n[x](javascript:alert(1))'
  await screen.findByRole('heading', { name: '見出し' });
  expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
});
test('/p/alpha/graph は件数とgraphを表示する', ...);           // 'memories: 1 / entities: 0 / edges: 0'
test('/p/Bad_Slug は通信せずに Invalid project slug. を表示する', ...);
test('403は「アクセス権がありません」、404は「見つかりませんでした。」とHeaderを表示する', ...);
test('表示中にsessionが切れて401になったら /sign-in へ移る', ...); // meは200、/api/views/* だけ401
test('別の記憶へのリンクを押すと、新しい記憶の内容に替わる', ...);
```

`...`のtestも、コメントの値をそのままassertionにする。

- [x] **Step 2:** `pnpm --dir cloudflare exec vitest run -c web/vite.config.ts`でFAILを確認する。
- [x] **Step 3:** JSXを`views/`へ移してNext.jsのpageから使い、`pnpm exec vitest run tests/app/pages.test.ts`がPASSすることを確かめる。そのあとSPAのloaderとrouteを書く。loaderは`request.signal`を`apiGet`へ渡す。`GraphView`には`key={slug}`を付ける。
- [x] **Step 4:** Step 2のコマンド、`pnpm test`、`pnpm exec tsc --noEmit`、`pnpm lint`、`pnpm --dir cloudflare typecheck`がPASSすることを確認する。
- [x] **Step 5: Commit** — `feat(cloudflare): 一覧・検索・記憶・graphの画面をSPAで表示`

### Task 6: 操作する画面(編集・project管理・設定・Dashboard)

**Files:**
- Create: `src/components/views/{MemoryEditView,ProjectManagementView,DashboardView}.tsx`、`cloudflare/web/src/pages/manage-pages.tsx`
- Modify: `src/app/p/[slug]/memories/[name]/edit/page.tsx`、`src/app/projects/page.tsx`、`src/app/dashboard/page.tsx`、`cloudflare/web/src/routes.tsx`
- Test: `cloudflare/web/test/manage-pages.test.tsx`。`tests/app/dashboard.test.ts`と`tests/components/*`は無変更で通す。

**Interfaces:**
- Consumes: `viewMemory`・`viewDashboard`の応答、既存の`GET /api/projects`・`GET /api/auth/tokens`・`GET /api/auth/oauth-grants`、loader `session`の`MeResponse`。
- Produces:
  - `MemoryEditView({ slug, name, memory }: { slug: string; name: string; memory: Memory })`
  - `ProjectManagementView({ projects, currentUserId, selectedProjectId, canManageShared })`(型は`ProjectManagementPanel`のpropsと同じ)
  - `DashboardView({ data }: { data: DashboardViewResponse })`。`displayDay`・`displayIso`・`queryLink`・`projectLink`は現行pageからここへ移す。
- 設定画面はAPIの応答から現行pageと同じfield(`id, token_prefix, label, created_at, expires_at, revoked_at`)だけを`PatTokenSettings`へ渡す。
- componentは初期値をstateへ写すので、SPAでは対象が変わったら作り直す: `MemoryEditView`は`key={slug + '/' + name}`、`ProjectManagementView`は`key={selectedProjectId ?? ''}`。
- `/projects?project=`がmemberでないprojectなら、現行と同じく403の画面にする(`GET /api/projects`の一覧にあるかで判定)。`/p/__shared__/memories/:name/edit`は通信せず`shared scope is read-only`を表示する。

- [x] **Step 1: 失敗するtestを書く**

```tsx
test('編集画面を別の記憶へ切り替えると、入力値も保存先も新しい記憶になる', async () => {
  const router = open('/p/alpha/memories/first/edit');
  fireEvent.change(await screen.findByLabelText('Body'), { target: { value: '書きかけ' } });
  await act(() => router.navigate('/p/alpha/memories/second/edit'));
  await waitFor(() => expect((screen.getByLabelText('Body') as HTMLTextAreaElement).value).toBe('secondの本文'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(lastPut()).toMatchObject({ url: '/api/memories/second?project_id=alpha', body: { body: 'secondの本文' } }));
});
test('保存すると詳細へ移り、更新後の本文を表示する', ...);
test('保存が403なら編集画面に残り、入力値とエラーを表示する', ...);
test('一覧で削除すると、その記憶が一覧から消える', ...);        // window.confirmをtrueにし、DELETE後の一覧応答から除く
test('/projects でprojectを選ぶとURLが変わり、戻るで前のprojectに戻る', ...);
test('memberでないprojectの /projects?project=other は403の表示になる', ...);
test('共有履歴は can_manage_shared のときだけ表示する', ...);
test('/settings/tokens はPATとOAuth接続の一覧を表示する', ...);
test('/dashboard?days=7&project=alpha は条件をAPIへ渡し、期間リンクがprojectを保つ', ...); // '/dashboard?days=90&project=alpha'
test('telemetry_unavailable なら読み込めなかったことを表示する', ...); // '利用履歴を読み込めませんでした。'を含む
```

- [x] **Step 2:** `pnpm --dir cloudflare exec vitest run -c web/vite.config.ts`でFAILを確認する。
- [x] **Step 3:** JSXを移し、Next.js側のtestを通してからSPAのloaderとrouteを書く。
- [x] **Step 4:** Task 5のStep 4と同じ検査がPASSすることを確認する。
- [x] **Step 5: Commit** — `feat(cloudflare): 編集・project管理・設定・Dashboardの画面をSPAで表示`

### Task 7: ローカルでの全画面確認

**Files:**
- Modify: `cloudflare/scripts/dev-bootstrap.mjs`、`cloudflare/README.md`、`docs/cloudflare-poc-results.md`(9章を追加)

**Interfaces:**
- Produces: `node cloudflare/scripts/dev-bootstrap.mjs --web-session`。project `smoke`の用意までは同じで、PATは作らず、有効期限8時間の`ltm_session`の値だけを標準出力へ出し、失効させない。引数なしの動作と出力は変えない。ローカルD1(`--local`)だけに書く。

- [x] **Step 1:** `--web-session`を実装する。引数なしと`--web-session`を1回ずつ実行し、前者のPATで`scripts/cloud-run-smoke.ts`がPASSすること、後者の値をcookieにした`GET /api/auth/me`が200になることを確かめる。
- [x] **Step 2:** `pnpm --dir cloudflare dev`を起動し、`/api/mcp`の`remember_project_fact`・`remember_feedback`で、link・entities・triples・`supersedes`を持つ記憶を4件入れる。
- [x] **Step 3:** 実browser(Playwrightのchromium)へcookieを入れ、次の全画面を1280px幅と390px幅で開く。各画面で、表示内容、console error 0件、CSP違反0件、直接URLを開いたときの表示(再読み込み)を確かめ、合否を結果文書へ書く。

| 画面 | 操作 |
|---|---|
| `/` | projectへ移動 |
| `/search` | 日本語で検索し、詳細へ移動 |
| `/p/smoke` | 種別リンク |
| `/p/smoke/memories` | type・tagで絞り込み、削除 |
| `/p/smoke/memories/:name` | Markdown、置き換え先、link |
| `/p/smoke/memories/:name/edit` | 保存、Cancel |
| `/p/smoke/graph` | 表示切替、ダブルクリックで詳細へ移動 |
| `/projects` | project作成、選択、member表示、棚卸し設定の保存、履歴と復元 |
| `/dashboard` | 7・30・90日、project絞り込み |
| `/settings/tokens` | PATの作成と失効、OAuth接続の表示 |
| 不正なURL、member外project、ない記憶 | Task 5の表示 |

- [x] **Step 4:** `/`と`/p/smoke/memories`のHTML応答に`_headers`のheaderとCSPが付くことを`curl -sI`で確かめ、記録する。
- [x] **Step 5(ユーザーの作業):** `/sign-in`・`/sign-up`は実在するFirebase設定とアカウントを要する。ユーザーが`.dev.vars`へFirebaseのWeb設定(公開値)を入れ、Google popup・Email/Passwordのログインとログアウトを確かめる。`localhost`が承認済みドメインになければFirebase側へ追加する。確認が済むまで、Phase 3を「完了」と書かない。 → 2026-12-29にGoogle popupのログインとログアウトを確認した。Email/Passwordのログインは行わず、未確認として`docs/cloudflare-poc-results.md` 9.5に残した。
- [x] **Step 6: Commit** — `docs(cloudflare): Phase 3の全画面確認の手順と結果を記録`

### Task 8: 文書とCI

**Files:**
- Modify: `AGENTS.md`、`cloudflare/README.md`、`docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`、`docs/superpowers/plans/2026-11-28-cloudflare-migration.md`、`.github/workflows/test.yml`(必要な変更は下記)

- [x] **Step 1: 設計書9章**へPhase 3の決定を書く。読み取りAPIの一覧、`DashboardAggregator`を置いた理由と計測値、画面JSXの共有とshim(Phase 6でreact-routerのimportへ置き換えて消す)、bundleを分割しない理由。CF-11を解消済みにする。
- [x] **Step 2: 設計書9章の挙動差**へ追加する。Workerの`/`は記憶が0件のprojectも表示する。project画面の件数は500件で頭打ちにならない。種別指定なしの一覧は、種別ごとに500件ではなく合計2,500件まで。未ログイン時の移動先は`?redirect=`のない`/sign-in`。
- [x] **Step 3: CI**は`cloudflare` jobの既存の3コマンドがSPAのbuild・test・型検査を含む(Task 4のscript)。`cloudflare/dist-web`がないcheckoutで`pnpm --dir cloudflare test`が通ることを、`rm -rf cloudflare/dist-web`のあとに実行して確かめる。通れば`test.yml`は変えない。
- [x] **Step 4:** `AGENTS.md`にSPAの場所、`src/components/views/`の役割、`next/*`のshim、`_headers`の一致test、`dist`と`dist-web`の違いを書く。READMEのコマンド表と構成を更新する。ロードマップのPhase 3は、Task 7のStep 5が済んでいれば「完了」、済んでいなければ「実装済み・ログイン確認待ち」とする。
- [x] **Step 5: 最終検査** — `pnpm lint`、`pnpm exec tsc --noEmit`、`pnpm test`、`NODE_ENV=production pnpm build`、`pnpm --dir cloudflare test`、`pnpm --dir cloudflare typecheck`、`pnpm --dir cloudflare build`、`git diff --check`がすべて成功する。
- [x] **Step 6: Commit** — `docs: Cloudflare移行Phase 3の決定と手順を記録`
