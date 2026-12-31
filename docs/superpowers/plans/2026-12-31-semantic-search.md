# 意味検索(Workers AIのEmbedding)Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 言い換え・日本語の文・英語の質問でも、`search_memories`とWeb画面の検索で必要な記憶が見つかるようにする。

**Architecture:** Workerの`DoMemoryRouter`が質問を1回だけWorkers AIでベクトルにし、各projectのDOへ渡す。DOは今の語の検索と、DO SQLiteに置いたベクトルとの総当たりを、重み付きRRFで合わせる。記憶のベクトルは、書き込みのあとDOのalarmが作る。`AI` bindingがなければ、語の検索だけで動く。

**Tech Stack:** TypeScript、Cloudflare Workers・Durable Objects(SQLite、alarm)・Workers AI `@cf/baai/bge-m3`、Vitest 4、`@cloudflare/vitest-plugin` ~1.9.2、better-sqlite3(testだけ)

**Spec:** `docs/superpowers/specs/2026-12-31-semantic-search-design.md`

## Global Constraints

- 依存を足さない。MCP toolの追加、引数と応答の形の変更をしない。`cloudflare/migrations/`、`src/lib/auth/schema.sql`、`CURRENT_VERSION`(7)を変えない。
- 記憶の保存・更新は、Embeddingの失敗で失敗せず、待たされない。
- Workers AIが遅い・止まっている・無料枠を超えた場合も、語の検索の結果を返す。
- 値: model `@cf/baai/bge-m3`、1,024次元、足切り`0.45`、RRF `k=10`、意味検索の重み`1.5`、意味検索は上位20件。質問は先頭1,000文字・1.5秒で打ち切り。記憶の入力は先頭6,000文字、1回8件・合計24,000文字まで。alarmは5秒後。待ち時間は1分から倍、最長1時間。飛ばす期間は24時間。
- 文字数はcode pointで数えて切る(絵文字の途中で切らない)。
- logに出すのは、処理の段階・エラー名・件数だけ。質問、本文、記憶名、project ID、Workers AIのエラー文を出さない。
- commitする`cloudflare/wrangler.jsonc`に`ai`を書かない。testと`pnpm dev`は外部へ送信しない。
- DO SQLiteでは、SQLの`BEGIN`・`SAVEPOINT`を書かず、transactionの中で外部I/Oをawaitしない。DO RPCのpromiseを`expect().rejects`へ渡さない。
- Workerが読む`src/lib`のmoduleは`src/lib/workers-safe.ts`に載せる。どこからも使わないmoduleをcommitしない(`tests/lib/reachability.test.ts`)。
- publicリポジトリに、Worker URL、project ID、UID、email、token、記憶名、記憶本文、測定の質問を書かない。`cloudflare/.deploy/`の中身を表示・削除しない。
- push、merge、deploy、本番データの読み取りは、その都度ユーザーの許可を得る。文書は日本語。taskごとに`git diff --check`を通してcommitする。

### 対象外

| 項目 | 理由 |
|---|---|
| Vectorize、AI Search、再順位付けモデル | 設計書3章の非ゴール。1 projectが2,000件を超えたら見直す |
| `list_memories_by_type`・`search_by_tag`・`find_related`・グラフ・curatorの棚卸し | 同上 |
| 既存の記憶を一括変換するscript | 最初の検索がalarmを予約し、順に作られる |
| `searchFulltext`・`searchFulltextIds`の挙動 | 語の検索だけを行うmethodとして残す |

### builderに任された点の決定

