# Cloudflare移行 Phase 1(コア移植) 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `src/lib`のドメインロジック(memory service、rerank、graph、maintenance、curation、OAuth service)を、Node API(`node:fs`、`better-sqlite3`、`firebase-admin`)に依存せずWorkersで動かす。store interfaceにDO・D1・R2の実装を追加し、既存の単体テストをWorkers実装に対しても通す。

**Architecture:** コードは複製しない。`cloudflare/`から`src/lib`を`@/`で直接importする。Cloud Run用の既定配線(Firestore admin、GCS、better-sqlite3、`next/headers`)は別moduleへ分離し、Workersから読むmoduleの依存グラフにNode専用moduleが入らないことをテストで固定する。projectごとのデータはDurable Object `ProjectStore`のSQLiteに置く。記憶metadataは、既存の`FirestoreMetadataStore`、`FirestoreMaintenanceStore`、`FirestoreCurationStore`を、DO SQLite上の文書gateway(`FirestoreGateway`の実装)で動かす。検索indexは、既存の`IndexStore`をDO SQLiteで実装する。本文はR2、共通データ(membership、PAT、OAuth)はD1に置く。

**Tech Stack:** TypeScript、wrangler ~4.168、`@cloudflare/vitest-plugin` ~1.9(Vitest 4.1)、Durable Objects SQLite backend、D1、R2、`nodejs_compat`。

