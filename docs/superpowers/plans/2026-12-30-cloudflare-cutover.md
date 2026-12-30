# Cloudflare移行 Phase 5(本番移行)Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本番の記憶・権限・PAT・利用履歴をCloud Run(Firestore/GCS)からCloudflareへ欠けなく移し、全クライアントとcuratorを新しいWorkerへ切り替える。

**Architecture:** ローカルのscriptがFirestore/GCSを読み取り専用で書き出し、keyの形式を変換する。本文とproject別の文書は、移行の間だけ開くWorkerのAPIからR2とDurable Objectへ入れ、共通データはwranglerでD1へ入れる。D1を最後に入れることで、取り込みの途中では誰もデータに触れず、取り込みAPIも自動的に閉じる。

**Tech Stack:** Node.js 24、tsx、firebase-admin、`@google-cloud/storage`、wrangler 4.168、Hono、Durable Objects、D1、R2、Vitest 4

**Spec:** `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(6章、7章、9章の持ち越しCF-12)。ロードマップは`docs/superpowers/plans/2026-11-28-cloudflare-migration.md`。

## Global Constraints

- Workers Free planだけで動かす。有料planが必須になったら作業を止め、設計書を改訂する。
- Cloudflareへのdeploy、FirebaseのAuthorized domainsの変更、Cloud Runの停止と再開、Cloudflare・GCP上のリソースの削除は、その都度ユーザーの許可を得てから行う。
- Worker URL、account ID、D1の`database_id`、Firebaseの設定値、project ID、UID、email、token、token hash、記憶名、記憶本文を、コード・文書・commit・PR・画面出力に書かない。scriptは件数と、決まった理由codeだけを出す。
- 移行元のFirestoreとGCSには書き込まない。認証はユーザーの`gcloud`のapplication-default credentialを使い、サービスアカウント鍵を作らない。
- 書き出したデータは`cloudflare/.deploy/migration/`(gitignore済み)だけに置き、directoryは`0700`、fileは`0600`にする。
- stagingに本番の記憶・PAT・maintenance tokenを入れない。本番データのリハーサルは、手元の`wrangler dev`だけで行う。
- 現行の認可境界を緩めない。取り込みAPIは専用の`LTM_MIGRATION_TOKEN`だけを受け付け、既存のtokenでは開かない。
- OAuthのclient・grant・code・tokenは移行しない(設計書6.1)。Cloud RunとGCPのデータは、切替後2週間は削除しない。
- 既存の別アプリのWorker・D1には触れない。`cloudflare/`のpnpmコマンドに`--ignore-workspace`を付けない。Node.jsは24を使う。
- 文書は日本語。コードを変えるtaskは失敗するtestを先に書き、`git diff --check`を通してcommitする。
- 対象外(Phase 6): GCPリソースとNext.jsアプリの削除、GitHub ActionsからのWorkerのdeploy、`docs/`全体のCloud Run手順の整理。

## 事前調査で確かめた事実(2026-12-30、本番を読み取り専用で集計)

| 対象 | 件数 |
|---|---|
| project文書 | 6。ほかに、文書はなく下位のcollectionだけがあるものが1 |
| memories / names | 126 / 126(project別の最大は58) |
| tombstones | 83 |
| revisions / maintenanceEvents / maintenanceOperations | 各15 |
| maintenance(設定) / members | 5 / 6 |
| curationRuns / pages / sharedCurationCursors | 2 / 2 / 1 |
| PAT(`mcpTokens`) | 8 |
| 利用履歴(`telemetryEvents`) | 1,245 |
| GCS object | 156(274,283 bytes、1件の最大4,866 bytes)。参照されているのは141、残り15はどの文書も参照しない |

- 記憶・name・revisionの参照先が欠けている文書は0件だった。tombstone 83件が指す本文は、記憶の削除時に消えていて存在しない(正常。移行では本文を探さない)。文書1件の最大は約1,600文字である。
- JSONにできない値は`telemetryEvents.expires_at`(Timestamp)だけである。
- GCSのkeyを持つfieldは、memories・names・revisions・tombstonesの`content_key`だけである。GCSのkeyは`<prefix>/<project>/…`、R2のkeyは`<project>/…`なので、書き換えが要る。
- tombstoneの文書IDは`sha256(content_key)`である(83件すべて一致)。keyを書き換えると、IDも計算し直す必要がある。
- `reindex`は、keyやhashが合わない記憶を黙って飛ばす。そのため、取り込み後にindexの件数を必ず照合する。
- Cronが本文を消すのは、D1に登録済みのprojectと`__shared__`で、作成から24時間以上経ったobjectだけである。未初期化のDOは飛ばす。
- SQLiteでは、負のIDの行だけがある表へ次に追加すると、IDは0から始まる。移行した利用履歴に負のIDを振れば、切替後の行と衝突せず、時刻順も保てる。
- `wrangler deploy --secrets-file`は、fileから消したsecretをWorkerからは消さない。取り込みAPIを閉じるには`wrangler secret delete`が要る。

## 設計書から変える点

1. 取り込みAPIの認証は、`LTM_MAINTENANCE_TOKEN`ではなく専用の`LTM_MIGRATION_TOKEN`にする。secretを消すだけで、curatorに影響せずにAPIを無効にできる。
2. 順序は「R2 → DO → 照合 → D1 → 照合」とする。D1にprojectが1件でもあれば、取り込みAPIは409を返す。これで、切替後に古いデータで上書きする事故を防ぎ、CF-12の条件も満たす。
3. Cloud Runは、アプリにmaintenanceモードを作らず、ingressを`internal`にして外部から止める。読み取りも止まる代わりに本番コードを変えずに済み、切替後に古いURLへ書き込んで記憶を失う事故も防げる。
4. 参照されていないGCS object 15件は移行せず、件数だけを記録する。GCSの原本はPhase 6まで残る。

## Review Focus

1. **切替後に取り込みscriptをもう一度実行したとき**: 新しい記憶を上書きせず、409で止まる(Task 2)。
2. **取り込みの途中で通信が切れたとき**: 同じ書き出しからそのままやり直せて、重複も欠けもない(Task 2、4)。
3. **本文が壊れている、又は途中で変わったとき**: hashの不一致を書き出しと取り込みの両方で検出し、先へ進まない(Task 1、2)。
4. **想定していないcollectionや、`content_key`以外の場所にGCSのkeyが増えていたとき**: 黙って落とさず、書き出しを失敗させる(Task 1)。
5. **日本語・引用符・改行を含むPATのlabelなど**: D1へそのまま入り、SQLとして解釈されない(Task 3)。

## File Structure

| ファイル | 責務 |
|---|---|
| `scripts/cloudflare/migration/transform.ts` | Firestore文書とGCS keyを新形式へ変換し、検査する(純粋関数) |
| `scripts/cloudflare/migration/export.ts` | Firestore/GCSの読み取りと、fileへの書き出し(CLI) |
| `scripts/cloudflare/migration/d1-sql.ts` | 共通データのINSERT文の生成(純粋関数) |
| `scripts/cloudflare/migration/import.ts` | 取り込みAPIの呼び出し(CLI) |
| `scripts/cloudflare/migration/verify.ts` | 書き出しと新環境の全件照合(CLI) |
| `src/lib/migration/format.ts` | scriptとWorkerが共有する型と上限値。Workers-safe |
| `cloudflare/src/routes/migration.ts` | 移行の間だけ開くAPI |
| `cloudflare/src/project-store.ts` | 文書の取り込み・読み出し・索引作成のRPC |
| `cloudflare/scripts/deploy.mjs`、`deploy-config.mjs` | `production`のdeploy |
| `.github/workflows/cloud-run.yml` | Cloud Runへの自動deployの停止スイッチ |

---

### Task 1: 書き出しとkeyの変換

**Files:**
- Create: `src/lib/migration/format.ts`、`scripts/cloudflare/migration/transform.ts`、`scripts/cloudflare/migration/export.ts`
- Modify: `src/lib/workers-safe.ts`
- Test: `tests/scripts/cloudflare-migration-transform.test.ts`、`tests/scripts/cloudflare-migration-export.test.ts`

**Interfaces:**

```ts
// src/lib/migration/format.ts
export interface MigrationDocument { path: string; data: Record<string, unknown> }
export interface MigrationObject { key: string; sha256: string; text: string }
export const MAX_DOCUMENTS_PER_PAGE = 50;
export const MAX_OBJECTS_PER_PAGE = 10;

