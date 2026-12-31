# プロジェクトの削除 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ownerがプロジェクト管理画面から、プロジェクトと中身を完全に削除できるようにする。

**Architecture:** `DELETE /api/projects/:id`のhandlerが、`ProjectStore` DOの`destroy`(DOの保存内容とR2の本文)、D1の順に消す。DOに削除の印を残し、認可済みの遅れた書き込みがプロジェクトを作り直すのを防ぐ。

**Tech Stack:** TypeScript、Hono、Durable Objects(SQLite)、R2、D1、React、Vitest(workerd / happy-dom)

**Spec:** `docs/superpowers/specs/2026-12-31-delete-project-design.md`

## Global Constraints

- `cloudflare/migrations/`、`src/lib/auth/schema.sql`、`CURRENT_VERSION`、依存、MCPのtoolを変えない。
- `src/lib/http/*`はWorkers-safeに保つ。Honoのrouteは配線だけにする。
- logにproject ID・記憶名・エラー文を出さない(エラー名だけ)。
- D1の原子性は`batch`で保証する。
- 画面の文言は日本語。commitの末尾に`Co-Authored-By`の行を付ける。
- Workerのtestを個別に動かす前に`pnpm --dir cloudflare build:web`を実行する。

## Review Focus

1. 名前が前方一致する別プロジェクト(`foo`と`foo-bar`): `foo`を消しても`foo-bar`の本文は残る(Task 2)。
2. 削除と同時に実行中の保存: 保存が成功しても失敗しても、本文も記憶も残らない(Task 2)。
3. 削除前に読んだD1の行を持つrouterからの書き込み: 拒否し、DOとR2に何も作らない(Task 2)。
4. 途中で失敗したプロジェクトがある一覧と全体検索: 動き続け、再削除できる(Task 3)。
5. 最後の1つを削除した画面: 消したプロジェクトのメンバーや設定が残らない(Task 4)。

---

### Task 1: D1から消す

**Files:**
- Modify: `src/lib/auth/sql-store.ts`、`cloudflare/src/storage/d1-auth-store.ts`
- Test: `tests/contracts/auth-store.contract.ts`、`cloudflare/test/d1-auth-store.test.ts`

**Interfaces:**
- Produces: `AuthStoreLike.deleteProject(projectId: string, createdAt: string): Promise<void>`。`created_at`が一致するときだけ`projects`と`project_members`を消す。`D1AuthStore`は同じ`batch`で`telemetry_events`も消す(ルートのSQLiteのschemaにはこの表がないため、D1だけ)。

- [ ] **Step 1:** 契約testに追加する。「deleteProjectは対象のprojectとmemberだけを消し、同じ名前で作り直せる」: `alpha`(member 1人を追加)と`beta`を作り、`alpha`を消す。`getProject('alpha')`は`null`、`listMembers('alpha')`は`[]`、`beta`のprojectとmemberは残る。`alpha`を別のownerで作り直すと、memberは新しいownerだけになる。「created_atが違えば何も消さない」も加える。
- [ ] **Step 2:** `d1-auth-store.test.ts`に追加する。「利用履歴も対象のprojectの分だけ消す」: `alpha`と`beta`の`telemetry_events`を1行ずつ入れ、`alpha`を消すと`beta`の1行だけが残る。`created_at`が違うときは2行とも残る。
- [ ] **Step 3:** `pnpm vitest run tests/lib/auth`と`pnpm --dir cloudflare exec vitest run test/d1-auth-store.test.ts`を実行する。Expected: `deleteProject is not a function`でFAIL。
- [ ] **Step 4:** 実装する。D1の`batch`は、`telemetry_events`、`project_members`、`projects`の順に消す。前の2文にも`EXISTS (SELECT 1 FROM projects WHERE project_id = ? AND created_at = ?)`の条件を付ける。
- [ ] **Step 5:** 同じtestを実行する。Expected: PASS。
- [ ] **Step 6:** `git commit -m "feat: D1からプロジェクトと利用履歴を消す"`

### Task 2: DOとR2から消す

**Files:**
- Modify: `cloudflare/src/project-store.ts`、`cloudflare/src/memory/router.ts`
- Test: `cloudflare/test/project-store.test.ts`、`cloudflare/test/memory-router.test.ts`、`cloudflare/test/project-store-alarm.test.ts`