**Spec:** `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(ロードマップ: `docs/superpowers/plans/2026-11-28-cloudflare-migration.md`、PoC結果: `docs/cloudflare-poc-results.md`)

## 全体制約

- Phase 5まではCloud Runが本番である。Next.jsアプリの挙動、ルートの全テスト、lint、型検査、`NODE_ENV=production pnpm build`を壊さない。
- `cloudflare/`は`pnpm --dir cloudflare <cmd>`で操作し、`--ignore-workspace`は付けない(設計書8章)。
- Workersで読むmodule(以下「Workers-safe module」)は、`better-sqlite3`、`firebase-admin`、`@google-cloud/*`、`next/*`、`node:fs`、`node:os`、`node:path`、`node:dns`、`node:http`、`node:https`、`node:stream`、`node:url`、`node:zlib`を値としてimportしない(型だけのimportは可)。`node:crypto`(`createHash`、`randomBytes`、`randomUUID`、`timingSafeEqual`)と`node:net`の`isIP`は`nodejs_compat`で使ってよい。
- `wrangler.jsonc`に`compatibility_flags: ["nodejs_compat"]`を追加する。PoC結果文書の「`nodejs_compat`なしで動く」はMCP SDK単体の記録であり、Phase 1で有効にした理由(`node:crypto`を使う既存ロジックの共有)を結果文書に追記する。
- 本文の正本はMarkdown(R2)である。DO SQLiteの検索indexは`content=''`のcontentless FTS5のままとし、本文全文を永続保存しない(設計書3章)。
- DOのSQLiteでは`BEGIN`/`SAVEPOINT`が使えない。2026-12-20に確認した挙動: `ctx.storage.transaction(async () => …)`はSQL文にも効き、例外で全体がrollbackされる。transactionの中で外部I/O(R2、fetch)をawaitしない。
- D1にはinteractive transactionがない。D1の書き込みは、1文の条件付き`UPDATE … RETURNING`、`INSERT … ON CONFLICT`、又は`batch()`(全体がatomic)で原子性を保つ。D1用の`IndexStore.transaction`は呼ばれたら例外にする(誤って使う箇所をテストで検出するため)。
- R2 key: `<project_id>/memories/<name>/<sha256>.md`(設計書5.5)。既存`memoryObjectKey(prefix, …)`をprefix空文字で使う。
- publicリポジトリのため、Worker URL、Cloudflare account ID、D1 database ID、本番のproject ID・UID・emailを書かない。テストのD1 IDはローカル用のダミー値とする。
- 文書は日本語。ブランチは`feature/cloudflare-core-port`(`develop`から作成)。各Taskの完了前に`git diff --check`を実行する。

## Review Focus

1. **Workers-safe moduleへのNode専用importの再混入**: 将来の変更で`firebase-admin`等がWorkersの依存グラフへ戻ると、bundleが壊れるか巨大になる。ルート側に依存グラフ検査テストを置く(Task 2)。
2. **D1での同時consume**: 同じauthorization code・refresh tokenを2本同時に交換したとき、成功は1本だけである(Task 6)。
3. **DO transaction中の例外**: index更新の途中で例外が出たら、metadataとindexの両方が更新前に戻る(Task 3の契約テストと、Task 5のcloud-service契約テストの失敗注入)。
4. **R2の条件付き書き込み**: `overwrite: false`で既存keyへ書くと失敗し、`ifMatch`のetag不一致でも失敗する。`contentHash`が本文のsha256と違えば失敗する(Task 4)。
5. **DOとproject IDの取り違え**: `ProjectStore`は最初に受け取ったproject IDを保存し、別のproject IDでの呼び出しを拒否する(Task 5)。

---

### Task 1: `cloudflare/`から`src/lib`を共有する土台

**Files:**
- Modify: `cloudflare/tsconfig.json`、`cloudflare/vitest.config.ts`、`cloudflare/wrangler.jsonc`、`.github/workflows/test.yml`
- Test: ルートの既存テストのうちNode専用依存のないもの(下記)を、`cloudflare/vitest.config.ts`の`include`に加える

**Interfaces:**
- Produces: `cloudflare/`のコードとテストは`import … from '@/lib/…'`でルートの`src/lib`を読める。bare importはルートの`node_modules`から解決する(CIの`cloudflare` jobでルートの依存もinstallする)。

- [ ] **Step 1:** `cloudflare/tsconfig.json`に`baseUrl: "."`と`paths: { "@/*": ["../src/*"] }`を加え、`include`に`../src/lib`を加えない(型検査は`cloudflare/`から到達するfileだけ)。`cloudflare/vitest.config.ts`に`resolve.alias: { '@': <root>/src }`を加える。wranglerのbundle(esbuild)はルートの`tsconfig.json`の`paths`で`@/`を解決する。
- [ ] **Step 2:** `wrangler.jsonc`に`compatibility_flags: ["nodejs_compat"]`を加える。
- [ ] **Step 3:** 次のルートテストを`include`に加え、`pnpm --dir cloudflare test`で失敗することを確認せずに通す(既に実装済みのロジックをworkerdで実行する検証であり、新しい振る舞いはない): `tests/lib/{rerank,slug,datetime}.test.ts`、`tests/lib/graph/{ppr,build-kg-graph,kg-view}.test.ts`、`tests/lib/markdown/frontmatter*.test.ts`、`tests/lib/memory/{mutex,rrf}.test.ts`、`tests/lib/maintenance/policy.test.ts`、`tests/lib/curation/window.test.ts`、`tests/lib/oauth/{crypto,redirect,authorization-csp}.test.ts`、`tests/lib/mcp/{auth,compose,schemas}.test.ts`、`tests/lib/telemetry/{query,window}.test.ts`、`tests/lib/auth/{auth-error,email-domain}.test.ts`、`tests/lib/eval/metrics.test.ts`。workerdで落ちるものは原因を調べ、Node専用APIへの依存ならTask 2で直す。
- [ ] **Step 4:** `.github/workflows/test.yml`の`cloudflare` jobで、`pnpm --dir cloudflare install`の前にルートの`pnpm install --frozen-lockfile`を実行する(cacheのdependency pathに両方のlockfileを指定)。
- [ ] **Step 5:** `pnpm --dir cloudflare test`、`pnpm --dir cloudflare typecheck`、`pnpm --dir cloudflare build`が通ることを確認してcommitする。

### Task 2: Node依存の既定配線を分離する(Cloud Runの挙動は変えない)

**Files:**
- Create: `src/lib/storage/firestore-admin.ts`(`AdminFirestoreGateway`、`createFirestoreMetadataStore`、`createFirestoreGateway`を`firestore-metadata.ts`から移す)
- Create: `src/lib/markdown/hash.ts`(`computeHash`を移し、`file-io.ts`は再export)
- Create: `src/lib/storage/object-key.ts`(`memoryObjectKey`、`memoryPrefix`、`validateRelativePath`を`gcs-markdown.ts`から移し、`gcs-markdown.ts`は再export)
- Create: `src/lib/memory/cloud-service-default.ts`(`openDefaultCloudMemoryService()`。`CloudMemoryService.openDefault`の中身を移す)
- Create: `src/lib/auth/sql-store.ts`(`AuthStore`と`ProjectRecord`、`MemberRecord`、`TokenRecord`、`AuthStoreLike`を`store.ts`から移し、`store.ts`は再exportとfactoryだけを持つ)
- Create: `src/lib/oauth/store-contract.ts`(`OAuthStoreLike`を移し、`store.ts`は再export)
- Create: `src/lib/oauth/service-core.ts`(`OAuthServiceCore`。identity providerとstoreを必須の引数で受ける。`service.ts`の`OAuthService`はこれを継承して既定値を補う)
- Create: `src/lib/maintenance/service-core.ts`(`MaintenanceServiceCore`。`fetchSource`を必須で受ける。`service.ts`の`MaintenanceService`は既定値`fetchPublicSource`を補う)
- Create: `src/lib/db/migrate-core.ts`(`splitStatements`、`migrateIndexStore(store: IndexStore, schemaSql: string): Promise<void>`、`CURRENT_VERSION`、`REBUILDABLE_TABLES`。`migrate.ts`はschema.sqlをfsで読んでこれを呼ぶ)
- Modify: `src/lib/memory/cloud-service.ts`、`src/lib/storage/firestore-metadata.ts`、`src/lib/memory/singleton.ts`、`src/lib/auth/store.ts`、`src/lib/auth/firestore-store.ts`、`src/lib/oauth/store.ts`、`src/lib/oauth/sqlite-store.ts`、`src/lib/oauth/service.ts`、`src/lib/maintenance/service.ts`、`src/lib/db/migrate.ts`と、移したsymbolのimport元
- Create: `src/lib/workers-safe.ts`(Workers-safe moduleの一覧`WORKERS_SAFE_MODULES: readonly string[]`)
- Test: `tests/lib/workers-safe.test.ts`

**Interfaces:**
- Produces:
  - `new CloudMemoryService(indexPromise, markdown, metadata, mutex, objectPrefix, autoReindex, curationStore?: CurationStore)`。`curationStore`省略時は`new FirestoreCurationStore(metadata.gateway)`を使う(`FirestoreMetadataStore`に`readonly gateway: FirestoreGateway`を公開する)。
  - `openDefaultCloudMemoryService(): CloudMemoryService`(`src/lib/memory/cloud-service-default.ts`)
  - `class OAuthServiceCore { constructor(options: { identityProvider: OAuthIdentityProvider; store: () => Promise<OAuthStoreLike>; now?: () => Date }) }`。既存`OAuthService`のpublic methodはすべて`OAuthServiceCore`に置く。
  - `class MaintenanceServiceCore { constructor(source: MaintenanceMemorySource, options: MaintenanceServiceOptions & { fetchSource: FetchSource }) }`
  - `migrateIndexStore(store, schemaSql)`は既存`migrateRemote`と同じ結果になる。
  - `WORKERS_SAFE_MODULES`: `src/lib/memory/cloud-service.ts`、`src/lib/storage/firestore-metadata.ts`、`src/lib/maintenance/firestore-store.ts`、`src/lib/maintenance/service-core.ts`、`src/lib/curation/firestore-store.ts`、`src/lib/curation/service.ts`、`src/lib/oauth/service-core.ts`、`src/lib/oauth/sqlite-store.ts`、`src/lib/auth/sql-store.ts`、`src/lib/db/migrate-core.ts`、`src/lib/storage/object-key.ts`、`src/lib/memory/rerank.ts`、`src/lib/graph/*.ts`のうちNode専用依存のないもの。

- [ ] **Step 1: 依存グラフ検査の失敗するテストを書く**

```ts
test.each(WORKERS_SAFE_MODULES)('%s はNode専用moduleを値としてimportしない', (entry) => {
  expect(nodeOnlyImports(entry)).toEqual([]);
});
```

`nodeOnlyImports(entry): string[]`はテストfile内のhelperで、`@/`と相対importを再帰的にたどり、`import type`/`export type`を除いて、全体制約で禁止したspecifierへのimportを`"<spec> (<経路>)"`の形で返す。

- [ ] **Step 2:** `pnpm vitest run tests/lib/workers-safe.test.ts`で、cloud-service、oauth/service-core等が失敗することを確認する。
- [ ] **Step 3:** 上記Filesの分離を行う。移したsymbolは元のmoduleから再exportし、既存のimport元(Next.jsのroute・page・テスト)はできるだけ変えない。ただし元moduleがNode専用moduleをimportしている場合(`firestore-metadata.ts`から`createFirestore*`を外すなど)は、import元を新moduleへ書き換える。
- [ ] **Step 4:** `pnpm vitest run tests/lib/workers-safe.test.ts`と、ルートの全テスト、`pnpm lint`、`pnpm typecheck`、`NODE_ENV=production pnpm build`が通ることを確認してcommitする。

### Task 3: DO SQLiteの`IndexStore`と文書gateway

**Files:**
- Create: `cloudflare/src/storage/do-sql-index.ts`
- Create: `cloudflare/src/storage/do-document-gateway.ts`
- Create: `tests/contracts/index-store.contract.ts`、`tests/contracts/document-gateway.contract.ts`
- Test: `tests/storage/index-store.contract.test.ts`(`LocalIndexStore`で実行)、`cloudflare/test/do-sql-index.test.ts`、`cloudflare/test/do-document-gateway.test.ts`、`tests/storage/document-gateway.contract.test.ts`(ルートでは既存`FakeFirestore`と同じ振る舞いのin-memory gatewayで実行)
- Modify: `cloudflare/wrangler.jsonc`(`rules: [{ "type": "Text", "globs": ["**/*.sql"] }]`)

