# Next.js廃止(Cloudflare移行 Phase 6a)Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本番で使わなくなったNext.jsアプリと、その配布・CI・依存を取り除き、画面はCloudflare WorkerのSPAだけにする。

**Architecture:** 画面のcomponentを`src/components/`から`cloudflare/web/src/`へ移し、`next/*`のshimをやめて`react-router`を直接使う。`src/lib/`のうちWorkerと共有するcodeは動かさず、Next.jsだけが使っていた配線を消す。ルートのpackageは、共有library・curator・移行scriptとそのtestだけを持つ。

**Tech Stack:** Node.js 24、pnpm 11.1.3、React 19.3.0、React Router 8、Vite 8、Hono、Vitest 4、ESLint 9(typescript-eslint)

**Spec:** `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(5.7、7章のPhase 6、9章)。ロードマップは`docs/superpowers/plans/2026-11-28-cloudflare-migration.md`。

## Global Constraints

- **developへのmergeは、切替後2週間の確認を待たない(2026-12-30に決定)。** 待つのはCloud Runへ戻せるようにするためだったが、Cloud Runは削除した。条件はCIの成功とユーザーの許可だけとする。`docs/superpowers/plans/2026-12-30-cloudflare-cutover.md`のTask 9と全PCの再登録の確認は、並行して続ける。
- Cloudflareへのdeploy、Cloud Run・GCP・GitHub Environmentの変更は、その都度ユーザーの許可を得てから行う。このplanではGCPのリソースとデータを消さない。
- publicリポジトリなので、Worker URL、project ID、UID、email、token、記憶名、記憶本文を、コード・文書・commit・PRに書かない。
- 画面の見た目、URL、APIの応答、認可境界を変えない。
- `cloudflare/`のpnpmコマンドに`--ignore-workspace`を付けない。依存は現在の範囲指定のまま移す。`react`と`react-dom`は`19.3.0`に固定する。
- `src/lib/workers-safe.ts`の規則と`tests/lib/workers-safe.test.ts`の検査を保つ。
- 文書は日本語。taskごとに`git diff --check`を通してcommitする。`main`と`develop`へ直接pushしない。

### 対象外

| 残すもの | 理由と扱い |
|---|---|
| Node版のMCP配線、local storage mode、`better-sqlite3`、Firestore・GCS adapter、`firebase-admin` | Next.jsには依存しない。契約test、`scripts/eval-recall.ts`、`scripts/preflight-migration.ts`、移行scriptが使う。Phase 6bの計画で扱う |
| `functions/`(Blocking Functions) | Firebase Authを続けて使うため残す |
| GCPのリソース、GitHubの`production` Environmentの値、WIF | Phase 6cで、ユーザーの許可を得て消す |
| GitHub ActionsからのWorkerのdeploy | 今の手動deployを続ける。自動化は別に決める |
| `scripts/cloud-run-smoke.ts`の改名 | Workerのsmokeにも使っている。名前だけの変更なので6bで判断する |

### Cloud Runへ戻す場合

2026-12-30にCloud Runと旧データを削除したので、戻せない(`docs/cloudflare-poc-results.md` 11.5節)。以前のcodeが必要になったら、Task 7で記録する削除直前のcommitを見る。

## Review Focus

1. **一時的な通信失敗のあとのログイン:** `/api/auth/config`の取得に一度失敗しても、再読み込みせずにもう一度押せばログインできる。いまは失敗したPromiseを使い回す(Task 4)。
2. **OAuthの途中のログイン:** ログイン後に、SPAの404ではなくWorkerの同意画面(`/oauth/authorize`)へページ全体で移る(Task 4)。
3. **CIの検査の消失:** `functions/`のtestは`cloud-run.yml`だけ、ルートの型検査は`next build`だけが行っている。どちらも消えずに`test.yml`で動く(Task 2)。
4. **ローカルのcurator:** `MCP_PUBLIC_URL`を省いたとき、消えた3939番ではなく`wrangler dev`の8787番へつなぐ(Task 6)。
5. **Next.jsの復活:** あとの依存追加やcopyで`next/*`のimportが戻ったら、testが失敗する(Task 5)。

## 事前調査で確かめたこと(2026-12-30)

使い捨てのcopyで削除と移動を一通り試した。

- `next/*`をimportするのは、`src/app/`、`src/proxy.ts`、`src/lib/auth/session.ts`、`src/components/`の12 file、`tests/proxy.test.ts`、`next.config.ts`だけである。
- 変更前のルートは、型検査・lintともエラー0、151 files / 945 testsがすべて成功する。
- 変更後の試作では、ルート・Worker・SPAの型検査とlintがエラー0、`build:web`が成功、Workerのtestは636件成功・1件skipだった。失敗したのは、このplanで直すtestだけである。
- `firebase`を`cloudflare/`へ移すと、build scriptの許可がないpnpmコマンドがすべて`ERR_PNPM_IGNORED_BUILDS`で失敗する。脆弱性のある`@grpc/grpc-js` 1.9系も入る。Task 4の設定で、どちらも解消した。
- `pnpm audit`の既存の指摘は、ルートがmoderate 3件、`cloudflare/`がlow 1件(`hono`)である。試作後の`cloudflare/`も同じ1件だった。
- `develop`と`main`のrulesetに必須のstatus checkはない。`cloud-run` workflowを消してもPRは止まらない。
- **未確認:** `functions/`のtest、`wrangler dev`での画面操作、Dev Containerのbuild。Task 6と7で確かめる。

## File Structure

| 変更後 | 変更前 | 役割 |
|---|---|---|
| `cloudflare/web/src/components/**` | `src/components/**` | 画面のcomponent |
| `cloudflare/web/src/globals.css` | `src/app/globals.css` | 全画面のCSS |
| `cloudflare/web/src/firebase-client.ts` | `src/lib/auth/firebase-client.ts` | browserのFirebaseログイン |
| `cloudflare/web/src/navigation.ts` | `cloudflare/web/src/shims/next-navigation.ts` | `useAppRouter`。Workerのpathはページ全体で移る |
| `tests/lib/oauth/authorization-page.test.ts` | `tests/components/oauth-authorization-page.test.ts` | 同意画面のHTMLのtest |
| `cloudflare/web/test/dashboard-view.test.tsx` | `tests/app/dashboard.test.ts` | Dashboardの表示のtest |

---

### Task 1: `tests/app`にしかない検証を移す

`tests/app/`の大半は、Workerの`test/*-routes.test.ts`とSPAの`web/test/`に同等のtestがある。ここでは、ないものだけを足す。どれも今の実装で成功するはずなので、失敗したら実装を変えず、挙動の差として報告する。

**Files:**
- Create: `cloudflare/web/test/dashboard-view.test.tsx`、`tests/lib/oauth/authorization-page.test.ts`
- Modify: `cloudflare/test/project-routes.test.ts`(`describe('/api/memories/:id')`)、`cloudflare/web/test/router.test.tsx`

**Interfaces:**
- Consumes: `loadDashboard(rows, scope, now?)`、`toolCallFields`、`connectFields`、`curatorRunEvent`、`curatorCopyEvent`、`DashboardView({ data }: { data: DashboardViewResponse })`、`renderOAuthAuthorizationPage(props)`

- [ ] **Step 1: Dashboardの表示testを書く**

`rows`はSQLiteを使わず、`tests/lib/telemetry/dashboard.test.ts`の`call`・`connect`と同じく`{ id, ...toolCallFields(...) }`で作る。`render(data)`は`createMemoryRouter`の中で`DashboardView`を描画し、`container`を返す。

| test名 | 確かめること |
|---|---|
| `期間を365日に丸め、日次の行を365個表示する` | `days: parseDays('999')`で、文字列`（JST・365日）`・`readless connection`・`get_memory`があり、`<time>`が365個 |
| `日次推移を3本の折れ線と表で表示する` | 7日で`日次推移の折れ線グラフ`と`表で表示`があり、`<polyline>`が3本、`<time>`が7個 |
| `棚卸しの報告がないことを示す` | 空の`rows`で`R6 通常棚卸し: 実行の報告がありません` |
| `棚卸しの試運転と失敗を区別し、利用件数に含めない` | `maintenance`の成功した試運転と`curation`の失敗で、`R6 通常棚卸し: 試運転中（書き込みなし`、`R6 共有集約: 最後の実行が失敗`、`エラーなし`があり、「呼び出し」の`.metric-value`が`0` |
| `棚卸し用コピーが古いときだけ知らせる` | `curatorCopyEvent(true)`だけなら`R6 棚卸し用コピー`がなく、あとに`curatorCopyEvent(false)`があれば`R6 棚卸し用コピー: 古いため更新が必要` |
| `履歴を読めないときは、未報告と断定しない` | `rows`が例外を投げると`利用履歴を読み込めませんでした`があり、`実行の報告がありません`がない |

- [ ] **Step 2: Workerの`/api/memories/:id`のtestを足す**

既存の`projectWithMemory()`と`call()`を使う。

| test名 | request | 応答 |
|---|---|---|
| `壊れたJSONは400` | `PUT`、body `{` | 400、本文`invalid JSON body` |
| `不正なproject_idは400` | `?project_id=../bad` | 400、`text/plain`で始まる`content-type`、本文`invalid project_id`を含む |
| `存在しない記憶のPUTは404` | 存在しない名前 | 404 |
| `予期しない失敗は詳細を返さない` | `vi.spyOn(DoMemoryRouter.prototype, 'updateAsync')`で`new Error('internal detail')`を投げる | 500、本文は`request failed`と完全一致 |

- [ ] **Step 3: 同意画面のtestを移す**

`tests/components/oauth-authorization-page.test.ts`の3 testを`tests/lib/oauth/authorization-page.test.ts`へ写し、importを`@/lib/oauth/authorization-page`へ変える。React版(`OAuthAuthorizationPage`)との比較は外し、期待する文字列は変えない。元のfileはTask 3で消す。

- [ ] **Step 4: 残りの差を確かめる**

次の挙動が`cloudflare/web/test/`にあるか調べ、なければ`router.test.tsx`へ足す。

- `/sign-in?oauth_transaction=<有効な値>`の「登録」リンクが、transactionを保った`/sign-up`を指す。逆も同じ。
- Headerに`Long term memory`と主要なナビゲーションがある。

- [ ] **Step 5: 実行する**

```bash
pnpm vitest run tests/lib/oauth/authorization-page.test.ts
pnpm --dir cloudflare build:web
pnpm --dir cloudflare exec vitest run test/project-routes.test.ts
pnpm --dir cloudflare exec vitest run -c web/vite.config.ts
```

Expected: すべてPASS

- [ ] **Step 6: Commit** — `test: Next.js廃止の前に画面とAPIの検証を移す`

---

### Task 2: Cloud Run用のCIとコンテナをやめる

**Files:**
- Delete: `.github/workflows/cloud-run.yml`、`Dockerfile`、`docker-compose.yml`、`.dockerignore`、`scripts/start-mcp.sh`、`tests/scripts/start-mcp.test.ts`
- Modify: `.github/workflows/test.yml`、`package.json`、`tests/deploy/{task8,auth-domain-restriction,mcp-oauth-deployment,memory-maintenance}.test.ts`

**Interfaces:**
- Produces: ルートの`pnpm typecheck`(`tsc --noEmit`)。CIのjob `test`・`functions`・`cloudflare`

- [ ] **Step 1: CIのtestを先に変える**

`auth-domain-restriction.test.ts`の対象を`.github/workflows/test.yml`へ変え、次の3行を求める。

```ts
for (const command of [
  'pnpm --dir functions install --frozen-lockfile --ignore-scripts',
  'pnpm --dir functions test',
  'pnpm --dir functions build',
]) expect(workflow).toContain(command);
```

`task8.test.ts`へ足す。

```ts
test('CIはルートの型検査を行い、Cloud Runへdeployしない', () => {
  expect(read('.github/workflows/test.yml')).toContain('- run: pnpm typecheck');
  expect(existsSync(resolve(root, '.github/workflows/cloud-run.yml'))).toBe(false);
  expect(existsSync(resolve(root, 'Dockerfile'))).toBe(false);
});
```

- [ ] **Step 2: 失敗を確かめる**

Run: `pnpm vitest run tests/deploy`
Expected: 上の2 testがFAIL

- [ ] **Step 3: workflowとscriptを変える**

- `package.json`に`"typecheck": "tsc --noEmit"`を足す。
- `test.yml`のjob `test`で、`bash -n scripts/start-mcp.sh`と`NODE_ENV=production pnpm build`を消し、`pnpm lint`のあとに`pnpm typecheck`を足す。
- `test.yml`にjob `functions`を足す。checkoutとsetupは既存のjobと同じ版を使い、`cache-dependency-path`は`functions/pnpm-lock.yaml`、commandはStep 1の3行とする。
- 上のDeleteのfileを消す。

- [ ] **Step 4: 消したfileを見るtestを直す**

- `task8.test.ts`: Node.jsの版の照合から`Dockerfile`と`cloud-run.yml`を外す。「Docker配布設定は…」は、Dev Containerのpnpmを確かめる2行だけを`Dev Containerはpackage.jsonと同じpnpmを使う`として残す。「Cloud Run workflowは…」と「CLOUD_RUN_DEPLOY_ENABLED=0で…」を消す。smokeのtestはすべて残す。
- `mcp-oauth-deployment.test.ts`と`memory-maintenance.test.ts`: `cloud-run.yml`を読むtestを1件ずつ消す。

- [ ] **Step 5: 実行する**

```bash
pnpm vitest run tests/deploy && pnpm typecheck && pnpm lint
pnpm --dir functions install --frozen-lockfile --ignore-scripts && pnpm --dir functions test && pnpm --dir functions build
```

Expected: すべて成功。`functions`のtestが0件でないこと

- [ ] **Step 6: Commit** — `ci: Cloud Run用のコンテナとdeployを廃止し、検査をtest workflowへまとめる`

---

### Task 3: Next.jsアプリ本体とサーバー側の配線を消す

このtaskのあとも、SPAは`src/components/`をshim経由で使う。そのため`next`のpackageはまだ残す。

**Files:**
- Move: `src/app/globals.css` → `cloudflare/web/src/globals.css`
- Delete: 残りの`src/app/**`、`src/proxy.ts`、`next.config.ts`、`src/components/OAuthAuthorizationPage.tsx`、`src/lib/auth/{session,web-principal}.ts`、`src/lib/web/access.ts`、`src/lib/http/deps-default.ts`
- Delete: `tests/app/**`、`tests/proxy.test.ts`、`tests/components/oauth-authorization-page.test.ts`、`tests/lib/auth/web-principal.test.ts`、`tests/lib/oauth/identity.test.ts`
- Modify: `cloudflare/web/src/main.tsx`、`src/lib/oauth/{identity,service,authorization-page}.ts`、`src/lib/http/deps.ts`、`cloudflare/src/routes/mcp.ts`、`tests/lib/auth/firebase.test.ts`、`tests/deploy/task8.test.ts`、`package.json`

**Interfaces:**
- Produces: `src/lib/oauth/identity.ts`は次のinterfaceだけを持つ(`service-core.ts`と契約testが使う)。

```ts
export interface OAuthIdentityProvider {
  getPrincipal(request: Request): Promise<{ userId: string; email: string | null } | null>;
}
```

- [ ] **Step 1: CSSを移し、`main.tsx`のimportを`./globals.css`へ変える**

`import './zod-jitless';`は最初のimportのまま動かさない。

- [ ] **Step 2: 上のDeleteのfileを消す**

- [ ] **Step 3: 残るcodeを直す**

- `identity.ts`: `FirebaseOAuthIdentityProvider`と`session`のimportを消す。
- `service.ts`: 既定の`identityProvider`を`{ getPrincipal: async () => null }`にする。Node版の`OAuthService`は契約testだけが使い、そのtestはproviderを渡す。
- 存在しないfileやNext.jsのrouteを指すcommentを、`deps.ts`・`authorization-page.ts`・`cloudflare/src/routes/mcp.ts`から除く。
- `firebase.test.ts`: `session`のimportと「session cookieを優先し…」のtestだけを消す。
- `task8.test.ts`: `nextConfig`のimport、「Next security headersは…」のtest、`src/app/`の2 fileの確認を消す。headerとCSPは`cloudflare/web/test/headers.test.ts`が確かめている。
- `package.json`: `dev`・`build`・`start`のscriptを消す。

- [ ] **Step 4: 参照が残っていないことを確かめる**

Run: `git grep -nE "@/app/|src/app/|auth/session'|web-principal|deps-default|web/access|FirebaseOAuthIdentityProvider" -- src tests cloudflare scripts`
Expected: 出力なし

- [ ] **Step 5: 実行する**

```bash
pnpm typecheck && pnpm lint && pnpm test
pnpm --dir cloudflare typecheck && pnpm --dir cloudflare test
```

Expected: すべて成功

- [ ] **Step 6: Commit** — `refactor!: Next.jsアプリとサーバー側の配線を削除する`

---

### Task 4: 画面を`cloudflare/web`へ移し、shimをやめる

**Files:**
- Move: `src/components/**` → `cloudflare/web/src/components/**`
- Move: `src/lib/auth/firebase-client.ts` → `cloudflare/web/src/firebase-client.ts`
- Move: `cloudflare/web/src/shims/next-navigation.ts` → `cloudflare/web/src/navigation.ts`
- Move: `tests/components/{firebase-auth-form,maintenance-panel,oauth-grant-settings,project-management}.test.ts`と`tests/lib/auth/firebase-client.test.ts` → `cloudflare/web/test/`
- Move: `cloudflare/web/test/next-navigation.test.tsx` → `navigation.test.tsx`
- Delete: `cloudflare/web/src/shims/`、`cloudflare/web/test/setup.ts`
- Modify: `cloudflare/{package.json,pnpm-lock.yaml,pnpm-workspace.yaml}`、`cloudflare/web/{vite.config.ts,tsconfig.json}`、`cloudflare/web/src/{routes.tsx,pages/*.tsx}`、`cloudflare/web/test/*`

**Interfaces:**
- Produces: `useAppRouter(): AppRouter`(`navigation.ts`。`push(href)`・`refresh()`・`back()`)
- Produces: `firebase-client.ts`のexportは名前も型も変えない。
- `@/`は今までどおりルートの`src/`を指す。`cloudflare/web/`の中は相対pathでimportする。

- [ ] **Step 1: 依存を足す**

`cloudflare/package.json`の`dependencies`へ`@xyflow/react ^12.10.2`、`d3-force ^3.0.0`、`firebase ^12.19.0`、`react-markdown ^10.1.0`、`devDependencies`へ`@types/d3-force ^3.0.10`を足す。`cloudflare/pnpm-workspace.yaml`は、installの前に次を足す。

```yaml
allowBuilds:
  '@firebase/util': false
  protobufjs: false
overrides:
  # firebaseの間接依存。親packageの範囲(~1.9.0)を外れるが、ルートと同じ理由で上げる。
  '@grpc/grpc-js@>=1.0.0 <1.13.7': ^1.14.7
```

Run: `pnpm --dir cloudflare install && pnpm --dir cloudflare install --frozen-lockfile && pnpm --dir cloudflare audit`
Expected: installは2回とも成功。auditに`@grpc/grpc-js`がない(既存の`hono`のlowは残ってよい)

- [ ] **Step 2: testを移し、新しい挙動のtestを書く**

移したtestのimportと`vi.mock`の対象を、`../src/…`へ変える。`next/link`・`next/navigation`のmockは消し、必要なら`createMemoryRouter`の中で描画する。

`firebase-client.test.ts`の`vi.stubEnv('NEXT_PUBLIC_…')`は、pathで応答を分けるfetchのmockへ替える。設定はmoduleにcacheされるので、testごとに`vi.resetModules()`してからimportする。

```ts
const CONFIG = { apiKey: 'public-api-key', authDomain: 'example.firebaseapp.com', projectId: 'firebase-project', appId: 'app-id' };
/** `/api/auth/config`は設定を返し、ほかは`other`へ渡す。 */
function stubFetch(other: () => Promise<Response>, config: () => Promise<Response> = async () => Response.json(CONFIG)) {
  const fetchMock = vi.fn((path: string) => (path === '/api/auth/config' ? config() : other()));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
```

次のtestを足す(Review Focus 1)。

```ts
test('Firebase設定の取得に失敗しても、次の操作で取り直す', async () => {
  const config = vi.fn(async () => Response.json(CONFIG)).mockRejectedValueOnce(new Error('network unavailable'));
  stubFetch(async () => new Response(null, { status: 204 }), config);
  const { signInWithGoogle } = await import('../src/firebase-client');
  await expect(signInWithGoogle()).rejects.toThrow('network unavailable');
  await signInWithGoogle();
  expect(config).toHaveBeenCalledTimes(2);
  expect(mocks.signInWithPopup).toHaveBeenCalledOnce();
});
```

`navigation.test.tsx`は関数名とimportだけを変える。`/oauth/authorize?x=1`でページ全体を移すtestと、`router.test.tsx`の「OAuthの途中でログインしたら…」は残す(Review Focus 2)。

- [ ] **Step 3: 失敗を確かめる**

Run: `pnpm --dir cloudflare exec vitest run -c web/vite.config.ts`
Expected: FAIL(`../src/firebase-client`などがない)

- [ ] **Step 4: componentとmoduleを移して直す**

- `import Link from 'next/link'`を`import { Link } from 'react-router'`へ、`<Link href=`を`<Link to=`へ変える(26か所)。普通の`<a href>`は変えない。
- `useRouter`を`useAppRouter`へ改名し、import元を`navigation.ts`にする。関数の中身は変えない。
- `'use client'`をすべて消す。
- `firebase-client.ts`: `envConfig()`を消し、常に`/api/auth/config`から取る。取得か検証に失敗したら`configPromise`を`null`へ戻す。`ALLOWED_EMAIL_DOMAIN`は`@/lib/auth/email-domain`からimportする。
- `vite.config.ts`: `next/*`のalias、`define`、`setupFiles`、Next.jsに触れるcommentを消す。`dedupe`は残す。
- `web/tsconfig.json`: `paths`の`next/*`を消す。
- 画面のfileにある、Next.jsと共有するという趣旨のcommentを直す。

- [ ] **Step 5: `versions.test.ts`を直す**

Reactはルートになくなる。版の照合を次へ替え、`NODE_ENV=production`のtestは残す。

```ts
test('reactとreact-domは同じ版に固定する', () => {
  const { react, 'react-dom': reactDom } = packageJson('cloudflare/package.json').dependencies;
  expect(react).toMatch(/^\d+\.\d+\.\d+$/);
  expect(reactDom).toBe(react);
});
```

- [ ] **Step 6: 実行する**

```bash
git grep -nE "next/(link|navigation)|use client|NEXT_PUBLIC|@/components" -- src cloudflare
pnpm --dir cloudflare typecheck && pnpm --dir cloudflare test && pnpm --dir cloudflare build
pnpm typecheck && pnpm lint && pnpm test
```

Expected: 1行目は出力なし。ほかはすべて成功

- [ ] **Step 7: Commit** — `refactor(cloudflare): 画面をSPAへ移しnext/*のshimを廃止する`

---

### Task 5: Next.jsの依存を消し、ESLintとTypeScriptの設定を置き換える

**Files:**
- Modify: `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`eslint.config.mjs`、`tsconfig.json`、`.gitignore`、`tests/deps.test.ts`
- Delete: `package-lock.json`(どこからも使われていない古いnpmのlockfile)

- [ ] **Step 1: 復活を防ぐtestを書く**

`tests/deps.test.ts`の既存の`firebase: expect.any(String)`を消し、次を足す(Review Focus 5)。

```ts
test('Next.jsに依存しない', () => {
  const read = (path: string) => readFileSync(resolve(import.meta.dirname, '..', path), 'utf8');
  for (const path of ['package.json', 'cloudflare/package.json']) {
    const manifest = JSON.parse(read(path)) as Record<'dependencies' | 'devDependencies', Record<string, string>>;
    const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(names.filter((name) => name === 'next' || name === 'eslint-config-next')).toEqual([]);
  }
  const files = execFileSync('git', ['ls-files', '*.ts', '*.tsx', '*.mts', '*.mjs'], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8' })
    .trim().split('\n').filter((path) => existsSync(resolve(import.meta.dirname, '..', path)));
  expect(files.length).toBeGreaterThan(100);
  expect(files.filter((path) => /(?:from|import|import\(|mock\()\s*['"]next(?:\/[^'"]*)?['"]/.test(read(path)))).toEqual([]);
});
```

Run: `pnpm vitest run tests/deps.test.ts`
Expected: FAIL(`next`と`eslint-config-next`が残っている)

- [ ] **Step 2: 依存を入れ替える**

- 消す: `next`、`react`、`react-dom`、`react-markdown`、`@xyflow/react`、`d3-force`、`firebase`、`@types/react`、`@types/react-dom`、`@types/d3-force`、`eslint-config-next`
- `devDependencies`へ足す: `eslint-plugin-react ^7.37.0`、`eslint-plugin-react-hooks ^7.1.0`、`typescript-eslint ^8.56.0`
- `pnpm-workspace.yaml`の`allowBuilds`と`onlyBuiltDependencies`から`sharp`と`unrs-resolver`を消す。`overrides`は、`firebase-admin`などが使うので残す。

- [ ] **Step 3: `eslint.config.mjs`を置き換える**

```js
import { defineConfig, globalIgnores } from 'eslint/config';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default defineConfig([
  tseslint.configs.recommended,
  {
    files: ['cloudflare/web/**/*.{ts,tsx}'],
    extends: [react.configs.flat.recommended, react.configs.flat['jsx-runtime'], reactHooks.configs.flat.recommended],
    settings: { react: { version: '19.3' } },
  },
  globalIgnores(['build/**', 'coverage/**', 'functions/lib/**', 'cloudflare/dist/**', 'cloudflare/dist-web/**', 'cloudflare/.wrangler/**']),
]);
```

`next`・`import`・`jsx-a11y`の規則はなくなる。hooksの規則、`no-explicit-any`、`jsx-key`が今までどおり違反を見つけることは、試作で確かめた。

- [ ] **Step 4: TypeScriptとgitignoreを直す**

- `tsconfig.json`: `plugins`と`jsx`を消し、`include`を`["**/*.ts", "**/*.mts"]`にする。`paths`は`scripts/curator/`が使うので残す。
- `.gitignore`: `/.next/`・`/out/`・`next-env.d.ts`を消し、見出しから「Next.js・」を除く。

- [ ] **Step 5: 実行する**

```bash
pnpm install && pnpm install --frozen-lockfile
grep -nE "^  '?(next|sharp|unrs-resolver)@" pnpm-lock.yaml
pnpm typecheck && pnpm lint && pnpm test && pnpm audit
pnpm --dir cloudflare typecheck && pnpm --dir cloudflare test
```

Expected: `grep`は出力なし。auditの指摘は、変更前のmoderate 3件から増えない(件数があるとexit codeは1になる)。ほかはすべて成功

- [ ] **Step 6: Commit** — `build!: Next.jsの依存を削除しESLint設定を置き換える`

---

### Task 6: 開発環境と文書を合わせる

**Files:**
- Modify: `.devcontainer/{devcontainer.json,compose.yaml,Dockerfile,README.md}`、`.env.example`
- Modify: `scripts/curator/{env.example,ltm-shared-curator.mcp.json,run-dated-curation.ts,run-curation.sh}`
- Modify: `tests/docs/post-mcp-setup.test.ts`、`tests/deploy/{dated-curation,task8}.test.ts`
- Modify: `README.md`、`AGENTS.md`、`cloudflare/README.md`、`docs/{reproduction-spec,memory-automation,cloud-run-production-deployment,google-cloud-cli-setup,cloudflare-poc-results}.md`、設計書、ロードマップ

- [ ] **Step 1: portのtestを先に変える**

- `post-mcp-setup.test.ts`: `localCurator`のURLの期待値を`http://localhost:8787/api/mcp`にする。
- `dated-curation.test.ts`へ足す(Review Focus 4)。