// scripts/cloudflare/migration/transform.ts
export interface SourceDocument { path: string; data: Record<string, unknown> }
export interface MigrationBundle {
  projects: Record<string, MigrationDocument[]>; // keyはproject ID(共有領域は`__shared__`)。path順
  objects: MigrationObject[];                     // key順。参照されている本文だけ
  auth: { projects: ProjectRecord[]; members: MemberRecord[]; tokens: TokenRecord[] };
  telemetry: Array<TelemetryFields & { id: number; expires_at: string }>;
  unreferencedObjects: number;
}
export class MigrationError extends Error { constructor(readonly code: string) }
export function rewriteContentKey(key: string, prefix: string, projectId: string): string;
export function buildBundle(input: { documents: SourceDocument[]; objects: Map<string, string>; prefix: string }): MigrationBundle;
export function canonicalJson(value: unknown): string; // objectのkeyを並べ替えたJSON

// scripts/cloudflare/migration/export.ts
export async function readFirestore(root: FirestoreRoot): Promise<SourceDocument[]>;
export async function writeBundle(directory: string, bundle: MigrationBundle): Promise<void>;
export async function readBundle(directory: string): Promise<MigrationBundle>;
```

`FirestoreRoot`は`listCollections`・`listDocuments`・`getAll`だけを持つ最小のinterfaceとし、testではfakeを渡す。`MigrationError`のmessageはcodeだけにする。

- [x] **Step 1: 変換の失敗するtestを書く**

`buildBundle`を、prefix `projects`、通常project `alpha`、共有領域`_shared`を持つ小さな入力で確かめる。

| test名 | 確かめること |
|---|---|
| `content_keyからprefixを外す` | `projects/alpha/memories/a/<hash>.md`が`alpha/memories/a/<hash>.md`になる。memories・names・revisions・tombstonesの4種類で確かめる |
| `tombstoneの文書IDを新しいkeyから計算し直す` | path末尾が`sha256(新しいcontent_key)`になる |
| `共有領域は文書pathが_shared、projectのkeyが__shared__になる` | `projects/_shared/curationRuns/r1`が`bundle.projects['__shared__']`に入り、pathは変わらない |
| `project文書がなくても、共有領域は受け付ける` | `_shared`の文書なしで成功する |
| `通常projectの文書がなければ失敗する` | `project_document_missing` |
| `知らないcollectionがあれば失敗する` | `projects/alpha/newThing/x`で`unknown_collection` |
| `OAuthのcollectionは移行しない` | 最上位の`oauth*` 8つは、bundleのどこにも現れない |
| `content_key以外にGCSのkeyがあれば失敗する` | `data.extra = 'projects/alpha/…'`で`unexpected_object_key` |
| `別projectのkeyを指す文書は失敗する` | `foreign_object_key` |
| `参照先の本文がない、又はhashが違えば失敗する` | `object_missing`、`object_hash_mismatch`。tombstoneは対象外 |
| `参照されない本文は移さず、数だけ残す` | `unreferencedObjects === 1` |
| `利用履歴はts順に-N〜-1のidを持つ` | 3件で`-3, -2, -1`。同じtsは文書ID順 |
| `expires_atのTimestampをISO文字列にする` | `toDate()`を持つ値が`toISOString()`の値になる。ほかの場所にJSONにできない値があれば`unsupported_value` |

知っているcollectionは、`projects`直下の`members`・`memories`・`names`・`tombstones`・`maintenance`・`maintenanceEvents`・`maintenanceOperations`・`maintenanceLinkObservations`・`curationRuns`・`sharedCurationCursors`・`deferredCandidates`・`sharedRestoreRequests`、入れ子の`memories/*/revisions`・`curationRuns/*/pages`、最上位の`mcpTokens`・`telemetryEvents`・`oauthClients`・`oauthAuthorizationTransactions`・`oauthAuthorizationCodes`・`oauthAccessTokens`・`oauthRefreshTokens`・`oauthGrants`・`oauthGrantCredentials`・`oauthRateLimits`とする。

- [x] **Step 2: 失敗を確かめる**

Run: `pnpm exec vitest run tests/scripts/cloudflare-migration-transform.test.ts`
Expected: FAIL(moduleがない)

- [x] **Step 3: `format.ts`と`transform.ts`を実装する**

本文のhashは`src/lib/markdown/hash.ts`の`computeHash`を使う。`format.ts`は`src/lib/workers-safe.ts`の一覧へ足す。

- [x] **Step 4: 書き出しの失敗するtestを書き、実装する**

`tests/scripts/cloudflare-migration-export.test.ts`で次を確かめる。

- 親の文書が存在せず、下位のcollectionだけがある場合も読む(`listDocuments`が返すが`exists`はfalse)。
- 書き出したdirectoryのmodeが`0700`、fileが`0600`になる。
- `readBundle(writeBundle(bundle))`が元と一致する(日本語・改行・引用符を含む本文で確かめる)。
- 書き出し先に既にfileがあれば、上書きせずに`directory_not_empty`で失敗する。

CLIは`pnpm exec tsx scripts/cloudflare/migration/export.ts <directory>`とし、環境変数は`measure-production-data.ts`と同じ(`GOOGLE_CLOUD_PROJECT`、`FIREBASE_PROJECT_ID`、`LTM_GCS_BUCKET`、`LTM_GCS_PREFIX`)。標準出力は種類別の件数だけにする。GCSは同時に8件まで読む。

- [x] **Step 5: testを通してcommitする**

Run: `pnpm exec vitest run tests/scripts/cloudflare-migration-transform.test.ts tests/scripts/cloudflare-migration-export.test.ts tests/lib/workers-safe.test.ts`
Expected: PASS

```bash
git add src/lib/migration src/lib/workers-safe.ts scripts/cloudflare/migration tests/scripts
git commit -m "feat(cloudflare): 本番データの書き出しと新形式への変換を追加"
```

---

### Task 2: Workerの取り込みAPI

**Files:**
- Create: `cloudflare/src/routes/migration.ts`
- Modify: `cloudflare/src/index.ts`、`cloudflare/src/env.ts`、`cloudflare/src/project-store.ts`、`cloudflare/src/storage/do-document-gateway.ts`
- Test: `cloudflare/test/migration-routes.test.ts`

**Interfaces:**
- Consumes: Task 1の`MigrationDocument`、`MigrationObject`、上限値。
- Produces: `Env.LTM_MIGRATION_TOKEN?: string`と、次のAPI。認証は`Authorization: Bearer <LTM_MIGRATION_TOKEN>`。POSTは既存のsame-origin guardも通るので、呼び出し側は`Origin`を付ける。

| API | 応答 |
|---|---|
| `POST /api/migration/objects` `{ objects: MigrationObject[] }` | `{ written: number }` |
| `GET /api/migration/objects?cursor=` | `{ objects: { key, size, sha256 }[], cursor: string \| null }`。`sha256`はR2が保存したchecksum |
| `POST /api/migration/projects/:id/documents` `{ documents: MigrationDocument[] }` | `{ written: number }` |
| `GET /api/migration/projects/:id/documents?after=` | `{ documents: MigrationDocument[], next: string \| null }`。path順 |
| `POST /api/migration/projects/:id/reindex` | `{ documents: number, indexed: number }`。記憶の文書数と索引の件数 |
| `GET /api/migration/projects/:id/index` | 同上(索引を作り直さない。D1へ入れたあとの照合用) |

```ts
// ProjectStore
importDocuments(projectId: string, documents: MigrationDocument[]): Promise<number>;
exportDocuments(projectId: string, after: string | null): Promise<{ documents: MigrationDocument[]; next: string | null }>;
rebuildIndex(projectId: string): Promise<{ documents: number; indexed: number }>;
```

- [x] **Step 1: 失敗するtestを書く**

| test名 | 期待値 |
|---|---|
| `LTM_MIGRATION_TOKENがない、又は32文字未満なら、全routeが404` | 未定義のAPIと同じ`{ error: 'not_found' }` |
| `tokenが違えば401。LTM_MAINTENANCE_TOKEN、LTM_AUTO_MAINTENANCE_TOKEN、curatorのPATでも401` | 401 |
| `D1にprojectが1件でもあれば、書き込みは409` | 3つのPOSTすべてが`{ error: 'migration_closed' }`になり、R2とDOは変わらない。GETは200のまま |
| `本文をR2へ入れ、checksumを返す` | GETの`sha256`が送った値と一致する |
| `hashが本文と違えば400で、1件も書かない` | 同じpageの正しい本文も書かれない |
| `文書を取り込み、path順に読み出せる` | 51件を2回で送り、GETを2回呼んで全件が一致する |
| `別projectのpathを含むpageは400で、1件も書かない` | `projects/beta/…`を`alpha`へ送る |
| `__shared__はprojects/_shared/…だけを受け付ける` | 200と400 |
| `上限を超えるpageは400` | 文書51件、本文11件 |
| `reindexのあと、get・検索・countByTypeで読める` | D1へprojectとmemberを入れてから、`DoMemoryRouter`経由で確かめる |
| `本文が欠けた記憶があると、indexedがdocumentsより小さい` | `documents: 2, indexed: 1` |
| `同じpageを2回送っても結果が同じ` | 文書数と索引の件数が変わらない |

- [x] **Step 2: 失敗を確かめる**

Run: `pnpm --dir cloudflare build:web && pnpm --dir cloudflare exec vitest run test/migration-routes.test.ts`
Expected: FAIL(404)

- [x] **Step 3: 実装する**

- tokenの比較は、`src/lib/maintenance/auth.ts`と同じく長さを見てから`timingSafeEqual`で行う。
- R2へは`put`の`sha256`を指定して入れる。page内の全件のhashを先に検査してから書く。
- DOの取り込みは、1つの`runTransaction`でpage全体を書く。既存の`bind`を通し、project IDの取り違えも拒否する。
- `exportDocuments`と文書数の集計に使う`page(after, limit)`を、`DoDocumentGateway`へ足す。
- 応答とlogに、key・path・本文を出さない。

- [x] **Step 4: testを通してcommitする**

Run(並行): `pnpm --dir cloudflare exec vitest run --shard=1/2`、`--shard=2/2`、`pnpm --dir cloudflare typecheck`
Expected: すべてPASS

```bash
git add cloudflare/src cloudflare/test
git commit -m "feat(cloudflare): 移行の間だけ開く取り込みAPIを追加"
```

---

### Task 3: D1への投入、取り込み、照合のscript

**Files:**
- Create: `scripts/cloudflare/migration/d1-sql.ts`、`import.ts`、`verify.ts`
- Test: `tests/scripts/cloudflare-migration-d1-sql.test.ts`、`tests/scripts/cloudflare-migration-verify.test.ts`、`cloudflare/test/migration-telemetry-id.test.ts`

**Interfaces:**
- Consumes: Task 1の`MigrationBundle`・`readBundle`・`canonicalJson`、Task 2のAPI。
- Produces:

```ts
export function renderD1Sql(bundle: Pick<MigrationBundle, 'auth' | 'telemetry'>): string;
export interface NewSide {
  objects: Map<string, string>;                 // key → sha256
  documents: Map<string, MigrationDocument[]>;  // project → 文書
  tables: { projects: unknown[]; project_members: unknown[]; mcp_tokens: unknown[]; telemetry_events: unknown[] } | null;
}
export interface Difference { target: string; missing: number; extra: number; changed: number }
export function compare(bundle: MigrationBundle, actual: NewSide): Difference[]; // 空なら全件一致
```

CLI:

```sh
pnpm exec tsx scripts/cloudflare/migration/import.ts <bundle> --url <origin> --stage worker
pnpm exec tsx scripts/cloudflare/migration/import.ts <bundle> --config <wrangler設定> --database <D1名> --stage d1 [--local --persist-to <dir>]
pnpm exec tsx scripts/cloudflare/migration/verify.ts <bundle> --url <origin> [--config … --database … [--local --persist-to <dir>]]
```

tokenは環境変数`LTM_MIGRATION_TOKEN`で渡す。引数では受け取らない。

- [x] **Step 1: 失敗するtestを書く**

- `renderD1Sql`の出力を`better-sqlite3`のメモリDBで、`0001_auth.sql`と`0002_web.sql`のあとに実行する。読み戻した行が元と一致する。labelは`it's "x"\n日本語; DROP TABLE projects;--`、nullのfieldも含める。
- 同じSQLを2回実行しても、行数が変わらない(`ON CONFLICT DO NOTHING`)。
- 文字列にNUL文字があれば`unsupported_value`で失敗する。
- `compare`は、本文・文書・4つの表のそれぞれで、欠け・余分・変更を1件ずつ検出する。objectのkey順の違いは差にしない。`tables: null`なら表を比べない。
- workerdのtestで、負のIDの行がある`telemetry_events`へ`D1TelemetryStore`が記録すると、移行した行を壊さずに追加され、`rows()`が時刻順になる。

