# Cloudflare移行 PoC結果

- 設計書: `docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`
- 計画: `docs/superpowers/plans/2026-11-28-cloudflare-poc.md`
- このリポジトリはpublicのため、project ID、UID、email、memory name、本文、Worker URL、トークンは書かない。

## 1. データ規模

計測日: 2026-11-28。`scripts/cloudflare/measure-production-data.ts`を、ユーザーのapplication-default credentialで読み取り専用に実行した(サービスアカウント鍵は使っていない)。

| 項目 | 合計 | project別の最大 |
|---|---|---|
| project数(`__shared__`を含む) | 4 | - |
| memories | 72 | 28 |
| tombstones | 69 | - |
| revisions | 0 | - |
| Markdown object数 | 72 | - |
| Markdown合計サイズ | 116,601 bytes(約114KiB) | 44,309 bytes |
| telemetryEvents | 326 | - |
| mcpTokens(PAT) | 7 | - |
| members | 4 | - |

無料枠に対する比率:

- R2(10GB): Markdown本文は約0.001%。
- DO storage(合計5GB): DOに置くのはmetadata・index・FTSだけで、本文の正本はR2にある。72件分のmetadata・indexは高々数MBで、0.1%未満と見積もる。
- D1書き込み(10万行/日): 移行時に投入する行数は、telemetry 326行、PAT 7行、membership 4行などで、合計1,000行未満である。telemetryは1日で投入できる(数日に分ける必要はない)。

判定: **合格**(R2・DO・D1の各無料枠の50%未満という基準を大きく下回る)。

## 2. bundle size

計測日: 2026-11-28。`pnpm build`(`wrangler deploy --dry-run --outdir dist`)の出力を`cloudflare/scripts/measure-bundle.mjs`で計測した。

| 項目 | 値 |
|---|---|
| 非圧縮 | 1,500,017 bytes(約1.43MiB) |
| gzip(level 9) | 256,536 bytes |
| `wrangler deploy`表示 | 1464.86 KiB / gzip 252.27 KiB |
| Worker Startup Time(`wrangler deploy`表示) | 50 ms |
| 上限 | 全プラン非圧縮64MiB(2026-09-04のchangelogで、Freeの圧縮後3MB制限は廃止) |
| 上限に対する比率 | 約2.2% |

判定: **合格**。旧Free上限(圧縮後3MB)で見ても約8.6%であり、MCP SDK・zod・Hono・joseを含めて余裕がある。

出典: <https://developers.cloudflare.com/changelog/post/2026-09-04-increased-worker-size-limit/>、<https://developers.cloudflare.com/workers/platform/limits/>

## 3. FTS5 trigram / MCP通信 / ID token検証

Task 3〜5の単体テスト(`cloudflare/test/`)で確認済み。判定は5章にまとめる。

## 4. CPU時間

計測日: 2026-11-28。Workers Free planのアカウントに`ltm-poc`を`ALLOW_POC_SEED=1`でdeployし、100件をseedした。`wrangler tail --format json`のイベントに含まれる`cpuTime`(ms)を、request種別ごとに読んだ。MCPは種別ごとにtailを分け、400ms間隔で20回送った(tailはイベントを間引くため、実際に取得できたのは11〜13件)。

| 種別 | 取得件数 | CPU p50 | CPU 最大 | 備考 |
|---|---|---|---|---|
| `GET /api/health` | 21 | 0 ms | 1 ms | |
| MCP `initialize` | 13 | 1 ms | 9 ms | 最大値は最初のrequest |
| MCP `tools/list` | 13 | 2 ms | 11 ms | 最大値は最初のrequest |
| MCP `tools/call poc_search`(Worker) | 11 | 2 ms | 5 ms | 最大値は最初のrequest |
| `ProjectStore.search`(DO) | 13 | 0 ms | 2 ms | wall p50 12 ms |
| `ProjectStore.putDoc`(DO) | 11 | 0 ms | 0 ms | |
| `POST /api/poc/seed`(100件、PoC限定) | 1 | 21 ms | 21 ms | 本番には存在しないroute。outcomeは`ok` |

時系列で並べると、最大値はすべて新しいisolateでの最初のrequestで出ていた(例: `tools/list`は`11 2 2 2 2 2 1 1 2 1 2 1 1`)。2回目以降は1〜3msで安定している。

クライアント側の所要時間(`cloudflare/scripts/load-poc.mjs`、各50回): health p50 29ms、initialize p50 16ms、tools/list p50 16ms、tools/call p50 29ms / p99 36ms。

判定: **合格(注意あり)**。定常状態は10msに対して十分小さい。ただし初回requestは9〜11msで上限付近になる。Phase 2で次を行う。

- `McpServer`の構築とtool定義(zod→JSON Schema変換)をrequestごとではなくisolate単位でcacheし、初回のコストを下げる。17 toolsに増えた状態で再計測する。
- 17 toolsで初回が恒常的に10msを超える場合は、設計書5.2の代替案(MCP処理を`McpRouter` DOへ移す)を採用する。
- 多数の書き込みを1 requestでWorkerからループする処理(seed相当)は作らず、DO内でまとめて行う。

## 5. 判定

未記入(Task 7)。

## 6. 無料枠の上限値の確認

未記入(Task 7)。