```ts
test('ローカルの既定の接続先はwrangler devである', () => {
  for (const path of ['scripts/curator/run-curation.sh', 'scripts/curator/run-dated-curation.ts', 'scripts/curator/env.example']) {
    const text = readFileSync(resolve(root, path), 'utf8');
    expect(text).toContain('http://localhost:8787');
    expect(text).not.toContain('localhost:3939');
  }
});
```

- `task8.test.ts`の「環境変数サンプルは…」: 必須の名前から`NEXT_PUBLIC_*`の4つを外し、`expect(env).not.toMatch(/^NEXT_PUBLIC_/m)`を足す。

Run: `pnpm vitest run tests/docs tests/deploy`
Expected: 上の3 testがFAIL

- [ ] **Step 2: 設定を変える**

- curatorの4 fileと`.env.example`の`localhost:3939`を`localhost:8787`へ変える。`.env.example`から`PORT`と`NEXT_PUBLIC_*`を消し、先頭のcommentを、scriptとNode版のtestが使う値だという説明へ変える。
- `.devcontainer`: port 3000と3939を8787(label `Worker(wrangler dev)`)へ替える。`NEXT_TELEMETRY_DISABLED`と`AUTH_REQUIRED: "0"`を消す。`postCreateCommand`は、ルートに続けて`pnpm --dir cloudflare install`も実行する。SSHの`127.0.0.1:2222:22`は変えない。
- `wrangler dev`はコンテナ内のloopbackで待つので、VS Codeの転送で開く。composeの`ports`へ8787を足さない。

