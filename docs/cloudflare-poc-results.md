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

| 項目 | 根拠 | 判定 |
|---|---|---|
| データ規模 | 1章。R2・DO・D1とも無料枠の0.1%未満 | 合格 |
| bundle size | 2章。非圧縮1.43MiB / 上限64MiB | 合格 |
| CPU時間 | 4章。定常1〜3ms、新しいisolateの初回だけ9〜11ms | 合格(注意あり。Phase 2で17 toolsにして再計測する) |
| FTS5 trigram | `cloudflare/test/project-store.test.ts`。日本語3文字以上の語・AND検索・2文字語で空結果・contentless_deleteを確認 | 合格 |
| MCP stateless通信 | `cloudflare/test/mcp.test.ts`とdeploy後の実測。`nodejs_compat`なしで動く | 合格 |
| Firebase ID token検証 | `cloudflare/test/firebase-token.test.ts`。別`aud`、期限切れ、`email_verified=false`、domain偽装を拒否 | 合格 |

結論: 不合格の項目はない。設計書5.2の第一案(WorkerでMCPを処理する)のままPhase 1へ進む。

追記(2026-12-20、Phase 1): PoCのコードは`nodejs_compat`なしで動いたが、Phase 1で共有した`src/lib`が`node:crypto`(`createHash`等)を使うため、`wrangler.jsonc`で`nodejs_compat`を有効にした。dry-runのbundleは非圧縮2,534KiB / gzip 428KiBで、上限(非圧縮64MiB)に十分収まる。

## 6. 無料枠の上限値の確認

確認日: 2026-11-28。Workers Free planの値。