- [x] **Step 2: 失敗を確かめる**

Run: `pnpm exec vitest run tests/scripts/cloudflare-migration-d1-sql.test.ts tests/scripts/cloudflare-migration-verify.test.ts`
Expected: FAIL(moduleがない)

- [x] **Step 3: 実装する**

- `--stage worker`は、R2の本文、projectごとの文書、`reindex`の順に送る。`documents !== indexed`のprojectが1つでもあれば失敗する。通信の失敗と5xxは3回までやり直し、4xxはすぐ止める。
- `--stage d1`は、先に`verify`と同じ照合をR2とDOに対して行い、差があればD1へ書かない。SQLは`0600`の一時fileに書き、`wrangler d1 execute --file`で流して、終わったら消す。
- D1の読み取りは`wrangler d1 execute --command … --json`を使い、出力は画面に出さない。
- `verify`は、対象ごとの件数と差の数だけを表示し、差があればexit 1にする。

- [x] **Step 4: testを通してcommitする**

Run: `pnpm exec vitest run tests/scripts`と`pnpm --dir cloudflare exec vitest run test/migration-telemetry-id.test.ts`
Expected: PASS

```bash
git add scripts/cloudflare/migration tests/scripts cloudflare/test/migration-telemetry-id.test.ts
git commit -m "feat(cloudflare): 取り込みと全件照合のscriptを追加"
```

