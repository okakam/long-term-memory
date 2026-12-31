# 検索の品質の測定

意味検索を本番で有効にしてよいかを、本番の記憶の写しで測る。条件は[設計書](../../docs/superpowers/specs/2026-12-31-semantic-search-design.md)の6.2節、判定は`score.ts`の`gate`にある。

**本番のデータを読み、記憶の本文をWorkers AIへ送る。始める前に、毎回ユーザーの許可を得る。** 質問・正解の記憶名・写し・ベクトル・bucket名・project IDは、このpublicリポジトリに入れない。

| file | 役割 |
|---|---|
| `source-worker.ts` | 本番のR2を読み、ベクトルを作るWorker。手元の`wrangler dev`だけで動かす。R2へ書き込まない |
| `prepare.ts` | 写し(`memories.json`)とベクトル(`vectors.json`)を作業directoryに作る |
| `evaluate.ts` | 今の検索・AIなしの検索・意味検索の点数と、条件の合否を出す。質問の文か順序が`prepare.ts`のあとに変わっていれば止まる |

## 手順

1. リポジトリの外に、自分だけが読める作業directoryを作る(`mkdir -m 700 <作業directory>`)。
2. `questions.json`を置く。形は`score.ts`の`Question`の配列である。実装後に足す質問(`"s": "new"`)は20問以上、うち5問以上は`e`(`query_entities`)つきにする。結果を見る前に作り、`sha256sum`の値を控える。
3. 作業directoryに`wrangler.json`を置く。

   ```json
   {
     "name": "search-eval",
     "main": "<リポジトリの絶対path>/scripts/search-eval/source-worker.ts",
     "compatibility_date": "<cloudflare/wrangler.jsoncと同じ日付>",
     "compatibility_flags": ["nodejs_compat"],
     "ai": { "binding": "AI", "remote": true },
     "r2_buckets": [{ "binding": "MARKDOWN", "bucket_name": "<bucket>", "remote": true }]
   }
   ```

4. リポジトリのrootで、別のterminalから起動する。`127.0.0.1`以外で待ち受けない。

   ```bash
   pnpm --dir cloudflare exec wrangler dev --config <作業directory>/wrangler.json --ip 127.0.0.1 --port 8791
   ```

5. 写しを作り、終わったら4.を止める。

   ```bash
   pnpm tsx --tsconfig tsconfig.json scripts/search-eval/prepare.ts <作業directory> <project ID>
   ```

6. 測る。外部へは送信しない。

   ```bash
   pnpm tsx --tsconfig tsconfig.json scripts/search-eval/evaluate.ts <作業directory>
   ```

7. 作業directoryの`memories.json`・`vectors.json`・`.wrangler/`を消す。質問は次の測定で使うので残してよい。記録するのは点数だけにする。

条件を満たさないときは、`tune`の質問だけを見て足切り(`src/lib/memory/cloud-service.ts`の`SEMANTIC_THRESHOLD`)を調整し、`hold`と`new`で測り直す。