- [ ] **Step 3: 文書を直す**

| 文書 | 変更 |
|---|---|
| `README.md` | ローカル開発を`cloudflare/README.md`の手順(`.dev.vars`、`pnpm --dir cloudflare dev`、`dev-bootstrap.mjs`)へ替える |
| `AGENTS.md` | Next.jsのbuild・route・componentの共有・shim・固定版、Cloud Runのrunner imageと自動deployの記述を、変更後の構成へ直す。`This is NOT the Next.js you know`の節を消す。「17 tools」「`list_projects`と`setup_client_environment`」「15 tools」の文は、testが確かめるので残す |
| `docs/reproduction-spec.md` | 実行基盤、環境変数、CI、固定版をWorkerの構成へ直す |
| `docs/memory-automation.md` | 確認手順の`NODE_ENV=production pnpm build`を、`pnpm typecheck`と`pnpm --dir cloudflare build`へ替える |
| `docs/cloud-run-production-deployment.md`、`docs/google-cloud-cli-setup.md` | 先頭に「2026-12-30に本番をWorkerへ移した。Cloud Runの手順は、戻す場合と削除のための記録」と書く。Firebase FunctionsとIdentity Platformの手順は現役だと明記する。`tests/deploy`が確かめる文は残す |
| `cloudflare/README.md`、`.devcontainer/README.md` | `src/shims/`、Next.js、port 3000・3939の記述を直す |
| 設計書 | 5.7と9章の「画面JSXの共有」に、このplanで解消したことを書く |
| `docs/cloudflare-poc-results.md` | 12章を足し、Task 7の結果を書く。過去の記録は変えない |