---

### Task 4: 手元でのリハーサル(本番データ)

書き出しは本番の読み取りだけで、データはこのPCの外へ出ない。

- [x] **Step 1: 書き出す**

`cloudflare/.deploy/migration/rehearsal`へ書き出す。Expected: 件数が「事前調査」の表と同じか、その後に増えた分だけ多い。

- [x] **Step 2: 空の`wrangler dev`を起動する**

`--persist-to`にscratchの新しいdirectoryを指定し、ローカル用に作った`LTM_MIGRATION_TOKEN`を渡す。`0001`と`0002`のmigrationを適用する。

- [x] **Step 3: 取り込んで照合する**

`--stage worker`、`--stage d1`、`verify`の順に実行する。Expected: 差が0で、exit 0。

- [x] **Step 4: 失敗したときの動きを確かめる**

別の空のdirectoryで`--stage worker`を途中で止め、もう一度実行して`verify`が通ることを確かめる。D1へ入れたあとに`--stage worker`を実行し、409で止まることも確かめる。

- [x] **Step 5: 片付けて記録する**

`wrangler dev`のstateとリハーサルの書き出しを削除する。件数と結果を`docs/cloudflare-poc-results.md`の11章に書いてcommitする。

---

### Task 5: 本番deployの設定と、Cloud Run自動deployの停止スイッチ