**Interfaces:**
- Produces:
  - `class DoSqlIndexStore implements IndexStore { constructor(storage: DurableObjectStorage) }`。`exec`/`query`は`storage.sql.exec(sql, ...args)`。`bigint`は安全な整数範囲なら`number`へ、`Uint8Array`は`ArrayBuffer`へ変換する。`transaction(fn)`は`storage.transaction(() => fn(this))`。transaction中の入れ子呼び出しは、新しいtransactionを開かず`fn(this)`をそのまま実行する。
  - `class DoDocumentGateway implements FirestoreGateway { constructor(storage: DurableObjectStorage) }`。table `documents(path TEXT PRIMARY KEY, parent TEXT NOT NULL, data TEXT NOT NULL)`と`parent`のindexを持つ。`list(collection)`は`parent = ?`を`path`順で返す。`set(path, data, merge)`の`merge`は既存`FakeFirestore`と同じ最上位fieldの浅いmergeとする。`update`は対象がなければ`FirestoreDataError`を投げる。`runTransaction(fn)`は`storage.transaction`で実行する。pathは本番と同じ規則(collectionは奇数・documentは偶数segment、`__.*__`のIDを拒否)で検証する。`listMemoryPage`は実装しない(`FirestoreMetadataStore`の既存fallbackを使う)。
  - 契約: `defineIndexStoreContract(name: string, open: () => Promise<{ store: IndexStore; close(): Promise<void> }>)`、`defineDocumentGatewayContract(name, open: () => Promise<{ gateway: FirestoreGateway; close(): Promise<void> }>)`。workerd側では`runInDurableObject`の中でstorageを渡す。