`docs/porting-guide-since-rust.md`と過去の計画書は、当時の記録なので変えない。

- [ ] **Step 4: 実行する**

```bash
pnpm vitest run tests/docs tests/deploy tests/scripts
docker compose -f .devcontainer/compose.yaml config --quiet
docker compose -f .devcontainer/compose.yaml build
git grep -nE "localhost:3939|pnpm dev\b|next (dev|build)|NODE_ENV=production pnpm build" -- README.md AGENTS.md .devcontainer .env.example scripts cloudflare/README.md docs/reproduction-spec.md docs/memory-automation.md
git diff --check
```

Expected: testとbuildが成功し、`git grep`は出力なし

- [ ] **Step 5: Commit** — `docs: 開発環境と文書をNext.jsのない構成へ合わせる`

---

### Task 7: 最終確認と本番反映

- [x] **Step 1: cleanな状態で全検査を行う**

`node_modules`のない新しいworktreeで、3つのpackageを`--frozen-lockfile`で入れ、Task 2〜6の検査をすべて実行する。`git diff --check origin/develop`も通す。test件数を変更前(ルート945件)と比べ、減った分が、消したtestと`cloudflare/`へ移したtestで説明できることを記録する。

- [x] **Step 2: ローカルのWorkerで確かめる**

`cloudflare/README.md`の手順で`pnpm --dir cloudflare dev`と`dev-bootstrap.mjs`を動かし、`scripts/cloud-run-smoke.ts`を`CLOUD_RUN_URL=http://localhost:8787`で実行する。
Expected: smokeがPASS