- **待ち時間と飛ばす記憶**は、DOのkey-value storageの1つのkey`embedding_state`に置く。表は設計書の1つだけを足す。
- **1件ずつのやり直しで全件が入力エラーになったとき**(2件以上)は、記憶ではなくサービスの問題とみなし、飛ばさずに待ち時間へ入る。一時的な障害で、project全体の記憶が24時間外れるのを防ぐ。
- **Workers AIのエラー分類**は[公式の一覧](https://developers.cloudflare.com/workers-ai/platform/errors/)に基づく。bindingの例外のmessageは`<code>: <説明>`で始まる。一覧にないcodeは入力エラーとして1件ずつに分ける(全件失敗なら上の規則で待ち時間に入る)。
- **検索からの予約**は、今すぐ処理できるものがあるときだけ行う。待ち時間中・飛ばしている記憶だけのときに、検索のたびにalarmが動くのを防ぐ。

## Review Focus

1. **記号・絵文字だけの質問、1,000文字を超える質問:** 例外にならず、空か通常の結果を返す。文字がない質問はWorkers AIへ送らない(Task 1、4)。
2. **切る位置に絵文字がある長い記憶:** 壊れた文字列を送らない(Task 3)。
3. **有効にしたあと無効へ戻す:** 検索は語だけになり、その間に消した記憶のベクトルも消える(Task 3、4)。
4. **アーカイブした記憶の復元と改名:** 復元後は再び意味検索に出る。古い内容のベクトルでは出ない(Task 2、3)。
5. **MCPのclientが`queryVector`を送ってくる:** 無視され、検索に使われない(Task 4)。

## File Structure

| file | 役割 |
|---|---|
| `src/lib/search/trigram.ts`(新) | 質問を3文字ずつのFTS式にする |
| `src/lib/search/vector.ts`(新) | 正規化、BLOBとの変換、内積 |
| `src/lib/search/embedding-store.ts`(新) | `memory_embeddings`のSQL |
| `src/lib/search/embedder.ts`(新) | `Embedder`・`EmbeddingError`・`QueryVector`の型、入力の作り方、model識別子 |
| `src/lib/search/embedding-indexer.ts`(新) | alarm 1回分の処理と次の時刻の決定。DOに依存しない |
| `src/lib/memory/cloud-service.ts` | 語の検索・意味検索・3文字検索の組み合わせ |
| `cloudflare/src/search/workers-ai-embedder.ts`(新) | Workers AIの呼び出し、時間切れ、検査 |
| `cloudflare/src/project-store.ts` | alarmの予約と実行 |
| `cloudflare/src/memory/router.ts` | 質問の変換(requestで1回) |
| `scripts/search-eval/`(新) | 検索の品質の測定 |

---

### Task 1: 日本語の3文字検索(AIなしの予備)

**Files:**
- Create: `src/lib/search/trigram.ts`
- Modify: `src/lib/memory/cloud-service.ts`
- Test: `tests/lib/search/trigram.test.ts`(新。`cloudflare/vitest.config.ts`の`sharedRootTests`にも足す)、`tests/contracts/memory-search.contract.ts`

**Interfaces:**
- Produces:
  - `trigramMatch(query: string): string | null` — FTS5のMATCH式。候補がなければ`null`
  - `CloudMemoryService`のprivate method `lexicalRows(projectId: string, query: string, options: RemoteSearchOptions): Promise<SearchRow[]>` — **変更前の`searchAssociative`と同じ順・同じ件数**の行。Task 2と6が使う
  - 同 `searchRows(projectId: string, query: string, options: RemoteSearchOptions): Promise<SearchRow[]>` — 最終的な順の行

- [ ] **Step 1: 失敗するtestを書く**

```ts
// tests/lib/search/trigram.test.ts
test('日本語は3文字ずつに分け、ひらがなだけの3文字を除く', () => {
  expect(trigramMatch('検索の速さについて')).toBe('"検索の" OR "索の速" OR "の速さ" OR "速さに"');
});
test('英数字の語は分けず、3文字未満の語と重複を除く', () => {
  expect(trigramMatch('deploy D1 deploy 手順書')).toBe('"deploy" OR "手順書"');
});
test.each(['', '---', '🎉🎉🎉', 'D1', '検索', 'について'])('候補がなければnull: %s', (query) => {
  expect(trigramMatch(query)).toBeNull();
});
```

```ts
// tests/contracts/memory-search.contract.ts に追加
const names = (items: Array<{ name: string }>) => items.map((item) => item.name);

test('語の検索が0件のときだけ、日本語を3文字ずつに分けて探す', () => env.run(async (deps) => {
  const { service } = await openMemoryService(deps);
  await service.save('project', { name: 'cache-policy', description: 'キャッシュの保存期間', type: 'project', body: '' });
  await service.save('project', { name: 'other', description: '配色の決定', type: 'project', body: '' });
  const query = 'キャッシュはいつ消えますか';
  expect(await service.searchFulltext('project', query)).toEqual([]);
  expect(names(await service.searchAssociative('project', query))).toEqual(['cache-policy']);
  expect(names(await service.searchSummaries('project', query))).toEqual(['cache-policy']);
  expect(await service.searchAssociative('project', query, { type: 'user' })).toEqual([]);
  expect(await service.searchAssociative('project', query, { tags: ['none'] })).toEqual([]);
}));
```

同じ契約に、次の3つも足す。
- `'3文字検索は20件までで、limitがそれより小さければ従う'`: `キャッシュ設定`を説明に持つ25件を保存し、`キャッシュはいつ消えますか`で`searchAssociative`が20件、`{ limit: 3 }`で3件。
- `'連想検索が0件のときも3文字検索を使い、起点には使わない'`: `queryEntities: ['unknown']`で上と同じ`['cache-policy']`。別に、`cache-policy`からentityでつながる記憶を1件置き、それが結果に入らないこと。
- `'長い質問と記号だけの質問で例外にならない'`: `'あ漢'.repeat(1500)`と`'🎉'.repeat(2000)`と`'---'`で`[]`。

- [ ] **Step 2: 失敗を確かめる**

Run: `pnpm vitest run tests/lib/search tests/lib/memory/search.test.ts`
Expected: FAIL(`trigram`のmoduleがない、3文字検索の件が`[]`になる)

- [ ] **Step 3: `trigramMatch`を実装する**

質問の先頭1,000文字を小文字にし、`[^\p{L}\p{N}]+`(u)で区切る。ASCIIだけの語は3文字以上ならそのまま、それ以外の語はcode pointで3文字ずつずらして取り、`/^[ぁ-ん]+$/`を除く。出た順に重複を除き、`"…"`で囲んで` OR `でつなぐ。

- [ ] **Step 4: `cloud-service.ts`を組み替える**

- `filteredMemoryRows`と`fulltextRows`で重複する条件の組み立てを、`activeFilter(projectId, options): { where: string; params: Array<string | number> }`にまとめる。
- 今の`searchAssociative`の順位付けまで(entityなしは`fulltextRows` → `rankSearchRows`、ありはPPR)を`lexicalRows`へ移す。entityありで`limit`がないときの20件も保つ。
- `searchRows`は、`lexicalRows`が0件で`trigramMatch`が`null`でなければ、`fulltextRows`と同じbm25のSQLで最大`min(limit ?? 20, 20)`件を取り、`rankSearchRows`で並べる。
- `searchAssociative`は`searchRows`の行を`hydrate`し(並べ直さない)、`searchSummaries`は`summaries`にする。`searchFulltext`と`searchFulltextIds`は変えない。

- [ ] **Step 5: 成功を確かめる**

Run: `pnpm vitest run tests/lib/search tests/lib/memory tests/lib/mcp && pnpm typecheck && pnpm --dir cloudflare build:web && pnpm --dir cloudflare exec vitest run test/memory-search.test.ts`
Expected: PASS。既存testの期待値を変えない。0件を期待する既存testが落ちたら、設計書5.5の変更に当たるかを確かめ、当たるものだけを直してcommit messageに書く。

- [ ] **Step 6: commit** `feat: 語の検索が0件のとき、日本語を3文字ずつに分けて探す`

---

### Task 2: ベクトルの保存と、検索結果の統合

**Files:**
- Create: `src/lib/search/vector.ts`、`src/lib/search/embedder.ts`、`src/lib/search/embedding-store.ts`、`tests/contracts/semantic-search.contract.ts`、`tests/lib/memory/semantic-search.test.ts`、`cloudflare/test/semantic-search.test.ts`、`tests/lib/search/vector.test.ts`
- Modify: `src/lib/db/schema.sql`(設計書5.3の表をそのまま)、`src/lib/memory/rrf.ts`、`src/lib/memory/cloud-service.ts`、`src/lib/memory/port.ts`
- Test: 上記と`tests/lib/memory/rrf.test.ts`、`tests/lib/db/schema.test.ts`、`tests/lib/db/migrate.test.ts`

**Interfaces:**
- Consumes: `lexicalRows`・`searchRows`・`activeFilter`(Task 1)
- Produces:
  - `embedder.ts`: `interface QueryVector { model: string; vector: Float32Array }`、`const EMBEDDING_MODEL = '@cf/baai/bge-m3'`、`const EMBEDDING_MODEL_ID = '@cf/baai/bge-m3#1'`(`#`の後ろは入力の作り方の版)
  - `vector.ts`: `normalize(values: ArrayLike<number>): Float32Array | null`(有限でない値か長さ0なら`null`)、`encodeVector(vector: Float32Array): Uint8Array`(little endian)、`decodeVector(blob: ArrayBuffer | Uint8Array): Float32Array`、`dot(a: Float32Array, b: Float32Array): number`
  - `embedding-store.ts`: `interface StoredEmbedding { memoryId: string; model: string; contentHash: string; inputHash: string; vector: Float32Array }`、`saveEmbedding(store: IndexStore, item: StoredEmbedding): Promise<void>`(記憶が`active`で`content_hash`が同じときだけ書く1文のUPSERT)、`hasUsableEmbedding(store: IndexStore, projectId: string, model: string): Promise<boolean>`
  - `rrfMerge<T>(lists: T[][], keyOf: (item: T) => string, k = 60, weights?: number[]): T[]`(省略時の重みは1)
  - `RemoteSearchOptions`・`MemorySearchOptions`・`searchSummaries`のoptionsに`queryVector?: QueryVector`

- [ ] **Step 1: 部品の失敗するtestを書く**

```ts
// tests/lib/search/vector.test.ts
test('正規化した値をlittle endianで往復し、ずれた位置のbufferも読める', () => {
  const vector = normalize([3, 4])!;
  expect([...vector]).toEqual([Math.fround(0.6), Math.fround(0.8)]);
  const bytes = encodeVector(vector);
  expect(new DataView(bytes.buffer, bytes.byteOffset).getFloat32(0, true)).toBeCloseTo(0.6);
  const shifted = new Uint8Array(9); shifted.set(bytes, 1);
  expect([...decodeVector(shifted.subarray(1))]).toEqual([...vector]);
  expect([...decodeVector(bytes.slice().buffer)]).toEqual([...vector]);
  expect(dot(vector, vector)).toBeCloseTo(1);
});
test.each([[[0, 0]], [[Number.NaN, 1]], [[Infinity, 1]]])('正規化できない値はnull', (values) => {
  expect(normalize(values)).toBeNull();
});
// tests/lib/memory/rrf.test.ts
test('重みを付けると、重い一覧の先頭が上に来る', () => {
  expect(rrfMerge([['a'], ['b']], (x) => x, 10, [1, 1.5])).toEqual(['b', 'a']);
  expect(rrfMerge([['a'], ['b']], (x) => x, 10)).toEqual(['a', 'b']);
});
```

`tests/lib/db/schema.test.ts`の除外一覧へ`memory_embeddings`を足す(再構築で消さない表)。`tests/lib/db/migrate.test.ts`へ`'表がない版7のDBを開くとmemory_embeddingsだけが増え、memoriesは残る'`(schemaを適用 → 記憶1件をINSERT → `DROP TABLE memory_embeddings` → 再適用 → 記憶が1件、`schema_version`が7)を足す。

- [ ] **Step 2: 統合の契約testを書く**

`defineSemanticSearchContract(name: string, env: CloudMemoryServiceContractEnv)`とし、2つのrunnerは`memory-search`と同じ形にする。`seed(ctx, memory, vector, override?)`は、`hashOf`で得たhashと`EMBEDDING_MODEL_ID`で`saveEmbedding`を呼ぶ。ベクトルは2次元の単位ベクトルでよい(次元の検査はTask 4のembedderが持つ)。質問は`near = { model: EMBEDDING_MODEL_ID, vector: Float32Array.of(1, 0) }`。

```ts
test('語が一致しない記憶を、意味の近い順に返す', () => env.run(async (deps) => {
  const ctx = await openMemoryService(deps);
  const [a, b, c] = await saveAll(ctx, ['a', 'b', 'c']);
  await seed(ctx, a, [0.8, 0.6]); await seed(ctx, b, [1, 0]); await seed(ctx, c, [0.4, Math.sqrt(1 - 0.16)]);
  expect(names(await ctx.service.searchAssociative('project', 'zzz', { queryVector: near }))).toEqual(['b', 'a']); // cは0.45未満
  expect(names(await ctx.service.searchSummaries('project', 'zzz', { queryVector: near }))).toEqual(['b', 'a']);
  expect(await ctx.service.searchAssociative('project', 'zzz')).toEqual([]);
}));
```

同じ契約に、次のtestを足す(名前と確かめること)。
- `'語の順位と意味の順位を重み1.5・k=10で合わせる'`: 語だけに一致する記憶と、意味だけに一致する記憶で、意味の側が先。両方に出る記憶が最上位。
- `'typeとtagsを意味検索にも適用する'`: 条件に合わない最も近い記憶が出ない。
- `'置き換え済みの記憶は意味検索の後ろへ回る'`: 最も近い記憶が、2番目の記憶の`supersedes`にあるとき、順が逆になる。
- `'古い内容・別のmodel・アーカイブ済みのベクトルを使わない'`: `update`で本文を変えた記憶、`model: 'old#1'`の行、`forgetAsync`した記憶が、それぞれ出ない。
- `'改名した記憶は、作り直すまで意味検索に出ない'`: `updateAsync`で`name`を変えると出ず、新しいhashで`seed`すると新しい名前で出る。
- `'reindexのあともベクトルが残る'`: `reindex('project')`の前後で結果が同じ。
- `'意味検索は20件まで、limitを超えない'`: 25件をseedして、limitなしで20件、`{ limit: 10 }`で10件。
- `'使えるベクトルがあれば3文字検索をしない'`: 3文字検索なら当たる記憶と、足切り未満の`seed`で`[]`。`seed`を消すと3文字検索の結果が出る。
- `'query_entitiesの連想検索にも意味検索を合わせる'`: entityで見つかる記憶と、意味だけで見つかる記憶の両方が出る。
- `'変換中に内容が変わった記憶は保存しない'`: 古い`contentHash`で`saveEmbedding`しても行が増えない。

- [ ] **Step 3: 失敗を確かめる**

Run: `pnpm vitest run tests/lib/search tests/lib/memory tests/lib/db`
Expected: FAIL(moduleと`queryVector`がない)

- [ ] **Step 4: 実装する**

`searchRows`の順序:

1. `lexical = lexicalRows(...)`。
2. `queryVector`があれば、`activeFilter`に`JOIN memory_embeddings e ON e.memory_id = m.id AND e.content_hash = m.content_hash AND e.model = ?`を足して読み、`dot`が`0.45`以上を降順(同点は`updated_at`の新しい順)に20件取る。長さが質問と違うベクトルは飛ばす。`supersededByMapFor`にある記憶を、順を保って後ろへ回す。
3. 意味検索が1件以上なら`rrfMerge([lexical, semantic], (row) => row.id, 10, [1, 1.5])`を返す。`relevance`は類似度を入れず、`件数 - 順位`にする。
4. 意味検索が0件で`lexical`も0件なら、`queryVector`がないか`hasUsableEmbedding`が`false`のときだけ、Task 1の3文字検索をする。
5. `options.limit`があれば、その件数で切る。

足切り・k・重み・件数は、`cloud-service.ts`の先頭に`SEMANTIC_THRESHOLD`・`SEMANTIC_RRF_K`・`SEMANTIC_WEIGHT`・`SEMANTIC_LIMIT`としてexportする(Task 6が読む)。

- [ ] **Step 5: 成功と、SQLの計画を確かめる**

Run: `pnpm test && pnpm typecheck && pnpm lint && pnpm --dir cloudflare exec vitest run test/semantic-search.test.ts test/memory-search.test.ts test/project-store.test.ts`
Expected: PASS。`EXPLAIN QUERY PLAN`で、2.の結合の`memories`か`memory_embeddings`の片方が索引で引かれること(両方が`SCAN`なら`CROSS JOIN`で順を固定する)。

- [ ] **Step 6: commit** `feat: 記憶のベクトルを保存し、語の検索と意味検索を統合する`

---

### Task 3: alarmによるベクトルの作成

**Files:**
- Create: `src/lib/search/embedding-indexer.ts`、`tests/contracts/embedding-indexer.contract.ts`、`tests/lib/search/embedding-indexer.test.ts`、`cloudflare/test/embedding-indexer.test.ts`、`cloudflare/test/project-store-alarm.test.ts`、`tests/lib/search/embedder.test.ts`
- Modify: `src/lib/search/embedder.ts`、`src/lib/search/embedding-store.ts`、`cloudflare/src/project-store.ts`、`src/lib/workers-safe.ts`

**Interfaces:**
- Consumes: `saveEmbedding`、`EMBEDDING_MODEL_ID`(Task 2)
- Produces:

```ts
// embedder.ts
export interface Embedder {
  readonly model: string;
  /** 入力と同じ順・同じ数の、正規化済みベクトルを返す。失敗は必ずEmbeddingErrorにする。 */
  embed(texts: string[], options: { timeoutMs: number }): Promise<Float32Array[]>;
}
export type EmbeddingFailure = 'input' | 'response' | 'timeout' | 'limit' | 'capacity' | 'service';
export class EmbeddingError extends Error { constructor(readonly reason: EmbeddingFailure) } // messageもreasonだけ
export function truncateText(text: string, max: number): string; // code pointで切る
export function embeddingInput(memory: { name: string; description: string; body: string }): string; // 改行でつなぎ6,000文字

// embedding-indexer.ts
export interface EmbeddingState { failures: number; retryAt: number; skipped: Record<string, { contentHash: string; model: string; until: number }> }
export interface EmbeddingIndexerDeps {
  store: IndexStore;
  read(key: string): Promise<string>;
  loadState(): Promise<EmbeddingState | undefined>;
  saveState(state: EmbeddingState): Promise<void>;
  embedder: Embedder | null;
  now(): number;
  log(entry: { stage: 'read' | 'embed'; error: string; count: number }): void;
}
export class EmbeddingIndexer {
  constructor(deps: EmbeddingIndexerDeps);
  /** alarm 1回分。次に動かす時刻(ms)を返す。なければnull。 */
  run(projectId: string): Promise<number | null>;
  /** 待ち時間中でなく、飛ばしていない未作成の記憶があるか。embedderがなければfalse。 */
  hasWork(projectId: string): Promise<boolean>;
}
// ProjectStoreのinstance property(testで差し替える。RPCからは見えない)。Task 4がWorkers AIの実装を入れる
embedder: Embedder | null = null;
```

- [ ] **Step 1: 入力のtestを書く**

`'名前・説明・本文を改行でつなぐ'`(`'n\nd\nb'`)、`'6,000文字で切り、絵文字を途中で切らない'`(本文`'🎉'.repeat(7000)`で`[...out].length === 6000`かつ`out.isWellFormed()`)。

- [ ] **Step 2: indexerの契約testを書く**

`FakeEmbedder`(`calls: string[][]`を記録し、`fail?: (texts: string[]) => EmbeddingFailure | null`で失敗させる。返すのは固定の2次元ベクトル)と、`now`を手で進める時計を契約fileに置く。

```ts
test('8件ずつ作り、残りがあれば5秒後を返し、終われば null を返す', () => env.run(async (deps) => {
  const ctx = await openIndexer(deps, { memories: 10 });
  expect(await ctx.indexer.run('project')).toBe(ctx.now() + 5_000);
  expect(ctx.embedder.calls.map((texts) => texts.length)).toEqual([8]);
  expect(await ctx.indexer.run('project')).toBeNull();
  expect(await ctx.count()).toBe(10);
}));
```

同じ契約に、次のtestを足す。
- `'1回の合計を24,000文字までにする'`: 6,000文字の記憶5件で、1回目が4件。
- `'tagだけの変更では変換せず、content_hashだけを直す'`: `embedder.calls`が増えず、行の`content_hash`が`hashOf`と一致する。
- `'本文が変わった記憶を作り直す'`、`'別のmodelの行を作り直す'`。
- `'embedderがなくても、消した記憶とアーカイブした記憶の行を消す'`: `embedder: null`で`run`が`null`を返し、行は有効な記憶の分だけ残る。
- `'復元した記憶のベクトルを作り直す'`: `forgetAsync` → `run` → `applyMutationAsync`で復元 → `run`で行が戻る。
- `'全体の失敗では1分・2分・4分と待ち、最長1時間にする'`: `reason: 'limit'`を8回続け、差が`[1, 2, 4, 8, 16, 32, 60, 60]`分。成功すると`failures`が0に戻る。
- `'待ち時間の間に動いても変換せず、古い行の削除とhashの直しだけを行う'`: `calls`が増えず、返り値は`retryAt`。
- `'入力エラーの1件だけを飛ばし、ほかを保存する'`: 3件中1件で`'input'`。2件が保存され、返り値は24時間後。24時間後にやり直す。内容を変えるとすぐやり直す。
- `'1件ずつのやり直しで全件が入力エラーなら、飛ばさずに待つ'`: 3件すべて`'input'`で`skipped`が空、`failures`が1。
- `'やり直しの途中で全体の失敗になったら、済んだ分を保存して待つ'`。
- `'R2から読めない記憶を飛ばし、ほかを保存する'`。
- `'変換中に更新された記憶のベクトルを保存しない'`: `embed`の中で`updateAsync`を呼び、行がなく、次の`run`で作られる。
- `'logに記憶名・本文・project IDを含めない'`: 失敗時の`log`の引数が`{ stage, error, count }`だけ。

- [ ] **Step 3: 失敗を確かめる**

Run: `pnpm vitest run tests/lib/search`
Expected: FAIL

- [ ] **Step 4: 実装する**

`embedding-store.ts`へ足す関数:
- `deleteStaleEmbeddings(store: IndexStore): Promise<void>` — `active`な記憶に対応しない行を消す。
- `listPendingEmbeddings(store: IndexStore, projectId: string, model: string): Promise<Array<{ id: string; contentKey: string; contentHash: string; inputHash: string | null }>>` — `inputHash`は同じmodelの行があるときだけ入る。その記憶を先に、次に`updated_at`の新しい順。
- `refreshContentHash(store: IndexStore, item: { memoryId: string; model: string; inputHash: string; contentHash: string }): Promise<void>` — `memories`側の`content_hash`が同じときだけ直す。

`run`の順序:
1. `deleteStaleEmbeddings`。`skipped`から、有効でない記憶・`contentHash`か`model`が変わった記憶・期限切れを除く。embedderがなければ`null`。
2. `inputHash`のある候補を最大40件読み、`computeHash(embeddingInput(...))`が同じなら`refreshContentHash`。違えば3.の候補の先頭に置く。読んだ本文の`computeHash`が`content_hash`と違うときは、読めない記憶と同じに扱う。
3. 待ち時間中でなければ、8件・24,000文字まで選んで`embed`(時間切れ30秒)。1件目は文字数にかかわらず選ぶ。`'input'`と`'response'`は、2件以上なら1件ずつやり直す。それ以外は全体の失敗にする。
4. 返す時刻: 未作成が残り、待ち時間中なら`retryAt`、そうでなければ5秒後。未作成が飛ばしている記憶だけなら最も早い`until`。何もなければ`null`。

- [ ] **Step 5: `ProjectStore`のtestを書く**

`cloudflare/test/project-store-alarm.test.ts`。`runInDurableObject`で`instance.embedder`をfakeに替え、`runDurableObjectAlarm(stub)`で動かす。
- `'保存すると5秒以内のalarmが予約され、alarmのあと意味検索で見つかる'`
- `'更新・削除・link・reindex・applyMutationAsyncでも予約し、読み取りだけでは予約しない'`(embedderなしの`get`・`searchAssociative`で`getAlarm()`が`null`)
- `'ベクトルのない既存の記憶は、検索をきっかけに予約される'`(`deleteAlarm()`してから検索)
- `'飛ばしている記憶だけ、又は待ち時間中なら、検索では予約を早めない'`
- `'待ち時間の予約があっても、書き込みで5秒後へ早まる'`、`'早い予約は遅らせない'`
- `'setAlarmが失敗しても保存は成功する'`(`state.storage.setAlarm`を例外にする)
- `'alarmの中で例外が起きても投げず、1時間後に予約する'`
- `'embedderを外したあとも、消した記憶の行が消える'`

- [ ] **Step 6: `ProjectStore`を実装する**

- `private async schedule(at: number)`: `getAlarm()`が`null`か`at`より遅いときだけ`setAlarm(at)`。
- `invoke`: `PORT_METHOD_ACCESS[method] === 'write'`の成功後に`schedule(Date.now() + 5_000)`。`searchAssociative`・`searchSummaries`の後は、`hasWork`が`true`のときだけ同じ予約をする。どちらも例外を握り、logはエラー名だけにする。
- `alarm()`: `PROJECT_ID_KEY`がなければ何もしない。`run`の返り値があれば`schedule`する(処理中の書き込みが入れた早い予約を残す)。
- 本文の読み取りは、`bind`で作るものと同じ`R2MarkdownStore`を使う。

- [ ] **Step 7: 成功を確かめる**

Run: `pnpm test && pnpm typecheck && pnpm lint && pnpm --dir cloudflare test && pnpm --dir cloudflare typecheck`
Expected: PASS。既存のWorkerのtestでも書き込みがalarmを予約するので、全件を実行して、alarmによる失敗や警告がないことを見る。

- [ ] **Step 8: commit** `feat: 記憶のベクトルをDOのalarmで作る`

---

### Task 4: Workers AIの接続と、質問の変換

**Files:**
- Create: `cloudflare/src/search/workers-ai-embedder.ts`、`cloudflare/test/workers-ai-embedder.test.ts`
- Modify: `cloudflare/src/env.ts`(`AI?: Ai`)、`cloudflare/src/project-store.ts`、`cloudflare/src/memory/router.ts`、`src/lib/workers-safe.ts`
- Test: `cloudflare/test/memory-router.test.ts`、`cloudflare/test/mcp.test.ts`

**Interfaces:**
- Consumes: `Embedder`・`EmbeddingError`・`QueryVector`・`truncateText`・`normalize`
- Produces: `class WorkersAiEmbedder implements Embedder { constructor(ai: Pick<Ai, 'run'>) }`、`createEmbedder(env: Pick<Env, 'AI'>): Embedder | null`、`DoMemoryRouter`のoptionsに`embedder?: Embedder | null`(省略時は`createEmbedder(env)`)

- [ ] **Step 1: embedderの失敗するtestを書く**

```ts
const vector = (first: number) => [first, ...Array(1023).fill(0)];
test('modelと入力を渡し、正規化したベクトルを返す', async () => {
  const run = vi.fn(async () => ({ shape: [2, 1024], data: [vector(2), vector(5)] }));
  const result = await new WorkersAiEmbedder({ run } as never).embed(['a', 'b'], { timeoutMs: 1000 });
  expect(run).toHaveBeenCalledWith('@cf/baai/bge-m3', { text: ['a', 'b'] });
  expect(result.map((item) => item[0])).toEqual([1, 1]);
});
test.each([
  ['3006: Request is too large', 'input'], ['5004: x', 'input'], ['3003: x', 'input'], ['9999: x', 'input'],
  ['3036: x', 'limit'], ['3040: x', 'capacity'], ['3007: x', 'timeout'], ['3008: x', 'timeout'],
  ['5007: x', 'service'], ['3023: x', 'service'], ['5028: x', 'service'], ['fetch failed', 'service'],
])('%s を %s に分類し、元の文を残さない', async (message, reason) => {
  const run = async () => { throw new Error(message); };
  const error = await new WorkersAiEmbedder({ run } as never).embed(['a'], { timeoutMs: 1000 }).then(() => null, (e) => e);
  expect(error).toBeInstanceOf(EmbeddingError);
  expect(error).toMatchObject({ reason, message: reason });
  expect(error.cause).toBeUndefined();
});
```

加えて、`'時間切れをtimeoutにする'`(終わらない`run`、`timeoutMs: 10`)と、`'件数・次元・有限でない値・長さ0の応答をresponseにする'`(4例)。

- [ ] **Step 2: routerの失敗するtestを書く**

- `'同じrouterで複数projectを検索しても、変換は1回'`: 2 projectに`searchAssociative`、1つに`searchSummaries`、`calls`が1件。質問が違えば別に変換する。
- `'質問は1,000文字で切り、1.5秒の時間切れを渡す'`: 絵文字の質問で`[...text].length === 1000`、`timeoutMs`が`1500`。
- `'文字のない質問は送らない'`: `'---'`と`'🎉'`で`calls`が空。
- `'変換に失敗しても、語の検索の結果を返す'`: `EmbeddingError('timeout')`と、普通の`Error`の両方。logに質問が含まれない。
- `'呼び出し側のqueryVectorを使わない'`: `embedder: null`のrouterへ`queryVector`を渡しても、意味だけで近い記憶が出ない。
- `'AI bindingがなければembedderを作らない'`: `createEmbedder({})`が`null`、test環境の`env.AI`が`undefined`。
- `mcp.test.ts`: `'search_memoriesは引数のqueryVectorを無視し、応答に類似度とベクトルを含めない'`(応答のkeyが今の`summarize`の一覧だけ)。

- [ ] **Step 3: 失敗を確かめる**

Run: `pnpm --dir cloudflare exec vitest run test/workers-ai-embedder.test.ts test/memory-router.test.ts test/mcp.test.ts`
Expected: FAIL

- [ ] **Step 4: 実装する**

- 分類: messageの先頭の4桁を読む。`3036`→`limit`、`3040`→`capacity`、`3007`・`3008`→`timeout`、`5007`・`3039`・`5018`・`5016`・`3023`・`3041`・`5035`・`5019`・`5005`・`3042`・`5028`→`service`、ほかのcode→`input`、codeなし→`service`。
- 時間切れは`Promise.race`で行い、timerを必ず消す。負けた`run`のrejectを握る。
- router: `Map<string, Promise<QueryVector | undefined>>`で質問ごとに覚える。`/[\p{L}\p{N}]/u`がない質問は変換しない。`searchAssociative`と`searchSummaries`だけ、optionsの`queryVector`を自分の結果で必ず置き換えてから`forward`する。変換とproject確認の順は、確認(D1)が先とする。
- `ProjectStore`の`embedder`の初期値を`createEmbedder(this.env)`にする。

- [ ] **Step 5: 成功を確かめる**

Run: `pnpm test && pnpm typecheck && pnpm --dir cloudflare test && pnpm --dir cloudflare typecheck`
Expected: PASS

- [ ] **Step 6: commit** `feat: 質問をWorkers AIで1回だけ変換し、意味検索に使う`

---

### Task 5: deployの設定、説明文、文書

**Files:**
- Modify: `cloudflare/scripts/deploy-config.mjs`、`cloudflare/deploy-settings.example.json`、`src/lib/mcp/tools/read.ts`、`cloudflare/README.md`、`docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`(DOの表の一覧)、`AGENTS.md`
- Test: `tests/scripts/cloudflare-deploy-config.test.ts`、`tests/scripts/cloudflare-committed-config.test.ts`、`tests/lib/mcp/descriptions.test.ts`

**Interfaces:**
- Consumes: `Env.AI`(Task 4)
- Produces: `DeploySettings`に`@property {boolean} [semanticSearch]`

- [ ] **Step 1: 失敗するtestを書く**

```ts
test('semanticSearchがtrueのときだけAI bindingを加える', () => {
  expect(renderDeployConfig(base, { ...settings, semanticSearch: true }, 'staging').ai).toEqual({ binding: 'AI' });
  for (const value of [undefined, false]) {
    expect(renderDeployConfig(base, { ...settings, semanticSearch: value }, 'staging')).not.toHaveProperty('ai');
  }
});
test.each(['true', 1, null])('semanticSearchが真偽値でなければ止める: %s', (value) => {
  expect(() => renderDeployConfig(base, { ...settings, semanticSearch: value as never }, 'staging')).toThrow('semanticSearchはtrueかfalseにしてください');
});
```

`cloudflare-committed-config.test.ts`へ`'commitする設定にWorkers AIのbindingを入れない'`(`config`に`ai`がない)、`descriptions.test.ts`へ`search_memories`の説明に下の1文が含まれることを足す。

- [ ] **Step 2: 失敗を確かめる**

Run: `pnpm vitest run tests/scripts tests/lib/mcp/descriptions.test.ts`
Expected: FAIL

- [ ] **Step 3: 実装する**

- `deploy-settings.example.json`に`"semanticSearch": false`。
- `SEARCH_DESCRIPTION`の`` `query` keyword-searches name, description and body. ``の直後に` Full sentences and paraphrases also work.`を足す。
- READMEの本番設定の節に、`semanticSearch`の意味、有効・無効の切り替え(値を変えてdeploy)、ローカルでは常に無効であること、本文をWorkers AIへ送ること、無料枠を超えると語の検索だけになることを書く。
- AGENTS.mdの意味検索の行を、設計書とこの計画の場所、`CURRENT_VERSION`を上げない理由、commitする設定に`ai`を書かないこと、logの制限に書き換える。

- [ ] **Step 4: 成功を確かめる**

Run: `pnpm test && pnpm lint && pnpm typecheck && pnpm --dir cloudflare build`
Expected: PASS

- [ ] **Step 5: commit** `feat: deployの設定で意味検索を有効にできるようにする`

---

### Task 6: 検索の品質を測るscript

**Files:**
- Create: `scripts/search-eval/source-worker.ts`、`scripts/search-eval/prepare.ts`、`scripts/search-eval/evaluate.ts`、`scripts/search-eval/score.ts`、`scripts/search-eval/README.md`、`tests/scripts/search-eval.test.ts`

**Interfaces:**
- Consumes: `WorkersAiEmbedder`(Task 4)、`embeddingInput`、`saveEmbedding`、`service['lexicalRows']`(TypeScriptのprivateを`[]`で読む。変更前の検索と同じ結果)、`openMemoryService`と`localServiceEnv`(test用の部品)
- Produces:
  - 質問の形: `{ k: 'para' | 'kw' | 'en' | 'word' | 'none'; s: 'tune' | 'hold' | 'new'; q: string; a: string[]; e?: string[] }`(今の非公開fileと同じ。`e`は`query_entities`)
  - `score(questions: Question[], results: string[][], set: Question['s']): { hit5: number; answerable: number; word: number; noAnswerAverage: number }`
  - `gate(scores: Record<'current' | 'fallback' | 'semantic', Record<'hold' | 'new', Score>>): { name: string; ok: boolean }[]`
  - `assertPrivateDirectory(directory: string, repositoryRoot: string): void`

- [ ] **Step 1: 失敗するtestを書く**

`tests/scripts/search-eval.test.ts`(質問は作り物を使う):
- `'上位5件に正解があれば数え、答えのない質問は返った件数の平均にする'`。
- `'有効にする条件を判定する'`: `hold`の差が15で合格・14で不合格、`word`が1減ると不合格、`new`が同数だと不合格、`fallback`が`current`より減ると不合格、答えのない質問の平均が12以下で合格・12を超えると不合格(設計書の「平均9件を大きく超える」を12とする)。
- `'リポジトリの中のdirectoryを拒否する'`: rootと、その下と、rootの下を指すsymlink。

- [ ] **Step 2: 失敗を確かめる**

Run: `pnpm vitest run tests/scripts/search-eval.test.ts`
Expected: FAIL

- [ ] **Step 3: 実装する**

- `source-worker.ts`: `GET /list?prefix=`・`GET /get?key=`(R2の読み取りだけ)・`POST /embed`(`{ texts }`を8件ずつ`WorkersAiEmbedder`へ)。書き込みのrouteを作らない。wranglerの設定は非公開directoryに置き、bucket名を書く。READMEには`<bucket>`とだけ書く。
- `prepare.ts <dir>`: `127.0.0.1`のWorkerから写しを取り、有効な記憶を`memories.json`、記憶と質問のベクトルを`vectors.json`へ書く(file modeは`600`)。
- `evaluate.ts <dir>`: 写しをtest用のDBへ入れて`updated_at`を戻し、`current`(`lexicalRows`)・`fallback`(`searchAssociative`、ベクトルなし)・`semantic`(`searchAssociative`、ベクトルあり)を測る。出力は点数と条件の合否だけとし、質問と記憶名を出さない。
- READMEに、許可を得ること、作業directory、起動と停止、写し・ベクトルを最後に消すことを書く。

- [ ] **Step 4: 成功を確かめる**

Run: `pnpm test && pnpm lint && pnpm typecheck`
Expected: PASS。作り物の記憶3件・質問3件・手で書いた`vectors.json`を一時directoryに置き、`pnpm tsx --tsconfig tsconfig.json scripts/search-eval/evaluate.ts <dir> </dev/null`が点数を表示して終わる。

- [ ] **Step 5: commit** `feat: 検索の品質を測るscriptを追加`

---

## 全体の確認

- [ ] 次をすべて実行し、結果を記録する。Expected: すべて成功。

```bash
pnpm test && pnpm lint && pnpm typecheck
pnpm --dir cloudflare test && pnpm --dir cloudflare typecheck && pnpm --dir cloudflare build
pnpm --dir functions test && pnpm --dir functions build
git diff --check origin/develop...HEAD
```

- [ ] ローカルsmoke: `pnpm --dir cloudflare dev`と`cloudflare/README.md`の手順で`scripts/cloud-run-smoke.ts`を実行する。Expected: 全手順が成功し、起動時のbinding一覧に`AI`がない。
- [ ] `git grep -nE 'workers\.dev|@okakam'`の、このブランチで増えた行に実在の識別子がない。

## 実装後の手順(それぞれユーザーの許可を得てから行う)

1. **品質の測定。** 新しい質問を20問以上(`s: 'new'`、うち5問以上は`e`つき)、結果を見る前に作り、sha256を控える。本番のR2から写しを作り(読み取りだけ)、`evaluate.ts`で条件を判定する。終わったら写しとベクトルを消し、点数だけを設計書2.2節の後ろに書く。条件を満たさなければ、`tune`の質問だけで足切りを調整し、`hold`と`new`で測り直す。2回目も満たさなければ、有効にせずユーザーに報告する。
2. **pushとPR**(`develop`へ)、merge、`develop`→`main`のPRとmerge。
3. **無効のままdeploy**(`semanticSearch: false`)。語の検索・保存・画面の検索が動くことと、検索の時間の中央値を記録する。
4. **有効にしてdeploy**(`true`)。`wrangler tail`で、alarmのエラー、CPU時間、検索の時間を見る。最初の検索から数分後に、言い換えの質問で記憶が見つかることを確かめる。`tail`の出力は`cloudflare/.deploy/`の外へ置かない。
5. **1日後に**Neuronsの消費が1日10,000に収まることを、Cloudflareの画面で確かめる。
6. 検索の中央値が3.より1秒以上遅い、又はalarmのエラーが続くなら、`false`に戻してdeployする。結果は`docs/cloudflare-poc-results.md`に記録し、設計書とAGENTS.mdの状態を直す。