**Interfaces:**
- Produces:
  - `ProjectStore.destroy(projectId: string, createdAt: string): Promise<void>`
  - `ProjectStore.ensureProject(projectId: string, ownerUserId: string, createdAt?: string): Promise<void>`。印と同じ`createdAt`、又は印があって`createdAt`がないときは`AuthorizationError`。
- storageのkey: `deleted_project`(値は`createdAt`)

- [ ] **Step 1:** 失敗するtestを書く。
  - 「destroyは記憶・本文・棚卸し設定を消し、名前が前方一致する別projectを残す」: `<id>`と`<id>-bar`に保存し、`<id>`を消す。`<id>/`のR2のobjectは0件、`stats`は`{ count: 0, updated_at: null }`、検索は`[]`。`<id>-bar`のobjectは1件。
  - 「destroyのあとの書き込みを拒否し、R2に何も残さない」: `saveAsync`は`project not found: <id>`、`ensureProject(id, owner)`と`ensureProject(id, owner, 同じcreatedAt)`は`AuthorizationError`、R2は0件。
  - 「違うcreatedAtのensureProjectで、空のprojectとして作り直せる」: 作り直して保存でき、前の記憶は`get`で見つからない。
  - 「実行中の保存と重なっても何も残さない」: `Promise.allSettled([saveAsync × 5, destroy])`のあと、R2は0件、`stats.count`は0。
  - 「destroyは2回呼んでも成功する」「`__shared__`のdestroyを拒否する」
  - alarm: 「destroyは予約済みのalarmを消す」(`getAlarm()`が`null`)
  - router: 「削除前のD1の行を持つrouterの書き込みを拒否する」: 同じrouterで1回読んでから、D1とDOを消し、`saveAsync`が`AuthorizationError`、R2は0件。「作り直したprojectは、provisionに失敗していても最初の書き込みで直る」
- [ ] **Step 2:** `pnpm --dir cloudflare exec vitest run test/project-store.test.ts test/memory-router.test.ts test/project-store-alarm.test.ts`を実行する。Expected: 新しいtestだけがFAIL。
- [ ] **Step 3:** `project-store.ts`を実装する。
  - `private readonly active = new Set<Promise<unknown>>()`と`private track<T>(run: () => Promise<T>): Promise<T>`を足す。`ensureProject`・`invoke`・`maintenance`・`alarm`の全体を、最初の`await`より前に登録する。
  - 印があるときは、`invoke`と`maintenance`のうち`write`のmethodを`project not found: <id>`で拒否する。
  - `destroy`の順序:
    1. `__shared__`を拒否し、`bind`でIDの取り違えを拒否する。
    2. 印をputする。
    3. `Promise.allSettled([...this.active])`を待つ。
    4. `ctx.blockConcurrencyWhile`の中で、`deleteAlarm()`、`deleteAll()`、`project_id`と印のput、gateway・metadataの作り直し、`service = null`、`migrateIndexStore`を行う。
    5. R2の`<project_id>/`を1,000件ずつ、なくなるまで消す(keyを消しながらcursorで進めず、毎回先頭から一覧する)。
- [ ] **Step 4:** `router.ts`の`withProject`の`ensureProject`に`record.created_at`を渡す。
- [ ] **Step 5:** 同じtestを実行する。Expected: PASS。
- [ ] **Step 6:** `git commit -m "feat: プロジェクトの記憶と本文を消し、遅れた書き込みを拒否する"`

### Task 3: 削除のAPI

**Files:**
- Modify: `src/lib/http/deps.ts`、`src/lib/http/project-handlers.ts`、`cloudflare/src/deps.ts`、`cloudflare/src/routes/projects.ts`
- Test: `cloudflare/test/project-routes.test.ts`、`cloudflare/test/view-routes.test.ts`

**Interfaces:**
- Consumes: Task 1の`deleteProject`、Task 2の`destroy`と`ensureProject`
- Produces:
  - `HttpDeps.destroyProject(projectId: string, createdAt: string): Promise<void>`(必須)
  - `HttpDeps.provisionProject?(projectId: string, ownerUserId: string, createdAt: string): Promise<void>`
  - `deleteProject(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response>`