**Files:**
- Modify: `cloudflare/scripts/deploy-config.mjs`、`cloudflare/scripts/deploy.mjs`、`cloudflare/package.json`、`cloudflare/wrangler.jsonc`(コメント)、`cloudflare/deploy-settings.example.json`、`cloudflare/README.md`、`.github/workflows/cloud-run.yml`、`docs/post-mcp-setup.md`、`src/lib/mcp/setup-manifest.generated.ts`(生成)、`README.md`
- Test: `tests/scripts/cloudflare-deploy-config.test.ts`、`tests/deploy/task8.test.ts`、`tests/docs/post-mcp-setup.test.ts`

**Interfaces:**
- Produces: `renderDeployConfig(base, settings, environment: 'staging' | 'production')`、`assertReleaseCommit({ clean: boolean, head: string, main: string })`、`pnpm --dir cloudflare deploy:production`、repository variable `CLOUD_RUN_DEPLOY_ENABLED`。

- [x] **Step 1: 失敗するtestを書く**

- `production`は、Worker名`ltm`、D1`ltm-core`、R2`ltm-markdown`だけを受け付ける。`staging`はこの3つを拒否する。
- `assertReleaseCommit`は、未commitの変更があるとき、又はHEADが`origin/main`と違うときに失敗する。
- `assertDeploySecrets`は`LTM_MIGRATION_TOKEN`を省略でき、あれば32文字以上で、ほかの2つと違う値を要求する。
- `cloud-run.yml`のdeploy jobの条件に`format('{0}', vars.CLOUD_RUN_DEPLOY_ENABLED) != '0'`があり(未設定がnullでも真になるように文字列にする)、verify jobにはない。
- `docs/post-mcp-setup.md`・`README.md`・配布manifestに`ltm.okakam.net`が残っていない。