- [ ] **Step 1: 契約テストを書く**(IndexStore: exec/query、パラメータ型、`transaction`が戻り値を返す、例外でrollbackする、入れ子のtransactionが外側と一緒にrollbackする。Gateway: get(存在しない文書は`exists: false`)、set/merge、update(存在しなければ失敗)、delete、listは直下の文書だけ、runTransactionの例外で全書き込みが戻る、予約IDとsegment数の検証)
- [ ] **Step 2:** ルートとworkerdで実行し、workerd側が実装なしで失敗することを確認する。
- [ ] **Step 3:** 2つのclassを実装する。
- [ ] **Step 4:** 両環境で契約テストが通ることを確認してcommitする。

### Task 4: R2の`MarkdownStore`

**Files:**
- Create: `cloudflare/src/storage/r2-markdown.ts`
- Create: `tests/contracts/markdown-store.contract.ts`
- Test: `cloudflare/test/r2-markdown.test.ts`、`tests/storage/fs-markdown.test.ts`(既存の検証に契約を追加)
- Modify: `cloudflare/wrangler.jsonc`(`r2_buckets: [{ binding: "MARKDOWN", bucket_name: "ltm-markdown" }]`)、`cloudflare/src/env.ts`

**Interfaces:**
- Produces: `class R2MarkdownStore implements MarkdownStore { constructor(bucket: R2Bucket, scopePrefix = '') }`
  - `read(key)`: 存在しなければ`Error('r2 object not found: <key>')`。
  - `write(key, text, { overwrite = false, ifMatch, contentHash })`: `overwrite`がfalseで`ifMatch`もなければ`onlyIf: { etagDoesNotMatch: '*' }`相当(既存なら失敗)。`ifMatch`があれば`onlyIf: { etagMatches: ifMatch }`。`contentHash`があれば`sha256`に渡してR2に検証させ、`customMetadata['content-sha256']`にも残す。条件不成立(`put`が`null`)は`Error('r2 precondition failed: <key>')`。戻り値の`StoredObject`は`etag`と`sha256`を含む。
  - `list(prefix)`: `cursor`で全ページを読む。`remove(key)`: 存在しなくても成功。`head(key)`: 存在しなければ`read`と同じエラー。
  - keyは`validateRelativePath`(Task 2の`object-key.ts`)で検証し、`scopePrefix`外のkeyを拒否する。