browserの幅1280pxと390pxで、`/`、`/dashboard`、`/projects`、`/p/<project>`、記憶の一覧・詳細・編集、`graph`、`/search`、`/settings/tokens`、`/sign-in`を開く。直接開いた場合と再読み込みでも表示され、console errorとCSP違反が0件であること。

- [x] **Step 3: mergeの条件を確かめる**

CIが成功していることを確かめる。`git rev-parse origin/develop`で削除直前のcommitを調べ、`docs/cloudflare-poc-results.md`の12章へ記録する。`main`へmergeしたあと、使われなくなったrepository variable `CLOUD_RUN_DEPLOY_ENABLED`を、ユーザーの許可を得て削除する。

- [x] **Step 4: PRを作り、ユーザーの許可を得てdevelopへmergeする**

CIのjob `test`・`functions`・`cloudflare`が、すべて成功していること。

- [x] **Step 5: ユーザーの許可を得てstagingへdeployし、確かめる**

stagingは2026-12-30に削除したので、先に`cloudflare/README.md`の手順でD1・R2を作り直し、Firebase Authの承認済みドメインへ登録する。

Run: `node cloudflare/scripts/deploy.mjs staging`

smokeに加え、Googleログイン、ログアウト、OAuthの途中のログインから同意画面への移動を確かめる。

- [x] **Step 6: ユーザーの許可を得てmainへmergeし、本番へdeployする**

Run: `node cloudflare/scripts/deploy.mjs production`(`origin/main`と同じcommitから)

Googleログインと主な画面、既存のCodex・Claude Codeの接続、翌日の棚卸しの成功を確かめる(棚卸しの確認は2026-12-31に残る)。問題があれば、ユーザーの許可を得て、直前のWorkerのversionへ`wrangler rollback`で戻す。D1とDOのschemaは変えないので、データを戻す必要はない。

- [x] **Step 7: 記録する**

結果を`docs/cloudflare-poc-results.md`の12章へ書き、ロードマップの6aを完了にする。

## 完了条件

- `next`と`eslint-config-next`がどのpackageにもなく、`next/*`のimportをtestが拒否する。
- ルート・`functions/`・`cloudflare/`の検査がCIで動き、すべて成功する。
- 本番のWorkerで、ログイン、全画面、MCPの接続、日次の棚卸しが今までどおり動く。
- 文書が変更後の構成と一致する。
