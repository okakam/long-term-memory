# Node版の整理(Cloudflare移行 Phase 6b)Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本番のWorkerが使わないNode版の実装(local storage mode、Node版のMCP配線、Firestore・GCS adapter)と、終わったデータ移行のcodeを消し、testを本番と同じ実装に当てる。

**Architecture:** `src/lib/`は、Worker・SPA・`scripts/`のどれかから使うmoduleだけにする。Node版の`MemoryService`にしか当てていないtestは、消す前に`CloudMemoryService`・`MaintenanceServiceCore`・`handleMcpPost`へ移し、記憶の保存と検索に関わるものはルートとworkerdの両方で実行する。`better-sqlite3`はtest専用にし、そのadapterは`tests/support/`へ移す。

**Tech Stack:** Node.js 24、pnpm 11.1.3、Hono、Durable Objects・D1・R2、Vitest 4、ESLint 9

**Spec:** `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(7章のPhase 6、9章)。ロードマップは`docs/superpowers/plans/2026-11-28-cloudflare-migration.md`、前の計画は`docs/superpowers/plans/2026-12-30-remove-nextjs.md`。

## Global Constraints

- 本番の挙動(画面、URL、APIの応答、認可境界、保存形式)を変えない。変わるのは、すでに閉じている`/api/migration/*`のcodeがなくなることだけである。
- `cloudflare/migrations/`、`src/lib/db/schema.sql`、`src/lib/auth/schema.sql`、`cloudflare/wrangler.jsonc`のDO migrationを変えない。
- **testを移す前に、元の実装を消さない。** 移したtestが失敗したら、期待値を合わせずに、本番の実装との差として報告する。
- developへのmergeの条件は、CIの成功とユーザーの許可だけとする。Cloudflareへのdeployは、その都度ユーザーの許可を得る。Firebase・GCP・GitHubの設定は変えない。
- publicリポジトリなので、Worker URL、project ID、UID、email、token、記憶名、記憶本文を、コード・文書・commit・PRに書かない。`cloudflare/.deploy/`の中身を表示・削除しない。
- 依存は消すだけにする。残すpackageの範囲指定と解決済みの版を変えない。`cloudflare/`のpnpmコマンドに`--ignore-workspace`を付けない。
- 文書は日本語。taskごとに`git diff --check`を通してcommitする。`main`と`develop`へ直接pushしない。

### 対象外

| 残すもの | 理由 |
|---|---|
| `storage/firestore-metadata.ts`、`maintenance/firestore-store.ts`、`curation/firestore-store.ts`、`FakeFirestore` | 名前はFirestoreだが、本番のDO(`DoDocumentGateway`)の上で動いている。改名は差分が大きく、挙動の利益がない |
| `oauth/sqlite-store.ts`、`auth/sql-store.ts` | D1で使っている |
| `maintenance/source-fetcher.ts`、`maintenance/public-address.ts` | `scripts/curator/run-maintenance.ts`が使う |
| `scripts/cloud-run-smoke.ts`と`CLOUD_RUN_URL`の改名 | 名前だけの変更で、多くの文書とtestに波及する |
| `functions/` | Firebase Authを続けて使う。`firebase-admin`は`functions/package.json`に別にある |
| `cloudflare/test/migration-telemetry-id.test.ts` | 移行した利用履歴(負のID)が、最長400日、本番に残る |

### ユーザーに決めてもらうこと

- **検索の評価script(`scripts/eval-recall.ts`、`scripts/eval/clean-reindex.ts`)を消す。** どちらもローカルのMarkdown保存先だけを読み、本番のデータを評価できない。このplanは削除を前提にする。続けるなら、Workerの`search_memories`を呼ぶ評価scriptを別の計画で作る。
- **ルートの`.env.example`を消す。** 残りの読み手はなくなる。設定の見本は`cloudflare/.dev.vars.example`と`scripts/curator/env.example`にある。

## Review Focus

1. **消したtestと一緒に消える検証:** Node版にだけ当てていた検索・棚卸し・共有集約・MCPのtestが、本番の実装に当たる形で残る(Task 2、3)。
2. **workerdだけで起きる差:** 移したtestがDO SQLiteでも通る。ルートのSQLiteだけで成功を判断しない(Task 2)。
3. **閉じた取り込みAPI:** `LTM_MIGRATION_TOKEN`が設定されていても`/api/migration/*`は404を返し、データを読み書きできない(Task 1)。
4. **deploy設定に残った古いsecret:** secrets fileに`LTM_MIGRATION_TOKEN`があれば、deployを止めて知らせる。黙って本番へ送らない(Task 1)。
5. **curatorの起動:** 依存を減らしたあとも、`scripts/curator/`のrunnerが、消したmoduleを読まずに起動する(Task 4、5)。

## 事前調査で確かめたこと(2026-12-30)

- 変更前のtestは、ルート870件、Worker 638件成功・1件skip、SPA 99件、`functions/` 8件である。
- 使い捨てのprobeで、検索・link・supersedes・KG・棚卸し(service 12件、mutations 6件)のtest 28件を`CloudMemoryService` + `FakeFirestore`へ当て、すべて成功した。変えたのは、`await`、`metadata.createProject`の事前実行、hashの取り方だけである。
- `@google-cloud/storage`と`firebase-admin`を外し、`better-sqlite3`をdevDependenciesへ移した再lockは成功した。google・firebase・grpc系のpackageはlockfileからなくなり、新しい版は入らない。`pnpm audit`のmoderateは3件から2件になる。
- **未確認:** 移したtestのworkerdでの結果、proposal・共有集約のupsert・MCPのtestの移植、curator runnerの実起動。Task 2〜5で確かめる。

## File Structure

| 変更後 | 変更前 | 役割 |
|---|---|---|
| `tests/support/local-index.ts` | `src/lib/storage/local-index.ts`、`src/lib/db/{connection,migrate}.ts` | test用のSQLite `IndexStore` |
| `tests/support/auth-db.ts` | `src/lib/auth/migrate.ts` | test用の認証DBのschema適用 |
| `tests/support/mcp.ts` | 各MCP testの準備code | `handleMcpPost`へ渡す依存とrequestの組み立て |
| `tests/contracts/memory-search.contract.ts` | `tests/lib/service.*.test.ts`、`tests/lib/memory/{service.*,kg}.test.ts`、`tests/lib/graph/assoc.test.ts` | 検索・link・KGの契約 |
| `tests/contracts/maintenance-service.contract.ts` | `tests/lib/maintenance/{service,mutations,proposal,archive-list}.test.ts` | 通常棚卸しの契約 |
| `tests/contracts/curation-service.contract.ts`(追記) | `tests/lib/curation/{upsert,restore,checkpoint}.test.ts` | 共有集約の契約 |
| `tests/lib/reachability.test.ts` | なし | 使われない`src/lib`のmoduleを検出する |

---

### Task 1: データ移行のcodeを消す

**Files:**
- Delete: `scripts/cloudflare/migration/`、`scripts/cloudflare/{measure-production-data,data-size}.ts`、`cloudflare/src/routes/migration.ts`、`src/lib/migration/format.ts`、`cloudflare/test/migration-routes.test.ts`、`tests/scripts/cloudflare-migration-*.ts`、`tests/scripts/cloudflare-data-size.test.ts`
- Modify: `cloudflare/src/index.ts`、`cloudflare/src/env.ts`、`cloudflare/src/project-store.ts`、`cloudflare/src/storage/do-document-gateway.ts`、`cloudflare/scripts/deploy-config.mjs`、`src/lib/workers-safe.ts`
- Test: `cloudflare/test/routing.test.ts`、`tests/scripts/cloudflare-deploy-config.test.ts`

**Interfaces:**
- Produces: `assertDeploySecrets(secrets)`は、`LTM_MIGRATION_TOKEN`のkeyがあれば値によらず例外を投げる。`ProjectStore`から`importDocuments`・`exportDocuments`・`rebuildIndex`・`indexCounts`、`DoDocumentGateway`から`page`がなくなる。

- [ ] **Step 1: 失敗するtestを書く**

`cloudflare/test/routing.test.ts`(`createApp`を`../src/index`から、`env`を`cloudflare:workers`からimportする):

```ts
it.each(['GET', 'POST'])('終わったデータ移行のAPIは、tokenが設定されていても%sに404を返す', async (method) => {
  const token = 'x'.repeat(40);
  // same-origin guardを通る形で送り、403ではなく404になることを見る。
  const res = await createApp().request('https://example.com/api/migration/projects/alpha/documents', {
    method, headers: { host: 'example.com', origin: 'https://example.com', authorization: `Bearer ${token}` },
  }, { ...env, LTM_MIGRATION_TOKEN: token });
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: 'not_found' });
});
```

`tests/scripts/cloudflare-deploy-config.test.ts`の移行tokenのtestを、次に置き換える:

```ts
test('終わったデータ移行のtokenがsecrets fileに残っていれば、deployを止める', () => {
  const secrets = { LTM_MAINTENANCE_TOKEN: 'a', LTM_AUTO_MAINTENANCE_TOKEN: 'b' };
  expect(() => assertDeploySecrets(secrets)).not.toThrow();
  expect(() => assertDeploySecrets({ ...secrets, LTM_MIGRATION_TOKEN: 'x'.repeat(40) })).toThrow('LTM_MIGRATION_TOKENは使わなくなったので');
});
```

- [ ] **Step 2: 失敗を確かめる**

Run: `pnpm --dir cloudflare build:web && pnpm --dir cloudflare exec vitest run test/routing.test.ts; pnpm vitest run tests/scripts/cloudflare-deploy-config.test.ts`
Expected: 移行APIが404以外を返す行と、例外が投げられない行がFAIL。ほかはPASS

- [ ] **Step 3: 消す**

上のfileを消し、`migrationRoutes`の登録、`Env.LTM_MIGRATION_TOKEN`、`workers-safe.ts`の`src/lib/migration/format.ts`、4つの`ProjectStore`のmethodと`page`、それらだけが使う型・定数・import・testを消す。`assertDeploySecrets`のmessageは`LTM_MIGRATION_TOKENは使わなくなったので、secrets fileから消してください`とする。

- [ ] **Step 4: 成功を確かめる**

Run: `pnpm --dir cloudflare test && pnpm --dir cloudflare typecheck && pnpm test && pnpm typecheck && pnpm lint; git grep -nE "LTM_MIGRATION_TOKEN|lib/migration|cloudflare/migration" -- src cloudflare/src cloudflare/scripts scripts tests cloudflare/test`
Expected: すべてPASS。grepに残るのは、Step 1のtestと`deploy-config.mjs`だけ

- [ ] **Step 5: Commit**

`git add -A && git commit -m "refactor: 終わったデータ移行のAPIとscriptを削除する"`

### Task 2: 記憶・棚卸し・共有集約のtestを本番の実装へ移す

**Files:**
- Create: `tests/support/local-index.ts`、`tests/support/auth-db.ts`、`tests/contracts/memory-search.contract.ts`、`tests/contracts/maintenance-service.contract.ts`、`tests/lib/memory/search.test.ts`、`tests/lib/maintenance/service-core.test.ts`、`cloudflare/test/memory-search.test.ts`、`cloudflare/test/maintenance-service.test.ts`
- Modify: `tests/contracts/curation-service.contract.ts`、`tests/lib/curation/service.test.ts`、`cloudflare/test/curation-service.test.ts`、`openLocalDb`・`LocalIndexStore`・`migrateAuthLocal`をimportする全test
- Delete: File Structureの表の「変更前」にあるtest、`tests/lib/memory/{service.reconcile,view-reads}.test.ts`

**Interfaces:**
- Consumes: `CloudMemoryServiceDeps`と`CloudMemoryServiceContractEnv`(`tests/contracts/cloud-memory-service.contract.ts`)、`FakeMarkdownStore`・`FailOnceGateway`(`tests/contracts/fakes.ts`)
- Produces:
  - `openLocalDb(path: string): LocalIndexStore`、`class LocalIndexStore implements IndexStore`(`tests/support/local-index.ts`。schemaは`migrate-core`の`migrateIndexStore`で適用する)
  - `migrateAuthLocal`(`tests/support/auth-db.ts`。signatureは今のまま)
  - `defineMemorySearchContract(name: string, env: CloudMemoryServiceContractEnv): void`
  - `defineMaintenanceServiceContract(name: string, env: CloudMemoryServiceContractEnv): void`

- [ ] **Step 1: test supportを作り、importを付け替える**

`src/lib`側の元の実装は、Task 4まで残す。`tests/lib/db/{migrate,schema}.test.ts`は`migrate-core`を直接試す形にする。

Run: `pnpm test && pnpm typecheck`
Expected: PASS(ルートの件数はTask 1の終わりと同じ)

- [ ] **Step 2: 検索・link・KGの契約testを書く**

元のtestのtest名と期待値をそのまま移し、`MemoryService`を`new CloudMemoryService(Promise.resolve(index), new FakeMarkdownStore(), metadata, new KeyedMutex(), 'projects')`に替える。移すtestは次のとおり。

| 元 | 残す検証 |
|---|---|
| `service.{assoc,bm25,decay,fts-special-chars,trigram}` | 全7件 |
| `memory/service.{links,supersedes,kg-graph,save}` | 全7件。`save`のうち、Markdown fileの配置だけを見る検証は外す |
| `memory/kg` | aliasとtripleの出典、未知のentityを含むtripleの拒否、孤立entityの削除 |
| `graph/assoc` | 辺の重み(手動link 2、triple 1、所属 1)による順位、aliasからの起点。`rankMemoriesByRemotePpr(store, projectId, ftsHitMemoryIds, queryEntityNames)`で試す |

`service.reconcile`(外部からのfile編集)は本番に対応する機能がないので移さない。`view-reads`は既存の`CloudMemoryService`契約が同じことを見ているので移さない。消す前に、1件ずつ対応するtest名をcommit messageの本文へ書く。

- [ ] **Step 3: 棚卸しと共有集約の契約testを書く**

`MaintenanceServiceCore`へ`fetchSource`を注入し、棚卸しの22件を移す。Markdown fileから計算していたhashは`(await svc.getMaintenanceMemory(projectId, id))!.content_hash`で取る。共有集約の12件は`FirestoreCurationStore`で`curation-service.contract.ts`へ足し、`MemoryServiceLike`型は`MemoryServicePort`に替える。`tests/lib/curation/service.test.ts`の`LocalCurationStore`も`new FirestoreCurationStore(new FakeFirestore())`に替える。

- [ ] **Step 4: ルートとworkerdの両方で実行する**

workerd側は`cloudflare/test/cloud-memory-service.test.ts`と同じ`env`(DOを毎回作り、`DoSqlIndexStore`と`DoDocumentGateway`を渡す)を使う。

Run: `pnpm vitest run tests/lib/memory tests/lib/maintenance tests/lib/curation; pnpm --dir cloudflare exec vitest run test/memory-search.test.ts test/maintenance-service.test.ts test/curation-service.test.ts`
Expected: 両方PASS。同じ契約の件数が、ルートとworkerdで一致する

- [ ] **Step 5: 移したtestが壊れた実装を検出することを確かめる**

一時的に、`remote-assoc.ts`の`manualLink`を`0`に、`maintenance/service-core.ts`のhash照合を常に一致に変え、それぞれでStep 4がFAILすることを見てから戻す。

Run: `git diff --stat -- src`
Expected: 出力なし

- [ ] **Step 6: 元のtestを消してcommitする**

Run: `pnpm test && pnpm typecheck && pnpm lint && pnpm --dir cloudflare test`
Expected: PASS

`git add -A && git commit -m "test: 記憶・棚卸し・共有集約のtestを本番の実装とworkerdで実行する"`

### Task 3: MCP・認証・利用履歴のtestを本番の配線へ移す

**Files:**
- Create: `tests/support/mcp.ts`
- Modify: `tests/lib/mcp/{tools,stateless,connection-tracking,auth-required,oauth-auth-required,curation,maintenance,tools.setup,tools.read.shared,tools.write.shared,descriptions}.test.ts`、`tests/lib/telemetry/instrument.test.ts`、`tests/lib/auth/{access-core,csrf,pat}.test.ts`、`tests/lib/oauth/{http,service}.test.ts`、`tests/storage/firestore-metadata.test.ts`
- Delete: `tests/lib/auth/access.test.ts`(`access-core.test.ts`が同じ権限表を見ている)

**Interfaces:**
- Consumes: `openLocalDb`、`migrateAuthLocal`(Task 2)、`handleMcpPost(req, deps: McpDeps, options?)`(`src/lib/mcp/session-core.ts`)
- Produces(`tests/support/mcp.ts`):
  - `createMcpTestDeps(overrides?: Partial<McpDeps>): Promise<{ deps: McpDeps; metadata: FirestoreMetadataStore; authStore: AuthStore; telemetry: TelemetryStore; close(): void }>`。`svc`は実物の`CloudMemoryService`、`oauth`の既定は`null`
  - `mcpRequest(message: object, headers?: Record<string, string>): Request`
  - `callTool(deps: McpDeps, name: string, args: object, headers?: Record<string, string>): Promise<{ status: number; body: any }>`

- [ ] **Step 1: helperを作り、`tools.test.ts`の13件を先に移す**

test名と期待値は変えず、Node版の`handleMcpRequest`の呼び出しを`callTool`へ替える。

Run: `pnpm vitest run tests/lib/mcp/tools.test.ts`
Expected: PASS 13件

- [ ] **Step 2: 残りのtestを移す**

なくすのは、local-session modeだけの検証(principalごとのsessionの再利用、通常registryの使い回し、既定sessionの利用者間の分離)に限る。401・JSON-RPCの権限エラー・`__shared__`の書き込み拒否・curator PATとmaintenance tokenの組み合わせの検証は、すべて残す。認証のtestは`access-core`・`pat-core`・OAuthの`service-core`を直接importする。`firestore-metadata.test.ts`は`AdminFirestoreGateway`の場合だけを外す。

Run: `pnpm vitest run tests/lib/mcp tests/lib/telemetry tests/lib/auth tests/lib/oauth tests/storage`
Expected: PASS

- [ ] **Step 3: 認可の検証が働くことを確かめる**

一時的に`src/lib/auth/access-core.ts`のmembership拒否を許可に変え、`tests/lib/mcp/auth-required.test.ts`がFAILすることを見て戻す。

Run: `git diff --stat -- src`
Expected: 出力なし

- [ ] **Step 4: Commit**

`git add -A && git commit -m "test: MCPと認証のtestをWorkerと同じ配線で実行する"`

### Task 4: 使わない実装を消し、戻らないようにする

**Files:**
- Create: `tests/lib/reachability.test.ts`
- Delete(`src/lib/`): `auth/{access,connection,firebase,firestore-store,migrate,pat,store}.ts`、`curation/local-store.ts`、`db/{connection,migrate}.ts`、`eval/metrics.ts`、`graph/assoc.ts`、`lock/project-lock.ts`、`maintenance/{local-store,service}.ts`、`markdown/file-io.ts`、`mcp/{principal,session,transport}.ts`、`memory/{cloud-service-default,kg,reconcile,service,singleton}.ts`、`oauth/{firestore-store,service,store}.ts`、`paths.ts`、`storage/{factory,firestore-admin,fs-markdown,gcs-markdown,local-index,reconcile-objects,sqlite-index}.ts`、`telemetry/{firestore-store,recorder,store}.ts`
- Delete(`scripts/`): `eval-recall.ts`、`eval/clean-reindex.ts`、`preflight-migration.ts`
- Delete(`tests/`): `smoke.test.ts`、`scripts/clean-reindex.test.ts`、`lib/{paths,eval/metrics,db/connection,auth/firebase,auth/firestore-store,auth/migrate,oauth/firestore-store,telemetry/firestore-store,telemetry/recorder}.test.ts`、`storage/{atomic-failure,fs-markdown,gcs-markdown,local-index}.test.ts`
- Modify: `src/lib/storage/{contracts,firestore-metadata,object-key}.ts`、`src/lib/telemetry/query.ts`、`src/lib/memory/cloud-service.ts`、`src/lib/mcp/session-core.ts`、`cloudflare/vitest.config.ts`、`.github/workflows/test.yml`

**Interfaces:**
- Consumes: Task 2と3の移し終えたtest
- Produces: `McpPostOptions`は`{ timeoutMs?: number }`だけになる。`CloudMemoryService`のconstructorの`gcsPrefix: string`は必須になり、`gcsStoragePrefix()`と`LTM_GCS_PREFIX`、`StorageMode`・`resolveStorageMode`はなくなる。

- [ ] **Step 1: 失敗するtestを書く**

`tests/lib/reachability.test.ts`。importの解決は`tests/lib/workers-safe.test.ts`と同じ方法で、型だけのimportもたどる。

```ts
test('src/libのmoduleは、Worker・SPA・scriptsのどれかから使われている', () => {
  // workers-safe.tsは、testが読む一覧である。
  const entries = trackedFiles(['cloudflare/src', 'cloudflare/web/src', 'scripts']);
  expect(entries.length).toBeGreaterThan(50);
  const unused = trackedFiles(['src/lib']).filter((file) => !reachableFrom(entries).has(file));
  expect(unused).toEqual(['src/lib/workers-safe.ts']);
});

test('src/libとscriptsは、消したNode版の依存をimportしない', () => {
  const sources = trackedFiles(['src/lib', 'scripts']).map((file) => [file, read(file)] as const);
  const pattern = /['"](?:better-sqlite3|firebase-admin|@google-cloud\/)[^'"]*['"]/;
  expect(sources.filter(([, source]) => pattern.test(source)).map(([file]) => file)).toEqual([]);
});
```

`trackedFiles(dirs: string[]): string[]`は`git ls-files`の`.ts`・`.tsx`のうち実在するfile、`reachableFrom(entries: string[]): Set<string>`はリポジトリ相対pathの集合を返す。

Run: `pnpm vitest run tests/lib/reachability.test.ts`
Expected: 両方FAIL。1つ目の一覧は、上の`src/lib/`のDelete一覧に含まれる(scriptsからだけ届くmoduleは、まだ出ない)

- [ ] **Step 2: 型のimportを付け替え、消す**

`firestore-metadata.ts`は`@/lib/auth/sql-store`、`telemetry/query.ts`は`./store-core`から型を取る。`session-core.ts`からは`acquireSession`とlocal-sessionの分岐を消す。`cloud-service.ts`の`gcsPrefix`を必須にし、省略していたtestには`'projects'`を渡す。`test.yml`のpreflightのstepと、`sharedRootTests`の`tests/lib/eval/metrics.test.ts`を消す。Step 1の一覧とDelete一覧が違うときは、一覧のほうを疑い、使っている場所を確かめてから決める。

- [ ] **Step 3: object keyの検証が残っていることを確かめる**

`gcs-markdown.test.ts`にあった、絶対path・`..`・backslash・別projectのkeyの拒否が、`cloudflare/test/`のR2のtestか`object-key`のtestにあるかを確かめる。ないものは、消す前に`tests/storage/object-key.test.ts`へ移す。

- [ ] **Step 4: 成功を確かめる**

Run: `pnpm test && pnpm typecheck && pnpm lint && pnpm --dir cloudflare build && pnpm --dir cloudflare test && pnpm --dir cloudflare typecheck`
Expected: PASS

Run: `for f in run-maintenance run-dated-curation report-run; do env -i PATH="$PATH" HOME="$HOME" MCP_PUBLIC_URL=http://127.0.0.1:9 pnpm exec tsx scripts/curator/$f.ts 2>&1 | grep -E "ERR_MODULE_NOT_FOUND|Cannot find"; done`
Expected: 出力なし(設定不足や接続失敗で終わるのは正しい)

- [ ] **Step 5: Commit**

`git add -A && git commit -m "refactor: Workerが使わないNode版の実装を削除する"`

### Task 5: 依存と設定を消す

**Files:**
- Delete: `firestore.rules`、`firestore.indexes.json`、`.env.example`
- Modify: `package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`firebase.json`、`.gitignore`、`.devcontainer/{compose.yaml,Dockerfile,README.md}`
- Test: `tests/deps.test.ts`、`tests/deploy/task8.test.ts`

**Interfaces:**
- Consumes: Task 4(`src/lib`と`scripts`が3つのpackageをimportしない)
- Produces: ルートのdependenciesは`@modelcontextprotocol/sdk`・`gray-matter`・`ulid`・`zod`だけ、`better-sqlite3`はdevDependenciesになる。

- [ ] **Step 1: 失敗するtestを書く**

`tests/deps.test.ts`の`toMatchObject`を次に替える:

```ts
expect(Object.keys(packageJson.dependencies ?? {}).sort()).toEqual(['@modelcontextprotocol/sdk', 'gray-matter', 'ulid', 'zod']);
expect(packageJson.devDependencies?.['better-sqlite3']).toEqual(expect.any(String));
expect(readFileSync(resolve(import.meta.dirname, '../pnpm-lock.yaml'), 'utf8')).not.toMatch(/firebase-admin|@google-cloud\/|@grpc\//);
```

同じfileのNext.jsの検査は、`require(`と`doMock(`、`.js`・`.cjs`、`@next/`で始まるpackage、`functions/package.json`も見るようにする。`task8.test.ts`からは`.env.example`のtestを消し、Firebaseのtestを次に替える:

```ts
test('firebase.jsonはBlocking Functionsだけをdeployする', () => {
  expect(Object.keys(JSON.parse(read('firebase.json')) as object)).toEqual(['functions']);
  expect(existsSync(resolve(root, 'firestore.rules'))).toBe(false);
  expect(existsSync(resolve(root, '.env.example'))).toBe(false);
});
```

Run: `pnpm vitest run tests/deps.test.ts tests/deploy/task8.test.ts`
Expected: 新しい検査だけがFAIL

- [ ] **Step 2: 消して再lockする**

`pnpm-workspace.yaml`から、overridesの`@grpc/grpc-js`・`fast-xml-parser`・`re2js`・`websocket-driver`・`semver@>=6.0.0 <6.3.2`と、allowBuildsの`@firebase/util`・`protobufjs`を消し、`@grpc/grpc-js`だけに触れたcommentを直す。Dev Containerからは`LTM_HOME`とFirestoreの手順を消す。

Run: `pnpm install && git diff pnpm-lock.yaml | grep -E "^\+  '?[@a-z].*@[0-9]"; pnpm install --frozen-lockfile && pnpm audit; docker compose -f .devcontainer/compose.yaml config --quiet`
Expected: 新しい版の行が出ない。frozen installは成功。auditはmoderate 2件以下で、high・criticalは0件。composeは出力なし

- [ ] **Step 3: 消えた設定名が残っていないことを確かめる**

Run: `git grep -nE "LTM_STORAGE_DRIVER|LTM_HOME|LTM_GCS_|firestore\.(rules|indexes)" -- ':!docs' ':!tests/deploy/task8.test.ts'; pnpm test && pnpm typecheck && pnpm lint`
Expected: grepの出力なし。ほかはPASS

- [ ] **Step 4: Commit**

`git add -A && git commit -m "build: Node版だけが使っていた依存と設定を削除する"`

### Task 6: 文書とcommentを今の構成に合わせる

**Files:**
- Modify: `AGENTS.md`、`README.md`、`cloudflare/README.md`、`docs/{reproduction-spec,memory-automation,post-mcp-setup,google-cloud-cli-setup}.md`、`scripts/curator/env.example`、`src/lib/`のうち「Cloud Runの既定」などの古いcommentがあるfile、`docs/superpowers/plans/2026-11-28-cloudflare-migration.md`
- Modify(生成): `src/lib/mcp/setup-manifest.generated.ts`

- [ ] **Step 1: 文書を直す**

- `AGENTS.md`: Node版を残しているという記述、`.env.example`、データ移行のscriptとsecret、`*-admin.ts`・`*-default.ts`の説明を直し、`tests/support/`と到達性のtestを足す。
- `cloudflare/README.md`: 「本番データの移行」を、2026-12-30に終わったこと、結果は`docs/cloudflare-poc-results.md` 11章、scriptは削除直前のcommitにあることの3点へ縮める。
- `docs/memory-automation.md`と`docs/post-mcp-setup.md`: tokenの保管場所をSecret Managerから、curatorの設定fileとWorkerのsecretへ、cursorの保存先をFirestoreからDOへ直す。`scripts/curator/env.example`には、local modeでも`.dev.vars`と同じtokenとPATが要ることを書く。
- `docs/google-cloud-cli-setup.md`: Firestoreの節は記録として残し、設定fileを消したことを1行足す。
- `src/lib/`のcommentは文だけを直し、codeを変えない。

- [ ] **Step 2: 生成物と文書のtestを確かめる**

Run: `node scripts/sync-embedded-docs.mjs && node scripts/sync-embedded-docs.mjs --check && pnpm vitest run tests/docs tests/deploy tests/lib/mcp && git grep -nE "Cloud Runの既定|local-session|Secret Manager" -- src docs/memory-automation.md docs/post-mcp-setup.md AGENTS.md`
Expected: test PASS。grepに残るのは、過去の記録だと分かる行だけ

- [ ] **Step 3: Commit**

`git add -A && git commit -m "docs: Node版の削除に合わせて文書を更新する"`

### Task 7: 全体を確かめ、本番へ反映する

**Files:**
- Modify: `docs/cloudflare-poc-results.md`(13章を足す)、このplan、ロードマップの6bの行

- [ ] **Step 1: すべての検査を実行する**

Run: `pnpm test && pnpm typecheck && pnpm lint && pnpm --dir cloudflare build && pnpm --dir cloudflare test && pnpm --dir cloudflare typecheck && pnpm --dir functions install --frozen-lockfile --ignore-scripts && pnpm --dir functions test && pnpm --dir functions build && git diff --check origin/develop`
Expected: すべてPASS。変更前との件数の差を、消したtest・移したtestで説明できる

- [ ] **Step 2: ローカルのsmokeを実行する**

`cloudflare/README.md`の手順で`wrangler dev`と`dev-bootstrap.mjs`を動かし、`scripts/cloud-run-smoke.ts`を実行する。
Expected: smokeがPASS。`curl -s -o /dev/null -w '%{http_code}' http://localhost:8787/api/migration/projects/alpha/documents`は404

- [ ] **Step 3: PRを作り、ユーザーの許可を得てdevelopへmergeする**

PRには、消した行数、testの対応、評価scriptと`.env.example`の削除を書く。

- [ ] **Step 4: ユーザーの許可を得て、mainへのmergeと本番deployを行う**

戻し先のversion IDを控えてから、`origin/main`で`node cloudflare/scripts/deploy.mjs production`を実行する。D1とDOのschemaは変わらないので、問題があれば`wrangler rollback`で戻せる。

Expected: 本番のsmokeがPASSし、`/api/migration/*`が404。記憶の検索と画面の表示をユーザーが確かめる

- [ ] **Step 5: curatorを更新し、結果を記録する**

curator用のcheckoutの更新と`scripts/curator/install.sh`の再実行は、ユーザーの許可を得て行う。`scripts/curator/install.sh --check`の終了codeが0になり、次の日次実行が成功したことを13章へ記録する。確かめていないことは、未確認と書く。