- [x] **Step 2: 失敗を確かめてから実装する**

- `deploy.mjs production`は、`git fetch`のあとに`assertReleaseCommit`を確かめる。`--dry-run`では確かめない。
- `cloud-run.yml`は、変数が未設定なら今までどおりdeployする。
- 案内文のURLは`https://<公開URL>`とし、「公開URLは管理者に確認する」と書く。publicリポジトリに新しいURLを書けないためである。`node scripts/sync-embedded-docs.mjs`でmanifestを作り直す。

- [x] **Step 3: 全testを通してcommitする**

Run(並行): `pnpm test`、`pnpm lint`、`pnpm exec tsc --noEmit`、`pnpm --dir cloudflare exec vitest run --shard=1/2`、`--shard=2/2`、`node cloudflare/scripts/deploy.mjs staging --dry-run`
Expected: すべて成功

- [x] **Step 4: 文書とPR**

設計書6章と7章に「設計書から変える点」の4項目を反映する。`AGENTS.md`、ロードマップ、`cloudflare/README.md`を更新する。最終レビューのあと、`develop`向けのPRを作る。

---

### Task 6: 実際のCloudflareでのリハーサル(合成データ)

**ここでユーザーの許可を得る**: stagingへのdeployと、stagingのD1にある`smoke` projectの行の削除。