- 契約: `defineMarkdownStoreContract(name, open: () => Promise<MarkdownStore>)`。read/writeの往復、上書き禁止、`ifMatch`の一致・不一致、`contentHash`の不一致、list(prefixの境界)、remove、head。fs実装が`ifMatch`・`contentHash`を扱わない場合、その項目は契約のoptionで除外する。

- [ ] **Step 1:** 契約テストを書き、workerdで失敗することを確認する。
- [ ] **Step 2:** `R2MarkdownStore`を実装し、workerdで通ることを確認する。`overwrite: false`の既存key判定を`etagDoesNotMatch: '*'`で表せない場合は、`head`→`put(onlyIf: { uploadedBefore: … })`等の代替ではなく、実測した挙動を計画とコードのコメントに残す。
- [ ] **Step 3:** commitする。

### Task 5: `ProjectStore` DOでCloudMemoryServiceを動かす

**Files:**
- Modify: `cloudflare/src/project-store.ts`(PoCのFTS試験用methodを置き換える)、`cloudflare/src/index.ts`、`cloudflare/src/env.ts`
- Delete: `cloudflare/test/project-store.test.ts`のPoC専用ケース(FTS5 trigramの検証は契約テストへ移る)、`POST /api/poc/seed`と`cloudflare/test/poc-seed.test.ts`、`cloudflare/scripts/load-poc.mjs`(PoC計測は完了済み。結果文書に削除を記録する)
- Create: `tests/contracts/cloud-memory-service.contract.ts`(既存`tests/lib/memory/cloud-service.test.ts`の18 testを移す)、`tests/contracts/firestore-metadata.contract.ts`(既存`tests/storage/firestore-metadata.test.ts`を移す)、`tests/contracts/curation-service.contract.ts`(既存`tests/lib/curation/service.test.ts`を移す)、`tests/contracts/fakes.ts`(`FakeFirestore`、`FakeMarkdownStore`、失敗注入wrapper)
- Modify: `tests/lib/memory/cloud-service.test.ts`、`tests/storage/firestore-metadata.test.ts`、`tests/lib/curation/service.test.ts`(契約をローカル実装で呼ぶだけにする)
- Test: `cloudflare/test/cloud-memory-service.test.ts`、`cloudflare/test/firestore-metadata.test.ts`、`cloudflare/test/curation-service.test.ts`、`cloudflare/test/project-store.test.ts`(RPC経由のe2e)