| 製品 | 項目 | 上限 | 出典 |
|---|---|---|---|
| Workers | リクエスト | 10万/日(00:00 UTCにリセット。超過はError 1027) | [limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Workers | CPU時間 | 10ms/invocation | 同上 |
| Workers | メモリ | 128MB/isolate | 同上 |
| Workers | subrequest | 50/invocation(Cloudflare内部サービス宛は1,000) | 同上 |
| Workers | script size | 非圧縮64MiB | 同上 |
| Workers | 起動時間 | 1秒 | 同上 |
| Workers | Cron Triggers | 5/account | 同上 |
| Workers | Static Assets | 1 versionあたり20,000 files、1 file 25MiB | 同上 |
| Workers | Workers Logs | 20万events/日、保存3日 | [pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| Durable Objects | リクエスト | 10万/日 | 同上 |
| Durable Objects | duration | 13,000 GB-s/日 | 同上 |
| Durable Objects | SQL rows read / written | 500万/日 / 10万/日(deleteも書き込みに数える) | 同上 |
| Durable Objects | storage | account合計5GB。1 objectあたりはFreeで1GB(limitsページの表は10GBだがFAQはFree 1GBと記載。低い方を採る) | [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| D1 | rows read / written | 500万/日 / 10万/日 | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| D1 | storage | account合計5GB、1 database 500MB、10 databases | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| D1 | 1 invocationあたりのquery数 | 50 | 同上 |
| D1 | query結果サイズ | 50MB(2026-11-04から適用) | 同上 |
| R2 | storage | 10GB-month/月(Standardのみ) | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |
| R2 | Class A / Class B操作 | 100万/月 / 1,000万/月 | 同上 |
| R2 | egress | 無料 | 同上 |

設計書3章の想定との差分:

- script sizeは「圧縮後3MB」から「非圧縮64MiB」へ緩和された。
- DOの1 objectあたりのstorageはFreeで1GB。projectごとに1 DOとする設計で、現行の最大projectはmetadataとindexで数MB程度のため問題ない。
- Workers Logsの課金は2026-12-01からCloudflare Observabilityの料金体系へ移る(pricingページの告知)。Free planは課金されないが、上限の20万events/日は、Phase 2以降で`observability`の設定とsampling率を決めるときに確認する。
- R2を有効にするために支払い方法の登録が必要かは、pricingページに記載がなかった。Phase 1でR2 bucketを作るときに確認する。

## 7. Phase 2計測(17 tools、2026-12-20)

### 7.1 方法

- deployせず、`wrangler dev`(wrangler 4.168、ローカルworkerd)で計測した。計測用のentryはリポジトリに置かず、作業用ディレクトリで本物のWorker(`cloudflare/src/index.ts`)を包んだ。
  - entryはrequestの開始から応答までのwall時間を`performance.now()`で測る。ローカルのworkerdでは`performance.now()`が進む(本番は同期実行中に止まるので、この方法は使えない)。分解能は1msである。
  - D1の文の実行とDO stubのmethod呼び出しについて、呼び出しから完了までの区間を記録する。区間の和集合をI/O待ちとしてwallから引き、WorkerのCPU時間とみなした。DOの処理は、ローカルでは同じprocessで動くが、待ち時間側に入るので含まれない。本番でもDOのCPU時間はWorkerの10msに数えない。
  - 結果は`Server-Timing` headerで返した。
- データはローカルD1にuser・project・PATを1件ずつ置き、projectにはMCP経由で記憶を100件(`remember_project_fact`、本文約200文字、entity 2件)保存した。
- 「初回」は、`wrangler dev`を起動し直した直後(新しいisolate)の最初のrequestである。起動し直しは種別ごとに5回行い、それぞれ初回のあと同じrequestを20回続けた(後続はn=100)。
- 種別は`initialize`、`tools/list`、`tools/call search_memories`(`query: "長期記憶"`、`query_entities: ["デプロイ"]`、`__shared__`込み)の3つ。いずれもPATで認証した。

### 7.2 結果

| 種別 | 初回CPU 中央値 / 最大 | 後続CPU 中央値 / 最大 | 後続wall 中央値 | D1・DO呼び出し / request |
|---|---|---|---|---|
| `initialize` | 21 ms / 23 ms | 3 ms / 5 ms | 5 ms | 3(D1: PAT参照・最終利用更新・connect記録) |
| `tools/list` | 34 ms / 34 ms | 3 ms / 4 ms | 5.5 ms | 2(D1: PAT参照・最終利用更新) |
| `search_memories` | 28 ms / 29 ms | 3 ms / 5 ms | 46 ms | 9(内訳はコードからの推定でD1 5、DO 4) |

比較のため、条件を変えて同じ方法で測った(起動し直しは各3回、後続はn=60)。

| 条件 | `tools/list`初回CPU | `tools/list`後続CPU 中央値 / 最大 | 備考 |
|---|---|---|---|
| tool定義のcacheなし(`cacheToolList`を外す) | 33 ms | 5 ms / 8 ms | requestごとに17 toolsのzod→JSON Schema変換をやり直す |
| cacheあり(採用した実装) | 34 ms | 3 ms / 4 ms | 上の表 |
| cacheあり+起動時(global scope)に変換を済ませる(実験のみ) | 16 ms | 3 ms / 5 ms | `initialize`初回15 ms、`search_memories`初回21 ms |
| PoC(`3c9bba1`、1 tool、認証なし)の較正 | 20 ms | 2 ms / 4 ms | 本番の`wrangler tail`では初回9〜11 ms、後続1〜3 ms(4章) |

- isolate単位のcacheは、後続の`tools/list`を5 msから3 msへ下げた。ただし初回は変わらない。cacheは最初のrequestで作るからである。
- 新しいisolateの初回は、ローカルで21〜34 msだった。どの種別でも10 msを恒常的に超えている。
- PoCのコードは、ローカルで初回20 ms、本番で9〜11 msだった。ローカルは本番のおよそ2倍になる(ローカルはminifyなし、source map・inspectorあり、CPUも異なる)。これで換算すると、本番の初回は次の見込みである。
  - `initialize`: 約10 ms
  - `tools/list`: 約17 ms
  - `search_memories`: 約14 ms
- 換算は推定にすぎない。本番の値は、Phase 4でdeployした後に`wrangler tail`の`cpuTime`で確かめる。
- 定常状態(後続)は、どの種別も中央値3 ms・最大5 msで、10 msに十分収まる。

### 7.3 subrequest数(`cloudflare/test/mcp.test.ts`で固定)

| tool | D1 | DO | 備考 |
|---|---|---|---|
| `list_projects`(PAT) | 4 | 0 | PAT参照・最終利用更新・membership一覧・telemetry 1行 |
| `maintenance_list_projects` | 2 | 2N+1 | Nはproject数。projectごとに`stats`と`getSettings`、`__shared__`の`stats`が1回 |

- `maintenance_list_projects`は、projectが増えるとDO呼び出しが線形に増える。DO呼び出しがsubrequest上限のどちらに数えられるかは、まだ確かめていない。上限は50/invocationで、Cloudflare内部サービス宛は1,000である。50で見積もると、DO呼び出しだけでproject 25個(2×25+1=51)で上限を超える。現行のproject数(数個)では問題ない。
- telemetryの書き込み(D1 1文/tool call)は`ctx.waitUntil`で応答の後に行うが、同じinvocationのD1 query数に数える。

### 7.4 判定(ユーザーの判断待ち)

初回が10 msを恒常的に超えるため、設計書5.2に従って次の選択肢を記録し、ユーザーの判断を仰ぐ。実装は第一案(WorkerでMCPを処理し、tool定義をisolate単位でcacheする)のまま切り替えていない。

1. **第一案のまま本番で確かめる。** Phase 4のdeploy後に`wrangler tail`で初回の`cpuTime`を測る。超過が初回だけで、Error 1102(CPU上限超過)が実害にならなければ維持する。
2. **起動時の変換を加える。** tool定義のJSON Schema変換をglobal scopeで済ませる。起動時間(上限1秒)へ移すだけなので、変更は小さい。ローカルでは初回が約半分(34→16 ms)になった。本番換算は約8 msで、10 msに収まる見込みがある。
3. **設計書5.2の代替案を採る。** MCP JSON-RPCの処理を`McpRouter` DO(principalごとに`idFromName`)へ移す。DOには10 msの制限がない。1 MCP呼び出しあたりのDO requestは最大2回になる。

## 8. Phase 2のローカルsmokeとbundle size(2026-12-20)

### 8.1 ローカルsmoke

deployせず、`wrangler dev`(wrangler 4.168、ローカルのD1・R2・DO)で、Cloud Runのsmoke(`scripts/cloud-run-smoke.ts`)を変更せずに実行した。手順は`cloudflare/README.md`にある。

1. `cloudflare/.dev.vars.example`から`.dev.vars`を作り、`LTM_MAINTENANCE_TOKEN`と`LTM_AUTO_MAINTENANCE_TOKEN`にローカルで生成した乱数を入れた。`MCP_OAUTH_ENABLED=0`、Firebaseの値は空のままにした(smokeはPATで認証する)。
2. ローカルのstateを空にしてから`pnpm --dir cloudflare dev`を起動した。
3. `node cloudflare/scripts/dev-bootstrap.mjs`を実行した。結果は次のとおり。
   - D1 migration(0001・0002)を適用した。
   - smoke用userとweb session(hashだけ)をD1へ入れた。
   - `POST /api/projects` 201、`GET /api/projects/smoke/maintenance` 200、`PATCH /api/projects/smoke/maintenance` 200(自動棚卸しを有効化)、`POST /api/auth/tokens` 201、`DELETE /api/auth/session` 204。
   - 2回目の実行では`POST /api/projects`が409になり、設定は有効のまま変えずに、新しいPATを作って終わった。
   - 実行後、D1の`web_sessions`の行はすべて失効済みだった。
4. `CLOUD_RUN_URL=http://localhost:8787 LTM_MCP_TOKEN=<PAT> LTM_SMOKE_PROJECT_ID=smoke LTM_AUTO_MAINTENANCE_TOKEN=<.dev.varsの値> pnpm dlx tsx scripts/cloud-run-smoke.ts`を実行した。

結果: **`Cloud Run smoke: PASS`**(exit 0)。smokeが呼んだのは`GET /api/health`と`POST /api/mcp` 16回で、すべて200だった。各段階の結果は次のとおり。

| 段階 | 結果 |
|---|---|
| `initialize`(PAT) | PASS |
| `tools/list`(17 tools) | PASS |
| `setup_client_environment`(`client: "codex"`、asset hash・config version) | PASS |
| 自動棚卸しcredentialでの`tools/list`(3 tools) | PASS |
| `maintenance_list_projects` | PASS(`smoke`が`settings_version: 1`で含まれることを別途確認) |
| `list_projects`(`smoke`を含む) | PASS |
| `remember_reference` → `get_memory` → `update_memory`(body・tags) | PASS |
| 2件目の`remember_reference` → `link_memories` → `get_memory`(link確認) | PASS |
| `reindex` → `search_memories`(日本語「更新確認」) | PASS |
| `forget_memory` 2件(後片付け) | PASS |

- smokeの`remember_reference`はURL出典を付けず、`update_memory`はbodyも変える。計測時点の不具合(URL出典を持つ記憶をbodyを変えずに書き直すとYAMLException、設計書9章。その後修正済み)には当たらない。
- telemetry: D1の`telemetry_events`に、`connect` 1件と、smokeの各tool callが`ok=1`で記録された。
- 認証の境界も手で確かめた。Bearerなしの`tools/list`は401、`/api/mcp?project_id=…`は400、`Origin`なしの`POST /api/projects`は403だった。
- 応答時間(wall、ローカル): `/api/health`とweb APIは20〜196 ms、MCPは33〜215 msだった。CPU時間の計測は7章による。

### 8.2 bundle size

`pnpm --dir cloudflare build`(`wrangler deploy --dry-run --outdir dist`)と`cloudflare/scripts/measure-bundle.mjs`で計測した。

| 項目 | Phase 0(PoC) | Phase 2 |
|---|---|---|
| `wrangler deploy`表示 | 1464.86 KiB / gzip 252.27 KiB | 2125.93 KiB / gzip 392.64 KiB |
| 非圧縮 | 1,500,017 bytes | 2,170,706 bytes(約2.07MiB) |
| gzip(level 9) | 256,536 bytes | 398,124 bytes |
| 上限(非圧縮64MiB)に対する比率 | 約2.2% | 約3.2% |

判定: **合格**。旧Free上限(圧縮後3MB)で見ても約13%である。