- [ ] **Step 1:** 失敗するtestを書く。
  - ownerの削除は204。そのあと`GET /api/projects`に出ず、membersは403、R2は0件、同じ名前の作成は201で、記憶は0件。
  - `{"confirm":"別の名前"}`と本文なしは400。member、部外者、存在しないproject、`__shared__`、別originは403。どの場合も記憶が残る。
  - `destroyProject`が失敗すると503。応答とlogにproject IDとエラー文を含まない。projectは一覧に残り、次の削除は204。
  - DOの`destroy`だけが済んだ状態で、`/api/views/projects`と`/api/views/search`が200を返す。
- [ ] **Step 2:** `pnpm --dir cloudflare exec vitest run test/project-routes.test.ts test/view-routes.test.ts`を実行する。Expected: 新しいtestがFAIL。
- [ ] **Step 3:** 実装する。順序は、same-origin、`requireOwner`、`confirm`の確認、`getProject`、`destroyProject`、`authStore.deleteProject`。最後の2つの失敗だけを503にする。`createProject`は`deps.now()`をD1と`provisionProject`の両方へ渡す。
- [ ] **Step 4:** 同じtestを実行する。Expected: PASS。
- [ ] **Step 5:** `git commit -m "feat: プロジェクトを削除するAPI"`

### Task 4: 画面

**Files:**
- Create: `cloudflare/web/src/components/project-management/DeleteProjectSection.tsx`
- Modify: `cloudflare/web/src/components/project-management/ProjectManagementPanel.tsx`、`cloudflare/web/src/globals.css`
- Test: `cloudflare/web/test/project-management.test.ts`、`cloudflare/web/test/manage-pages.test.tsx`

**Interfaces:**
- Consumes: `DELETE /api/projects/:id`、`GET /api/views/projects/:id`の`counts`
- Produces: `DeleteProjectSection({ projectId, memberCount, onDeleted }: { projectId: string; memberCount: number; onDeleted: () => void })`。`key={projectId}`で置く。

- [ ] **Step 1:** 失敗するtestを書く。
  - ownerには「プロジェクトを削除」を表示し、memberには表示しない。
  - 開くと「有効な記憶 3件」「メンバー 2人」「元に戻せません」を表示する。件数の取得に失敗したら「記憶の件数を取得できませんでした」と表示し、削除はできる。
  - 名前が一致するまで「完全に削除」は`disabled`。一致すると`DELETE`と`{"confirm":"alpha"}`を送る。
  - 成功すると、残りの先頭のプロジェクトへ移る。最後の1つなら、選択欄・メンバー・棚卸し設定が消える。
  - 503なら`role="alert"`で「削除に失敗しました。もう一度試してください。」と表示し、プロジェクトは残る。
- [ ] **Step 2:** `pnpm --dir cloudflare exec vitest run -c web/vite.config.ts`を実行する。Expected: 新しいtestがFAIL。
- [ ] **Step 3:** 実装する。入力欄には`label`を付け、「やめる」で閉じる。削除中はボタンを`disabled`にする。色は既存の`button.danger`を使う。
- [ ] **Step 4:** 同じtestを実行する。Expected: PASS。
- [ ] **Step 5:** ローカルで`pnpm --dir cloudflare dev`を起動し、1280pxと390pxで、作成・保存・削除・同じ名前での作り直しを確かめる。
- [ ] **Step 6:** `git commit -m "feat: プロジェクト管理画面から削除できるようにする"`

### Task 5: 文書と全体の確認

**Files:**
- Modify: `AGENTS.md`、`README.md`、`docs/post-mcp-setup.md`、`docs/memory-automation.md`、設計書の状態

- [ ] **Step 1:** ownerが`/projects`で削除できること、元に戻せないこと、共有領域の記憶は残ることを書く。`AGENTS.md`には、削除の順序(DO → R2 → D1)と、`ensureProject`へD1の`created_at`を渡す規則を書く。
- [ ] **Step 2:** `pnpm test`、`pnpm lint`、`pnpm typecheck`、`pnpm --dir cloudflare test`、`pnpm --dir cloudflare typecheck`、`pnpm --dir cloudflare build`、`git diff --check`を実行する。Expected: すべて成功。
- [ ] **Step 3:** `git commit -m "docs: プロジェクトの削除の手順を記録"`