- [x] **Step 1: 合成データを作る**

`scripts/cloudflare/migration/synthetic.ts`で、3 projectと共有領域、記憶130件(最大のprojectに70件。本番より軽くしない)、利用履歴1,500件のbundleを2種類作る。2つ目は、中止後の2回目の書き出しに当たる。日本語の本文を含め、本番の値は使わない。

- [x] **Step 2: stagingをdeployし、取り込んで照合する**

`verify`の差が0で、取り込み中のError 1102と`exceededCpu`が0件であることを、scriptの`retried`が空であることとtailで確かめる。CPU時間を記録する。もし1102が出たら、page上限を半分にしてやり直す。

- [x] **Step 3: 取り込みAPIを閉じる手順を確かめる**

`wrangler secret delete LTM_MIGRATION_TOKEN`のあと、全routeが404になることを確かめる。

- [x] **Step 4: 中止からのやり直しを確かめる**

`cloudflare/README.md`の「切替を中止したあと、もう一度移行する」の手順をstagingの名前で行い、内容を変えた合成データを取り込み直して`verify`の差が0になることを確かめる。始める前に、stagingのR2にも以前の本文が残っていないことを確かめる(残っていると「余分」になる)。Worker・D1の削除とR2のobjectの削除は、対象を示してユーザーの許可を得る。

- [x] **Step 5: 結果を記録する**

`docs/cloudflare-poc-results.md`の11章へ追記する。

---

### Task 7: 本番の器を作る

**ここでユーザーの許可を得る**: `main`へのリリース(Cloud Runにも同じcommitが入る)、本番用D1・R2の作成、本番Workerのdeploy、FirebaseのAuthorized domainsへの追加。

- [x] **Step 1:** Task 1〜5を`main`へリリースし、Cloud Runのsmokeが通ることを確かめる。
- [x] **Step 2:** D1`ltm-core`とR2`ltm-markdown`を作る。先に、同じ名前のものがないことを確かめる。
- [x] **Step 3:** `.deploy/production.json`と`.deploy/production.secrets.json`を`0600`で作る。maintenance tokenの2つはSecret Managerの本番と同じ値を画面に出さずに写し、`LTM_MIGRATION_TOKEN`は新しく作る。
- [x] **Step 4:** `main`のcommitから`pnpm --dir cloudflare deploy:production`を実行する。
- [x] **Step 5:** Authorized domainsへ本番Workerのhostを追加する。変更前の一覧を`.deploy/`に保存する。
- [x] **Step 6:** `/api/health`が続けて200になる(deploy直後は404と200が混ざる)まで待つ。tokenなしの`POST /api/mcp`が401(bodyは`tools/list`などの正しいJSON-RPCにする。形が違うと認証の前に400になる)、D1の`projects`が0行、R2が空であることを確かめる。`wrangler tail`を取りながら合成データで`verify`を実行し、`http_500`にならず、`extra`がすべて0であることも確かめる(読み取りだけで、何も書かない)。

この時点でも、利用者はCloud Runを使い続ける。

2026-12-30に完了した。結果は`docs/cloudflare-poc-results.md` 11.3節に記録した。切替が終わるまで、本番Workerの画面でprojectを作らない(D1の`projects`が0行でなくなり、取り込みが409で止まる)。

---

### Task 8: 切替

**ここでユーザーの許可を得る**: 開始の日時と、Cloud Runの停止。UTC 01:00(日次の棚卸し)と03:17(Cron)の前後を避ける。Codex・Claude Codeの再登録はユーザーが行うので、立ち会える時間に始める。

- [x] **Step 1: 書き込みを止める**

1. `systemctl --user stop ltm-curator.timer`を実行し、`ltm-curator.service`が動いていないことを確かめる。
2. repository variable `CLOUD_RUN_DEPLOY_ENABLED`を`0`にする。
3. Cloud Runのingressを`internal`にする(`gcloud run services update long-term-memory --ingress internal --region asia-northeast1`)。
4. 独自ドメインと`run.app`の両方で、`/api/health`と`POST /api/mcp`がアプリへ届かないことを確かめる。届く場合は先へ進まず、ingressを`all`へ戻す。