**Interfaces:**
- Consumes: Task 2の`CloudMemoryService`コンストラクタ、Task 3の`DoSqlIndexStore`/`DoDocumentGateway`、Task 4の`R2MarkdownStore`。
- Produces:
  - 契約: `defineCloudMemoryServiceContract(env: { withDeps<T>(fn: (deps: { index: IndexStore; gateway: FirestoreGateway }) => Promise<T>): Promise<T>; ephemeralIndex: boolean })`。workerdでは`withDeps`が新しいDOの`runInDurableObject`内で`DoSqlIndexStore`と`DoDocumentGateway`を渡す。「新しいCloud Run instanceは最初のread前にGCSからSQLite cacheを再構築する」はindexが揮発する環境だけの性質なので、`ephemeralIndex: false`では実行しない。`firestore.documents`を直接見ていた箇所は`gateway.get(path)`に置き換え、`failNextTransaction`はgatewayを包むwrapperで注入する。
  - `defineFirestoreMetadataContract(env: { withGateway<T>(fn: (gateway: FirestoreGateway) => Promise<T>): Promise<T> })`、`defineCurationServiceContract(env: { withCurationStore<T>(fn: (store: CurationStore) => Promise<T>): Promise<T> })`(ローカルは`LocalCurationStore(':memory:')`、workerdは`FirestoreCurationStore(new DoDocumentGateway(storage))`)。
  - `class ProjectStore extends DurableObject<Env>`: 起動時に`blockConcurrencyWhile`でindex schema(`src/lib/db/schema.sql`をText moduleとしてimportし`migrateIndexStore`)を適用する。RPC: `ensureProject(projectId: string, ownerUserId: string): Promise<void>`、`save(projectId: string, input: SaveInput): Promise<Memory>`、`get(projectId: string, idOrName: string): Promise<Memory | null>`、`search(projectId: string, query: string, limit?: number): Promise<SearchHit[]>`、`reindex(projectId: string): Promise<ReindexResult>`。最初に受け取ったproject IDを`ctx.storage.kv`(なければ`storage.put`)に保存し、以後違うIDなら`Error('project store id mismatch')`。memory serviceは`CloudMemoryService(DoSqlIndexStore, R2MarkdownStore(env.MARKDOWN), FirestoreMetadataStore(DoDocumentGateway), new KeyedMutex(), '', false)`で構築する。Phase 2のMCP toolが必要とする残りのRPCはPhase 2で追加する。
  - 型(`SaveInput`、`Memory`、`SearchHit`、`ReindexResult`)は`CloudMemoryService`の既存の型をそのまま使う(名前が違う場合は実際の型名に合わせる)。

- [ ] **Step 1:** 既存3 test fileを契約へ移し、ルートで`pnpm vitest run tests/lib/memory/cloud-service.test.ts tests/storage/firestore-metadata.test.ts tests/lib/curation/service.test.ts`が移す前と同じ件数で通ることを確認する。
- [ ] **Step 2:** workerd側のtest fileを書き、失敗することを確認する。
- [ ] **Step 3:** `ProjectStore`を実装し、PoC専用コードを削除する。
- [ ] **Step 4:** RPC e2eテスト(`ensureProject`→`save`→`search`(日本語3文字以上)→`get`、R2に`<project_id>/memories/<name>/<sha256>.md`が作られる、`reindex`後も同じ結果、別project IDでの呼び出しは拒否)を書いて通す。
- [ ] **Step 5:** `pnpm --dir cloudflare test`とルートの全テストが通ることを確認してcommitする。

### Task 6: D1のAuthStoreとOAuthStore

**Files:**
- Create: `cloudflare/migrations/0001_auth.sql`(`src/lib/auth/schema.sql`と同じDDL)
- Create: `cloudflare/src/storage/d1-sql.ts`、`cloudflare/src/storage/d1-auth-store.ts`、`cloudflare/src/storage/d1-oauth-store.ts`
- Create: `tests/contracts/oauth-store.contract.ts`(既存`tests/lib/oauth/sqlite-store.test.ts`を移す)、`tests/contracts/auth-store.contract.ts`、`tests/contracts/oauth-service.contract.ts`(既存`tests/lib/oauth/service.test.ts`のうちstoreとidentity providerを差し替えられるケース)
- Modify: `tests/lib/oauth/sqlite-store.test.ts`、`tests/lib/oauth/service.test.ts`、`src/lib/oauth/sqlite-store.ts`(token set挿入文を`tokenSetStatements(value): Array<{ sql: string; args: SqlValue[] }>`としてexportし、SQLite実装もそれを使う)
- Modify: `cloudflare/wrangler.jsonc`(`d1_databases: [{ binding: "DB", database_name: "ltm-core", database_id: "00000000-0000-0000-0000-000000000000", migrations_dir: "migrations" }]`)、`cloudflare/vitest.config.ts`(`readD1Migrations`で読み、`applyD1Migrations`をsetup fileで適用)
- Test: `cloudflare/test/d1-auth-store.test.ts`、`cloudflare/test/d1-oauth-store.test.ts`、`cloudflare/test/oauth-service.test.ts`