- [x] **Step 2: 書き出す**

`cloudflare/.deploy/migration/cutover`へ書き出し、続けてもう一度別のdirectoryへ書き出す。Expected: 2つの`bundle.json`が`cmp`で一致する(書き込みが止まっている証拠)。

- [x] **Step 3: 取り込んで照合する**

`--stage worker` → `--stage d1` → `verify`。Expected: 差が0。

- [x] **Step 4: 取り込みAPIを閉じる**

`LTM_MIGRATION_TOKEN`をWorkerとsecrets fileから消し、`/api/migration/objects`が404になることを確かめる。

- [x] **Step 5: 画面を確かめる(ユーザー)**

Googleでログインし、project一覧、記憶の詳細、検索、Dashboardの過去の履歴、プロジェクト管理が見えることを確かめる。続けて、次のStepで使うsmoke用のPATを発行する。

- [x] **Step 6: smokeを通す**

移行したPATがそのまま使えることを、curatorのPATの`list_projects`で確かめる。smokeには、Step 5で発行したPATを使い、`scripts/cloud-run-smoke.ts`を本番Workerへ向ける。Expected: `Cloud Run smoke: PASS`。使ったPATは失効させる。

- [ ] **Step 7: クライアントを切り替える(ユーザー)**

Claude Codeは`claude mcp remove`・`claude mcp add`のあと`/mcp`で認証する。Codexは`codex mcp remove`・`codex mcp add`・`codex mcp login`を行う。使っている全PCで、`list_projects`と、既存の記憶の検索が通ることを確かめる。

- [x] **Step 8: curatorを切り替える**

`~/.config/ltm-curator/env`を控えてから`MCP_PUBLIC_URL`だけを変える。`DRY_RUN=1`で1回実行し、通常棚卸しと共有集約の両方が成功したら、timerを再開する。

- [x] **Step 9: 記録する**

件数、照合の結果、停止していた時間を`docs/cloudflare-poc-results.md`の11章に書く。`AGENTS.md`の「移行完了まではCloud Runが本番」等を新しい状態に直し、PRを作る。

2026-12-30に実施した。結果は`docs/cloudflare-poc-results.md` 11.4節に記録した。計画との違いは次のとおり。

- Step 6のsmokeは、`smoke` projectのmemberがcurator用アカウントだけなので、ユーザーの承認を得てcuratorのPATで行った。PATは発行も失効もしていない。
- Step 7は、この作業に使ったPCのClaude Codeだけを確かめた。ほかのPCとCodexの再登録は未確認なので、完了にしていない。

**中止の条件**: Step 7より前に、照合の差、smokeの失敗、ログインの失敗のどれかが解決できなければ、Cloud Runへ戻す。

**Cloud Runへ戻す手順**(2026-12-30にCloud Runを削除したため、もう使えない。記録として残す): ingressを`all`に戻す → `/api/health`とPATでの`list_projects`を確かめる → curatorのenvを控えに戻してtimerを再開する → `CLOUD_RUN_DEPLOY_ENABLED`を消す → クライアントを元のURLで登録し直す。新環境へ書いた記憶は自動では戻さない。要るものは、R2のMarkdownを見て手作業で登録し直す(設計書6.2)。次に切り替えるときは、先に`cloudflare/README.md`の「切替を中止したあと、もう一度移行する」を行う。

---

### Task 9: 切替後の2週間

- [ ] **翌日:** 日次の棚卸しが成功していること、Cronの`failed`が`false`で`skipped_projects`と`deleted`が0であること、R2のobject数が減っていないことを確かめる。
- [ ] **1・3・7・14日後:** CloudflareのdashboardでWorkerの`exceededCpu`とError 1102を確かめる。1件でも出たら、tool定義の変換を起動時へ移し、それでも出れば`McpRouter` DOへ移す(設計書5.2)。requestとD1の使用量が無料枠の半分を超えていないことも確かめる。
- [ ] **14日後:** 問題がなければPhase 6の計画を作る。書き出したデータ(`cloudflare/.deploy/migration/cutover`)は、Phase 6でGCSの原本を消すときに扱いを決める。

## 完了条件

- `verify`が、本文・文書・project・member・PAT・利用履歴の全件で一致する。
- 新しいURLでsmokeがPASSし、ユーザーが全PCのCodex・Claude Codeの再登録と画面の確認を終えている。
- curatorの日次実行が新しいWorkerで1回成功している。
- 取り込みAPIが404になり、Cloud Runが外部からの書き込みを受け付けない。