**Interfaces:**
- Produces:
  - `class D1Sql implements IndexStore { constructor(db: D1Database); batch(statements: Array<{ sql: string; args?: readonly SqlValue[] }>): Promise<void> }`。`transaction`は`Error('D1 does not support interactive transactions')`を投げる。
  - `class D1AuthStore extends AuthStore`: `createProject`をbatchに、`revokeToken`を`UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? RETURNING id`にする。
  - `class D1OAuthStore extends SqliteOAuthStore`: transactionを使う全methodを上書きする。`consumeAuthorizationTransaction`・`consumeAuthorizationCode`は条件付き`UPDATE … RETURNING`の1文。`createTokenSet`は`tokenSetStatements`のbatch。`rotateRefreshToken`は、旧refresh tokenの条件付き`UPDATE … SET replaced_at, revoked_at … WHERE token_hash = ? AND client_id = ? AND revoked_at IS NULL AND replaced_at IS NULL AND expires_at > ? [AND resource = ?] RETURNING grant_id`で先に確保し、確保できたときだけgrant更新と新token挿入をbatchで行う。`revokeRefreshTokenFamilyByHash`は対象を読んでから4つのUPDATEをbatch。`revokeByGrantId`はbatch。`revokeAccessTokenByHash`は`UPDATE … WHERE token_hash = ? AND revoked_at IS NULL RETURNING id`。`takeRateLimit`は`INSERT … ON CONFLICT(bucket, key_hash, window_start) DO UPDATE SET count = count + 1 RETURNING count`で、`count <= limit`なら許可する(期限切れ行はCronで消すため、同じwindow_startでの期限切れは考えない)。
  - 契約: `defineOAuthStoreContract(name, open: () => Promise<OAuthStoreLike>)`、`defineAuthStoreContract(name, open: () => Promise<AuthStoreLike>)`、`defineOAuthServiceContract(name, open: () => Promise<OAuthStoreLike>)`。

- [ ] **Step 1:** 既存テストを契約へ移し、ルートのSQLite実装で同じ件数が通ることを確認する。
- [ ] **Step 2:** workerd側のテストを書き、失敗することを確認する。同時実行テストを追加する: 同じcodeに対する`consumeAuthorizationCode`を`Promise.all`で2本、同じrefresh tokenに対する`rotateRefreshToken`を2本実行し、成功はそれぞれ1本だけ。
- [ ] **Step 3:** D1実装を書いて通す。
- [ ] **Step 4:** `pnpm --dir cloudflare test`とルートの全テストが通ることを確認してcommitする。

### Task 7: 文書の更新と最終確認

**Files:**
- Modify: `docs/superpowers/plans/2026-11-28-cloudflare-migration.md`(Phase 1を完了にし、分割計画のpathを記入)、`docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(9章「設計者の判断」にPhase 1の決定を追記: metadataは文書gatewayで既存storeを再利用、D1の原子性は1文/batchで保証、`nodejs_compat`を有効化、PoCのseed route削除)、`docs/cloudflare-poc-results.md`(`nodejs_compat`の追記)、`AGENTS.md`(Cloudflare移行の項に、`src/lib`の共有方針とWorkers-safe module検査を追記)

- [ ] **Step 1:** 文書を更新する。
- [ ] **Step 2:** ルート: `pnpm test`、`pnpm lint`、`pnpm typecheck`、`NODE_ENV=production pnpm build`。Cloudflare: `pnpm --dir cloudflare test`、`pnpm --dir cloudflare typecheck`、`pnpm --dir cloudflare build`(bundle sizeを記録)。`git diff --check`。
- [ ] **Step 3:** commitし、`develop`向けのPRを作る。
