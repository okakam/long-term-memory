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

- `maintenance_list_projects`は、projectが増えるとDO呼び出しが線形に増える。DO呼び出しがsubrequest上限のどちらに数えられるかは、この時点では確かめていなかった(10.4節で確認)。上限は50/invocationで、Cloudflare内部サービス宛は1,000である。50で見積もると、DO呼び出しだけでproject 25個(2×25+1=51)で上限を超える。現行のproject数(数個)では問題ない。
- telemetryの書き込み(D1 1文/tool call)は`ctx.waitUntil`で応答の後に行うが、同じinvocationのD1 query数に数える。

### 7.4 判定(2026-12-30に解消。10.2節)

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

## 9. Phase 3のローカル全画面確認(2026-12-29)

**Phase 3は完了した。** 実在するFirebaseアカウントでのGoogleログインとログアウトを、2026-12-29にユーザーが確かめた(9.5)。見つけた不具合は別のPRで直した(9.3)。Email/Passwordのログインは未確認である(9.5)。

### 9.1 方法

- deployせず、`wrangler dev`(wrangler 4.168、ローカルのD1・R2・DO)を、空のstate(`--persist-to`)で起動した。Firebaseの値は空のままにした。
- browserはPlaywright 1.56.1のheadless Chromium 141で、1280pxと390pxの幅を使った。`dev-bootstrap.mjs --web-session`の値を`ltm_session` cookie(`Secure`・`HttpOnly`)として入れた。Chromiumは`http://localhost`へも`Secure` cookieを送るので、Workerのcookie設定は変えていない。
- データはMCPの`remember_project_fact`・`remember_feedback`で入れた4件(link・entities・triples・`supersedes`を持つ)を基本にし、削除・復元の確認用の記憶を足した。member外のprojectとOAuth接続は、ローカルD1へ直接入れた(OAuthはローカルでは無効である)。
- `dev-bootstrap.mjs`は、引数なしのPATで`scripts/cloud-run-smoke.ts`が`PASS`し、`--web-session`の値をcookieにした`GET /api/auth/me`が200になった。
- この環境には日本語fontがなく、screenshotの日本語は表示できない。文言はDOMの文字列で確かめた。日本語の見た目は未確認である。

### 9.2 画面ごとの結果

次の条件は、表の全画面を両方の幅で開いて確かめた。

- 直接URLを開いた表示と、再読み込み後の表示が一致する: 合格。
- CSP違反: 最初は**全画面で`script-src eval`が1件**出た。zodが`new Function`を試すためである。`z.config({ jitless: true })`に当たる設定をSPAの起動時に行うように直し(`cloudflare/web/src/zod-jitless.ts`)、再確認で0件になった。
- page errorと外部originへの通信: 0件。
- console error: アプリが出すものは0件。ただしChromiumの`Failed to load resource`は出る。全画面の`GET /api/auth/config`の503(Firebaseの値が空のため)と、403・404・401を期待する画面の読み取りAPIである。Firebaseを設定した状態の結果は9.5にある。

| 画面 | 確かめた操作 | 1280px | 390px |
|---|---|---|---|
| `/` | projectへ移動、戻る・進む | 合格 | 合格 |
| `/search` | 日本語で検索し、詳細へ移動 | 合格 | 合格(結果の表が12pxはみ出す) |
| `/p/smoke` | 種別link | 合格 | 合格 |
| `/p/smoke/memories` | type・tagの絞り込み、削除 | 合格 | 操作は合格。表がはみ出す |
| `/p/smoke/memories/:name` | Markdown、置き換え先、link、本文中のHTMLを実行しない | 合格 | 操作は合格。長いcode blockではみ出す |
| `/p/smoke/memories/:name/edit` | 保存、保存失敗の表示、Cancel、削除、別の記憶への切り替え | 操作は合格。**表示崩れ**(9.3) | 操作は合格。長いcode blockではみ出す |
| `/p/smoke/graph` | 表示切替、tag、focus | 合格 | 合格 |
| 同上 | ダブルクリックで詳細へ移動 | **不合格**(9.3) | **不合格**(9.3) |
| `/projects` | project作成・選択、member表示・追加・role変更・削除、棚卸し設定の保存、履歴と復元 | 合格 | 合格 |
| `/dashboard` | 7・30・90日、project絞り込み | 合格 | 合格 |
| `/settings/tokens` | PATの作成、失効、OAuth接続の表示と失効 | 条件つき合格(9.4) | 条件つき合格(9.4) |
| 不正なURL、不正なslug、member外・存在しないproject、ない記憶 | Task 5の表示(member外と存在しないprojectは同じ文言) | 合格 | 合格 |
| 未ログイン、使用中のsession失効 | `/sign-in`へ移る。`/sign-in`・`/sign-up`のformを表示する | 合格 | 合格(失効は1280pxだけ) |
| 読み取りの500・通信断 | ログインへ移らず、再試行で回復する | 合格 | 合格 |

- 復元の確認用のarchiveは、ローカルのMCPの`maintenance_apply`(`supersedes`指定による置き換え)で作った。
- 一覧・検索・編集の横はみ出しは、Next.jsと共有するCSS(`src/app/globals.css`)とcomponentによる。Next.jsでも同じだった(9.3)。画面デザインの変更はPhase 3の対象外なので、別のPRで直した(9.3)。

### 9.3 見つけた不具合と修正

どれもNext.jsと共有するcomponent・CSSにあり、Phase 3では直さなかった。ユーザーの判断を受け、2026-12-29に別のbugfix PRで直した。9.2の表は修正前の結果である。

修正の前後に、`next dev`(local mode)と`wrangler dev`の両方を1280px・390pxのChromiumで測った。修正前は1・2・4・5がNext.jsでも再現し、修正後はどれも再現しなかった。

| 不具合 | 原因 | 修正 |
|---|---|---|
| 1. graphのダブルクリックで詳細へ移動しない | dragを無効にしたnodeには`nopan` classが付かず、React Flowのダブルクリックzoomがeventを止める。390pxでは、1回目のクリックで現れる「Clear focus」がtoolbarを折り返し、graphが下がって2回目がnodeを外れる | `zoomOnDoubleClick={false}`を付け、「Clear focus」は常に表示してfocusがないとき無効にする |
| 2. 編集画面の入力欄が約80pxまで縮む | `.editor-grid`の`1fr`の列は、中身の最小幅より縮まない | 列を`minmax(0, 1fr)`にする |
| 3. 失効したOAuth接続が、再読み込みすると有効に見える | 一覧APIは`revoked_at`の入った接続も返し、画面が区別しない | `OAuthGrantSettings`が失効済みの接続を表示しない(APIの応答は変えない) |
| 4. graphの凡例がzoom操作buttonに重なる | どちらも左下にある | 凡例を右下へ移す |
| 5. 390pxで横にはみ出す | 表と、詳細画面の`pre`にscrollの指定がない | 記憶一覧と検索結果の表を`.table-scroll`で囲み、`pre`は中だけをscrollする。長いURLなどは`main`の`overflow-wrap`で折り返す |

- 5のうち検索結果の表は、このときのデータでは修正前もはみ出さなかった。9.2の12pxは再現していないので、修正は表を囲むことのtestだけで確かめた。
- 3はcomponentのtestで確かめた。ブラウザでの失効後の再読み込みは、修正後には確かめていない。
- graphの背景のダブルクリックでは拡大しなくなった。拡大はwheel・pinch・zoom buttonで行う。

### 9.4 `/settings/tokens`の条件

- PATを失効させるbuttonは、画面にない(`PatTokenSettings`。Cloud Runと同じ)。`DELETE /api/auth/tokens?token_id=`で失効させ、画面に「(失効)」と出ること、そのPATが401になることを確かめた。
- OAuth接続はD1へ直接入れた行で、表示と失効を確かめた(失効後の再表示の不具合は9.3の3で直した)。

### 9.5 Firebaseでのログイン確認

2026-12-29に、本番と同じFirebase projectの設定(公開値)を`cloudflare/.dev.vars`へ入れ、`wrangler dev`で確かめた。操作とConsoleの確認はユーザーが行い、応答はサーバーのログとローカルD1で照合した。

| 確認 | 結果 |
|---|---|
| Google popupでログイン | 合格。`POST /api/auth/session`が204で、project一覧が表示された |
| Dashboardでの再読み込み | 合格。ログインしたまま(`GET /api/auth/me`が200) |
| ログアウト | 合格。`DELETE /api/auth/session`が204になり、以後の`/api/auth/me`は401。D1のsessionも失効した |
| console errorとCSP違反 | 0件(ユーザーの確認)。対象はログイン、project一覧、Dashboard、ログアウト |

確かめていないこと:

- Email/Passwordのログイン。`/sign-up`での実際の登録も、本番のFirebaseにアカウントができるので行っていない。
- `/sign-up`で登録した直後のログイン。Workerはメール確認済みのID tokenだけを受け付け、画面には確認メールを送る機能がないので、失敗するはずである(コードを読んだ判断)。
- 上の表にない画面の、Firebaseを設定した状態でのconsole。Firebaseなしの状態では9.2で確かめた。

手順は`cloudflare/README.md`の「Firebaseでのログイン」にある。

### 9.6 `_headers`

`curl -sI`で、`/`と`/p/smoke/memories`のHTML応答(どちらも200)に次が付くことを確かめた。

- `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `X-Frame-Options: DENY`
- `Content-Security-Policy`(`cloudflare/web/public/_headers`の値と同じ)

`/assets/*`のJSには、これらに加えて`Cache-Control: public, max-age=31536000, immutable`が付く。HTMLは`public, max-age=0, must-revalidate`である。

2026-12-30に、`/assets/*`はWorkerを通す形へ変えた。`Cache-Control`は`_headers`ではなく`cloudflare/src/routes/assets.ts`が付け、存在しないfileは404(`no-store`)になる。実在するJS・存在しないJS・`/p/x/memories`の3つを`curl -sI`で確かめた。

### 9.7 読み取りAPIの応答時間(ローカル)

`wrangler dev`で測ったwall時間で、本番の値ではない。CPU時間は分けて測っていない。同じrequestを21回送り、初回と、残り20回の中央値・最大を示す。

| API | データ | 初回 | 中央値 | 最大 |
|---|---|---|---|---|
| `GET /api/views/projects/:id/memories` | 記憶2,500件(応答は約46万文字) | 1,515 ms | 1,382 ms | 1,441 ms |
| `GET /api/views/dashboard`(30日) | 呼び出し5,038件 | 85 ms | 70 ms | 81 ms |
| `GET /api/views/dashboard?days=7` | 呼び出し3,167件 | 52 ms | 52 ms | 68 ms |

- 一覧は、時間のほぼすべてがDOの呼び出しだった。当初は記憶ごとの追加の問い合わせ(約4,200回)が原因と考えたが、2026-12-30に測り直したところ、主因は置き換え済みの対応表(`supersededByMap`)だった。SQLiteのplannerが記憶同士を総当たりし(2,500件で約625万組)、置き換えが0件でも約1.7秒かかっていた。全文検索も同じ対応表を読む。
- 新しく作った同じ2,500件(応答は約54万文字)で、変更前後を測った。応答の内容は4通りとも一致した。

| 実装 | 初回 | 中央値 | 最大 |
|---|---|---|---|
| 変更前 | 2,328 ms | 2,155 ms | 2,186 ms |
| tags・linksのまとめ読みだけ | 1,850 ms | 1,714 ms | 1,728 ms |
| 対応表の結合順の固定だけ | 653 ms | 479 ms | 509 ms |
| 両方(採用) | 175 ms | 66 ms | 85 ms |

- bundleは878.66 kB(gzip 270.23 kB、`vite build`の表示)である。

## 10. Phase 4のstaging検証(2026-12-30)

実在のCloudflare(Workers Free plan)へdeployしたstagingの結果である。URL・account・projectの実IDは書かない。

### 10.1 smokeと実機のOAuth

- `scripts/cloud-run-smoke.ts`は、変更なしでPASSした。Googleログイン、再読み込み、ログアウトも実際のbrowserで確かめた。Email/Passwordのログインは確かめていない。
- Claude CodeとCodexの両方で、登録(DCR)・同意画面・loopback callback・tokenの取得と、`list_projects`・`remember_reference`・`search_memories`・`forget_memory`の実行に成功した。
- Claude Codeでは、access tokenの期限(15分)を過ぎた約19分後の呼び出しで、refreshして続行できた。Codexでは期限切れ後のrefreshを個別には確かめていない。
- `/settings/tokens`でClaude Codeの接続を失効すると、以後の`/api/mcp`は401、refreshは400になった(失効はtokenの更新から約4分後で、期限切れによる401ではない)。Codexの接続も最後に失効させたが、失効後の拒否は個別には確かめていない。画面を再読み込みしても一覧へ戻らず、Codexの接続は影響を受けなかった。

### 10.2 MCPのCPU時間(USER-DECISION-1)

`wrangler tail --format json`の`cpuTime`を`cloudflare/scripts/tail-summary.mjs`で集計した。tailはeventを間引くので、取得できた件数を併記する。「再deploy → 同じrequestを10回」を種別ごとに3回行った。

| 測定 | HTTP | tailで取得 | CPU時間 | `exceededCpu` |
|---|---|---|---|---|
| `initialize` | 30件すべて200 | 18件(8・10・0) | 3〜47 ms | 0 |
| `tools/list` | 30件すべて200 | 22件(7・10・5) | 3〜48 ms | 0 |
| `search_memories` | 30件すべて200 | 23件(10・5・8) | 5〜60 ms | 0 |
| `remember_reference`を4並列で連続299件 | 299件すべて200 | 184件 | 中央値7 ms、最大54 ms | 0 |
| `link_memories`を4並列で連続 | 記録なし(測定側の制限時間で中断) | 296件 | 中央値4 ms、最大61 ms | 0 |

- **判定: 第一案(WorkerでMCPを処理する)を維持する。** 503(Error 1102)と`exceededCpu`がどちらも0件だったためである。
- 再deployの直後に取得した63件は、3〜7 msの13件と15〜60 msの50件に分かれた。後者は新しいisolateの初回と見られ、Free planの公称10 msと、7.2節の換算(初回10〜17 ms)を超えた。連続して呼ぶと中央値は4〜7 msに下がり、10 msを超えたのは184件中25件、296件中19件だった。今回は打ち切られなかったが、上限が厳しく適用されると失敗し得る。1102が出たら、7.4節の2(起動時の変換)、3(`McpRouter` DO)の順に検討する。

### 10.3 画面の読み取りAPI

`smoke`に合成した記憶300件(リンク299件)を置き、ログイン済みのbrowserから呼んだ。検索時の対象は、10.4節の空のproject 26個と`__shared__`を含む28個である。

| API | tailで取得 | CPU時間 中央値 / 最大 |
|---|---|---|
| 記憶の一覧 | 11件 | 3 ms / 4 ms |
| graph | 20件 | 3 ms / 7 ms |
| 検索(28 project) | 20件 | 12 ms / 18 ms |
| 検索(2 project、10.4節のprojectを消した後) | 19件 | 3 ms / 15 ms |
| Dashboard(Worker) | 21件 | 1 ms / 16 ms |
| Dashboard(`DashboardAggregator` DO) | 31件 | 4 ms / 9 ms |
| graph・検索(`ProjectStore` DOの`invoke`) | 44件 | 2 ms / 5 ms |
| 記憶の一覧・graph・検索を連続で呼んだとき(同上) | 16件 | 0 ms / 7 ms |

- `ProjectStore`のRPCはtailでは全methodが`invoke`と記録されるため、DOのCPU時間はAPIごとに分けられない。記憶の一覧だけのDOの値はない。一覧の改善前後の比較は9.7節にある(ローカルのwall時間)。
- どの応答も200で、`exceededCpu`は0件だった。graph・検索・Dashboardは、`fetch`の間に800 msを空けて各20回呼んだ値である(Dashboardは別の呼び出しも含む)。
- `wrangler d1 insights`では、Dashboardの集計の問い合わせが1回あたり平均719行を読んだ。読み取り行数は、期間内の利用履歴の件数に比例する。ほかの主な問い合わせは1〜2行だった。insightsの実行回数は実際より少なく、標本か遅延がある。
- 検索は基準(中央値10 ms)を超えた。検索はprojectごとにDOを2回(`stats`と検索)呼ぶので、28 projectでは56回になる。`smoke`と`__shared__`の2 projectだけで測り直すと、中央値3 msに下がった(最大15 msは1回目の呼び出し)。
- **判定: 検索は変えない**(2026-12-30にユーザーが決定)。2点から直線で見積もると、本番の規模(共有領域を含めて6 project)で4〜5 ms、10 msに届くのは20 project余りである。その規模に近づいたら、検索で`stats`を呼ばずに済ませ、projectごとの呼び出しを1回に減らす。

### 10.4 subrequestの上限(CF-9)

空のprojectを26個足し、`maintenance_list_projects`を10回呼んだ。DOの呼び出しは1回あたり55回(2N+1、N=27)で50を超えるが、10回とも、応答の本文はtool errorではなく正しい一覧で、約0.2秒だった(上限で失敗してもtool errorのHTTP statusは200なので、本文で確かめた)。28 projectの検索も1回にDOを56回呼び、失敗は500になるが、20回とも200だった。DOの呼び出しは50の枠に数えられないと判断する。

### 10.5 Cron(CF-13)

03:17 UTCの定期実行を`wrangler tail`で確かめた。`scheduled: finished`が1件、`outcome`は`ok`、`skipped_projects`は0、CPU時間は15 ms(公称の10 msを超えたが、打ち切られていない)、wall時間は約2.1秒だった。期限切れのOAuthのtransaction・code・access tokenとrate limitの行も削除された。

- 孤立objectの確認は、R2に本文があるprojectだけを対象にする。この回の対象は`smoke`だけで、24時間を過ぎた本文もなかった。このため、多数のprojectを巡回してDOを呼ぶ経路は、実機では通っていない。
- 10.4節の結果から、DOの呼び出しは50の枠に数えられないと判断し、開始位置を回す処理は作らない。`skipped_projects`が0でない、`outcome`が`ok`でない、又は`scheduled: finished`が出ない実行があれば見直す(CPU時間の超過で打ち切られると、`finished`自体が出ない)。

### 10.6 後片付け

投入した記憶300件、空のproject 26個のD1の行、検証用のPATとOAuth接続を消した。空のprojectのDOには、projectのmetadataだけが残る。PoCのWorker`ltm-poc`は、合成データだけであることと、ほかのWorkerから参照されていないことを確かめて削除した。stagingのWorker・D1・R2は、Phase 5の移行リハーサルに使うので残す。

## 11. 本番移行(Phase 5)

### 11.1 手元でのリハーサル(2026-12-30、本番データ)

本番のFirestoreとGCSを読み取り専用で書き出し、手元の空の`wrangler dev`へ取り込んだ。データはこのPCの外へ出していない。書き出しと取り込み先のstateは、確認後に削除した。

| 対象 | 件数 |
|---|---|
| DOの文書(project・member・記憶・name・tombstone・棚卸し・curation) | 402 |
| 記憶 / 検索indexの件数 | 126 / 126 |
| R2の本文(記憶126、棚卸しのrevision 15) | 141 |
| 参照されず、移さなかった本文 | 15 |
| PAT / 利用履歴 | 8 / 1,247 |

| 確認 | 結果 |
|---|---|
| `--stage worker` → `--stage d1` → `verify` | 全対象で差0 |
| 何も入れずに`--stage d1` | 欠けを検出して停止し、D1へ書かない |
| D1へ入れたあとに`--stage worker`を再実行 | 409で停止。再度の`verify`も差0 |
| 本文を送る途中で強制終了(131件の欠け) | `verify`が検出。同じ書き出しからやり直して差0 |
| 文書を送る途中で強制終了(290件の欠け) | 同上 |

- 計画時の前提の誤りを1つ見つけて直した。tombstoneが指す本文は記憶の削除時に消えているので、存在を求めない(83件とも本文なし)。
- 最終レビューで、wranglerが`d1 execute --json`の結果(PATのhash、UID、利用履歴)を`~/.config/.wrangler/logs/`にも残すことが分かった。リハーサルのログを削除し、scriptからはlog fileを書かせないように直した。
- `wrangler dev`ではWorkers Free planのCPU時間を確かめられない。実際のCloudflareでの確認は、合成データを使うstagingのリハーサル(計画のTask 6)で行う。

### 11.2 stagingでのリハーサル(2026-12-30、合成データ)

`scripts/cloudflare/migration/synthetic.ts`の合成データ(3 projectと共有領域、記憶130件、最大のprojectに70件、利用履歴1,500件、PAT 8件)を、実際のCloudflareのFree planへ取り込んだ。本番の値は使っていない。

| 確認 | 結果 |
|---|---|
| 1回目: `--stage worker` / `--stage d1` / `verify` | 14秒 / 6秒 / 8秒。差0、`retried`なし |
| D1へ入れたあとの`--stage worker` | 409で停止 |
| `LTM_MIGRATION_TOKEN`の削除 | 1〜2秒後に、取り込みAPIの6つのrouteがすべて404 |
| 中止を想定した初期化(Worker・D1の削除と再作成、R2の本文130件の削除) | 成功 |
| 2回目: 変更・追加・削除を含む別のデータ | 16秒 / 5秒 / 8秒。差0、`retried`なし |
| Error 1102・`exceededCpu` | 応答では0件(やり直しなし)。tailで取れた144 eventsもすべて`ok` |

CPU時間の最大値は、本文の取り込みが15 ms、本文の一覧が17 ms、文書の取り込みが3 ms、`ProjectStore` DO(索引の作り直しを含む)が131 msだった。10 msを超えるrequestはあるが、打ち切られていない(10.2節と同じ)。page上限は変えない。tailはeventを間引くので、最大値は取れた範囲の値である。

- 初期化しないで2回目のデータを入れると、手元の`wrangler dev`では本文29件と文書8件が「余分」になり、照合で止まった。初期化は必要である。
- Workerを削除して再びdeployした直後は、`/api/health`が十数秒のあいだ404と200を行き来した。
- **原因未確定**: 2回目のdeploy直後、取り込み前に実行した`verify`が`http_500`で1度失敗した(3回の試行がすべて500)。その後の取り込みと`verify`は、すべて一度で成功した。手元の空の環境と、deployから時間がたったstagingの未初期化のDOでは再現しなかった。deploy直後の一時的な状態と推測するが、tailを取っていなかったので確かめられていない。

### 11.3 本番の器(2026-12-30、データなし)

`main`へリリースしたcommitから、本番のWorker・D1・R2を作った。本番データは入れておらず、利用者はCloud Runを使い続けている。

| 確認 | 結果 |
|---|---|
| Cloud Runのリリース | `CLOUD_RUN_DEPLOY_ENABLED`が未設定でもdeploy jobが動き、smokeと`/api/health`(200)が成功 |
| 作成前の確認 | 同じ名前のWorker・D1・R2はなかった |
| deploy | D1のmigration 2件を適用。直後の`/api/health`は200が2回、404が1回、その後は10回続けて200 |
| `POST /api/mcp`(tokenなし / 無効なtoken) | 401 / 401 |
| 画面 / 存在しないasset / 認証なしの`/api/projects` | 200 / 404 / 401 |
| Authorized domains | 6件を残したまま、本番Workerのhostを追加して7件 |
| 合成データでの`verify`(読み取りだけ) | 想定どおり差ありで終了。`extra`はすべて0で、`http_500`なし |
| tail | 17 eventsで`exceededCpu` 0件、CPU時間は最大7 ms |
| `verify`のあとのD1・R2 | `projects`・`mcp_tokens`・`telemetry_events`が0行、R2のobjectが0件 |

- 11.2節の`http_500`は再現しなかった。原因は未確定のままなので、切替の日も取り込みの前に空の状態で`verify`を実行し、`http_500`が続くなら取り込まない。
- `LTM_MIGRATION_TOKEN`は設定したままで、取り込みAPIは切替が終わるまでこのtokenで開いている。
- 切替の前に本番Workerの画面でprojectを作ると、D1の`projects`が0行でなくなり、取り込みが409で止まる。切替が終わるまで本番Workerは使わない。

### 11.4 切替(2026-12-30)

本番をCloud RunからWorkerへ切り替えた。時刻はUTC。

| 時刻 | 作業 | 結果 |
|---|---|---|
| 06:22 | 書き込みの停止 | 棚卸しのtimer、Cloud Runの自動deploy、外部公開(ingress)を停止。3つのURLすべてで`/api/health`と`POST /api/mcp`が404 |
| 06:23 | 書き出し | 2回の`bundle.json`が一致 |
| 06:24 | 取り込みと照合 | 差は0、やり直しは0回 |
| 06:25 | 取り込みAPIの停止 | `LTM_MIGRATION_TOKEN`をWorkerとsecrets fileから削除し、`/api/migration/objects`が404 |
| 06:28 | 画面の確認(ユーザー) | project一覧、記憶の本文、検索、過去の利用履歴、プロジェクト管理を確認 |
| 06:28 | smoke | `Cloud Run smoke: PASS`(curatorのPATを使用) |
| 06:29 | curator | 試運転は通常棚卸し・共有集約とも`failed` 0。timerを再開 |

移行した件数は、記憶131、project 6(smoke用を含む)、member 6、tombstone 85、文書414、本文のobject 146(ほかに参照されていないobject 15)、PAT 8、利用履歴1,282である。

読み書きの停止は、06:22の停止から、smokeが通って再登録を始められるようになった06:28までの約6分だった。各PCでは、再登録を終えるまで続く。

- この作業に使ったPCのClaude Codeは、再登録後に`list_projects`・検索・保存・更新が成功した。
- 切替後に、Claudeのカスタムコネクタへの対応を本番Workerへdeployした。claude.aiからOAuthで接続し、`list_projects`がproject 5件を返した(設計は`docs/superpowers/specs/2026-12-30-claude-connector-oauth-design.md`)。
- ほかのPCとCodexの再登録は、2026-12-31にユーザーが確かめた。日次の棚卸しとCronの結果は18章にある。
- 棚卸し用のローカルのコピーは`main`より古いが、棚卸しのscriptに違いはない。

### 11.5 Cloud Run関連リソースの削除(2026-12-30)

Cloud Runへ戻さないと決めたので、2週間の経過を待たずに、データを持たないリソースを削除した。続けて、ユーザーの許可を得て旧データも削除した。

| 区分 | 対象 |
|---|---|
| 削除 | Cloud Runの`long-term-memory`、`ltm.okakam.net`のdomain mapping、Artifact Registryの`cloud-run-source-deploy`、deploy用source bucket、Secret 2件、WIF pool `github`、`ltm-deploy`・`ltm-runtime`とそのIAM |
| 維持(使用中) | Firebase Auth、Blocking Functions 2件と、そのimage・source |
| 削除(旧データ) | Firestoreの`(default)`、GCSの本文bucket(161 object) |

- 旧データを除く削除のあと、Blocking Functions 2件が`ACTIVE`のままであることを確かめた。
- **解決済み**: Blocking Functionsは認証設定に登録されておらず、呼ばれていなかった(監査ログでは、削除より前の同日01:19 UTCの時点で空)。projectの種別が`FIREBASE_AUTH`で、登録が拒否されていた。ユーザーがIdentity Platformへアップグレードしたあと、11:28 UTCに`beforeCreate`・`beforeSignIn`を登録した。`example.com`のアカウント作成が`email domain is not allowed`で拒否されることを確かめた。登録後に`@okakam.net`でログインできることは、ユーザーが確かめた。`beforeSignIn`による拒否は未確認である。
- 続けて、Firestoreのrules、認証の承認済みドメイン2件(旧Cloud Runとstaging)、GitHubの`production` Environmentのsecretsとvariables、使われていないrepository secret 2件、Cloudflareのstaging(Worker・D1・R2、合成データだけ)を削除し、Cloud Runのsmoke用PAT 6件を失効した。棚卸し用と`claude.ai`のPATは残した。
- repository variable `CLOUD_RUN_DEPLOY_ENABLED=0`は、workflowからdeploy jobを消すまで残す。(deploy jobを消したので、同日に削除した。12.4)

## 12. Next.jsの廃止(Phase 6a)

計画は`docs/superpowers/plans/2026-12-30-remove-nextjs.md`。2026-12-30に、stagingでの確認(12.3)を終えて本番へ反映した(12.4)。Cloud Runを削除して待つ理由がなくなったので、2週間の確認は待たなかった(2026-12-30に決定)。

削除直前のdevelopのcommitは`8c54f55`である。Next.jsアプリやCloud Run用のコンテナが必要になったら、このcommitから作業する。ただし、Cloud RunとGCPの旧データは削除済み(11.5節)なので、codeを戻すだけでは動かない。

### 12.1 cleanなworktreeでの検査(2026-12-30)

3つのpackageを`--frozen-lockfile`で入れ直して実行した。

| 対象 | 結果 |
|---|---|
| ルート | test 870件、lint、型検査、移行前検査scriptが成功 |
| Worker | test 638件成功・1件skip、型検査、`wrangler deploy --dry-run`が成功 |
| SPA | test 98件、本番buildが成功(レビュー後の修正でtestを1件足し、99件) |
| `functions/` | test 8件、buildが成功 |

ルートのtestは945件から870件へ75件減った。内訳は次のとおり。

| 変化 | 件数 |
|---|---|
| Next.jsのroute・pageのtest(`tests/app/`)を削除。HTTPの検証は`cloudflare/test/`、Dashboardの表示は`cloudflare/web/test/`にある | -53 |
| componentとbrowserのFirebaseログインのtestを`cloudflare/web/test/`へ移動 | -15 |
| Cloud Run用のコンテナ・CI・起動scriptと、Next.jsのproxy・配線のtestを削除 | -10 |
| 追加(CSPの中身、Next.jsの依存の禁止、curatorの既定の接続先) | +3 |

### 12.2 手元のWorkerでの確認(2026-12-30)

| 確認 | 結果 |
|---|---|
| `scripts/cloud-run-smoke.ts` | PASS |
| 14のpathを幅1280pxと390pxで、直接開く場合と再読み込み(56通り) | すべて表示。console error・CSP違反・横のはみ出しは0件 |
| 画面内のリンクで一覧→詳細→編集へ移り、保存する | 両方の幅で成功。ページ全体の再読み込みは起きない |

- 画面の確認では、`.dev.vars`のFirebaseの値にダミーを入れた。空のままだと`GET /api/auth/config`が503になり、console errorが1件出る(`cloudflare/README.md`に記載の挙動)。
- 開発コンテナのimageは`docker build`で作り、CLIの導入を確かめた。確認に使ったPCに`docker compose`がないため、`docker compose config`とVS Codeでのport転送、`postCreateCommand`は未確認である。
- レビューで、`/api/auth/config`の取得に一度失敗すると、再試行でログインできてもHeaderが未ログインの表示のまま残る不具合が見つかり、直した。
- PRの最初のCIで`functions`のjobだけが失敗した。`functions/`にVitestの設定がなく、ルートの依存がない環境で、ルートの`vitest.config.ts`を読もうとしたためである。12.1の検査はルートの依存も入れていたので見逃した。`functions/vitest.config.ts`を足して直した。
- 実際のFirebaseでのログイン・ログアウトと、OAuthの途中のログインから同意画面への移動は、stagingで確かめた(12.3)。

### 12.3 stagingでの確認(2026-12-30)

11.5節で削除したstagingのWorker・D1・R2を作り直し、Firebase Authの承認済みドメインへ1件を足した。本番のデータは入れていない。

| 確認 | 結果 |
|---|---|
| `scripts/cloud-run-smoke.ts` | PASS |
| Googleログイン、再読み込み後の維持、ログアウト(ユーザーが実施) | 成功 |
| Claude Codeの`Authenticate`で、ログアウト状態からログインし、同意画面を経て接続(ユーザーが実施) | 成功 |

- smokeのPATは、画面でのログインではなく、空のD1へ合成ユーザーを直接入れて作った。使ったあとに失効させ、401になることを確かめた。
- deployの直後は、反映が終わるまで`/api/views/projects`が404、`POST /api/mcp`が400を返した。少し待つと、どちらも期待どおりの401になった。
- 未確認: Email/Passwordのログイン、設定の取得に失敗したあとの再試行の実機での確認(testでは確かめている)。

### 12.4 本番への反映(2026-12-30)

PR #131で`main`へmergeし、`origin/main`と同じcommit(`739d705`)から`deploy.mjs production`でdeployした。D1・Durable Objectsのschemaと公開変数は変えていない。

| 確認 | 結果 |
|---|---|
| health、認証なしの読み取りAPIとMCP(401)、存在しないasset(404)、OAuthの`issuer` | 期待どおり |
| 既存のMCP接続での記憶の検索と更新、棚卸し用の2つのtoken | 再登録なしで成功 |
| `/sign-in`・`/sign-up`(幅1280px・390px) | 表示は正常。console errorと横のはみ出しは0件 |
| Googleログインと主な画面(ユーザーが実施) | 問題なし |

- deployの直後に一度だけ、古いHTMLが指すJSが404になった。以後の12回はすべて新しいHTMLとassetがそろっていた。
- 棚卸し用のローカルのコピーを`main`へ更新し、`install.sh --check`が最新と報告した。
- 使われなくなったrepository variable `CLOUD_RUN_DEPLOY_ENABLED`、stagingのWorker・D1・R2、Firebase Authの承認済みドメインのうちstagingの1件を削除した。
- 更新後の日次の棚卸しとCronの結果は18章にある。

## 13. Node版の整理(Phase 6b)

計画は`docs/superpowers/plans/2026-12-30-node-adapter-cleanup.md`。Workerが使わないNode版の配線・adapter・script・依存を削除し、testを本番と同じ実装で動かすようにした。Workerの動作、D1とDurable Objectsのschemaは変えていない。2026-12-30に本番へ反映した(13.3)。

削除直前のdevelopのcommitは`1e40e30`である。

### 13.1 検査(2026-12-30)

| 対象 | 結果 |
|---|---|
| ルート | test 762件、lint、型検査が成功 |
| Worker | test 684件成功・1件skip、型検査、`wrangler deploy --dry-run`が成功 |
| SPA | test 99件、本番buildが成功 |
| `functions/` | test 8件、buildが成功 |

ルートのtestは870件から762件へ108件減り、Workerは638件から684件へ46件増えた。段階ごとの増減は次のとおり。

| 変化 | ルート | Worker |
|---|---|---|
| 終わったデータ移行のAPIとscriptのtestを削除 | -63 | -9 |
| 記憶・棚卸し・共有集約のtestを契約testへ移し、ルートとworkerdの両方で実行 | -6 | +55 |
| MCPと認証のtestを`handleMcpPost`で実行し、Node版の配線だけのtestを削除 | -7 | 0 |
| Node版の実装のtestを削除し、到達性の検査を追加 | -33 | 0 |
| `.env.example`のtestを削除 | -1 | 0 |
| `setup_client_environment`の指示がguideの節と一致するかの検査を追加 | +2 | 0 |

- 依存は、ルートの`dependencies`が4つになり、lockfileから138のpackageの版が消えた。新しく入った版はない。
- `pnpm audit`は、highとcriticalが0件、moderateが2件(minimatch)である。
- 未確認: `docker compose config`(確認に使ったPCにpluginがない。`compose.yaml`はYAMLの構文だけを確かめた)。

### 13.2 手元のWorkerでの確認(2026-12-30)

| 確認 | 結果 |
|---|---|
| `scripts/cloud-run-smoke.ts` | PASS |
| `/api/migration/*`(GET、same-originのPOST) | 404 |
| 通常棚卸しのrunner(`DRY_RUN=1`) | 1 projectを読み、失敗0件 |

### 13.3 本番への反映(2026-12-30)

PR #134で`main`へmergeし、`origin/main`と同じcommit(`2aebc1b`)から`deploy.mjs production`でdeployした。D1の未適用migrationは0件だった。

| 確認 | 結果 |
|---|---|
| health、認証なしの読み取りAPIとMCP(401)、存在しないasset(404)、`/sign-in`とそのasset、OAuthの`issuer` | 期待どおり |
| `/api/migration/*`(GET、same-originのPOST) | 404 |
| 既存のMCP接続での記憶の検索 | 再登録なしで成功 |
| 棚卸し用のローカルのコピーを`main`へ更新し、`install.sh --check` | 最新と報告 |
| 通常棚卸しと共有集約の試運転(`DRY_RUN=1`) | 失敗0件 |

- 反映後の画面の表示は、2026-12-31にユーザーが確かめた。更新後の日次の棚卸しとCronの結果は18章にある。

## 14. Googleだけのログインの本番反映(2026-12-31)

画面からEmail/Passwordの入力と登録画面をなくし、本番のWorkerへdeployした(rollback先は13章のversion)。続けて、FirebaseのEmail/Password providerを無効にした。

| 確認 | 結果 |
|---|---|
| health、認証なしの読み取りAPIとMCP(401)、`/sign-in`とそのasset | 期待どおり |
| `/sign-up`(OAuthの継続用queryつき、幅1280pxと390px) | queryを保って`/sign-in`へ移る。入力欄は0個、横のはみ出しとconsoleのエラーなし |
| Firebaseの設定の変更前後の差分 | 変えた設定はEmail/Passwordの有効・無効だけ。Google、Blocking Functions、Authorized domainsは変わらない |
| パスワードでのログインAPI | `PASSWORD_LOGIN_DISABLED`で拒否 |

- 反映後の、実在するアカウントでのGoogleログインは、2026-12-31にユーザーが確かめた。
- 戻すときは、Firebase ConsoleのSign-in methodでEmail/Passwordを有効にし、Workerを前のversionへ戻す。

## 15. 意味検索の本番反映(2026-12-31)

PR #143・#144を#145で`main`へmergeし、`origin/main`と同じcommit(`e75f5c3`)から`deploy.mjs production`で2回deployした。1回目は`semanticSearch: false`、2回目は`true`である。D1の未適用migrationは0件だった。品質の測定は[設計書](superpowers/specs/2026-12-31-semantic-search-design.md)の2.4・2.5節にある。

検索時間は、このprojectで同じ8問(言い換え4、英語2、語の一致2。`type`で絞った)を、実際のMCP接続から検索し、`wrangler tail`の`POST /api/mcp`の`wallTime`で測った。

| 確認 | 無効(1回目) | 有効(2回目) |
|---|---|---|
| 画面のURL | 200 | 200(`/sign-in`だけ確認) |
| 認証なしの読み取りAPIと`initialize` | 401 | 確認していない |
| `AI` binding | なし | あり |
| 検索の`wallTime`(中央値 / 最大) | 178ms / 414ms(8件) | 337ms / 611ms(9件。答えのない質問1問を含む) |
| 検索のWorkerのCPU時間(中央値 / 最大) | 7ms / 23ms | 7ms / 26ms |
| outcomeとlog | すべて`ok`、失敗のlogなし | すべて`ok`、失敗のlogなし |

- deploy直後の最初の検索は740msだった。上の「有効」には含めていない。
- 既存の記憶のベクトルは、最初の検索をきっかけに、9回のalarmで約1分で作り終えた。alarmのCPU時間は最大19ms、`wallTime`は最大1.2秒だった。
- 記憶を更新すると、約5秒後のalarmがベクトルを作り直した。
- 無効のとき0件だった言い換えの質問で、正解の記憶が見つかった。英語の質問では、無効のとき結果になかった正解が1位になった。
- **逆に見つからなくなった質問が1問ある。** 日本語の3文字検索なら正解が1位だったが、有効にすると0件になった。使えるベクトルが1件でもあると、意味検索が0件でも3文字検索をしないためである(設計書5.5節)。同日に直した(下の追記)。
- 有効にしたあとの検索時間の悪化は、中央値で約0.16秒である。`false`に戻す目安の1秒には届かない。
- 未確認: 翌日のNeuronsの消費(1日10,000に収まること)、ほかのprojectのベクトルの作成(それぞれの最初の検索か書き込みで始まる)、画面の検索。
- 止めるときは、deploy用の設定の`semanticSearch`を`false`にして、`origin/main`と同じcommitからdeployする。

**追記(同日): 3文字検索の修正。** 意味検索と語の検索がどちらも0件なら3文字検索を試すようにした(#146、設計書2.6節)。#147で`main`へmergeし、commit `ad300b8`から`semanticSearch: true`のままdeployした。

- 上の「見つからなくなった質問」を同じ条件で検索し、正解の記憶が1位で返ることを確かめた。
- 画面のURL(`/`・`/sign-in`・`/dashboard`)は200、認証なしの読み取りAPIと`initialize`は401、`AI` bindingはありだった。
- 検索時間とWorkerのlogは、このdeployでは測っていない。

## 16. プロジェクトの削除の本番反映(2026-12-31)

PR #148を#149で`main`へmergeし、`origin/main`と同じcommit(`689111b`)から`deploy.mjs production`でdeployした。D1の未適用migrationは0件だった。設計は[設計書](superpowers/specs/2026-12-31-delete-project-design.md)にある。

- 画面のURL(`/`・`/sign-in`・`/projects`)は200だった。
- 認証なしの`GET /api/projects`、`tools/list`、`DELETE /api/projects/:id`は401、別originからの`DELETE`は403だった。
- 配信中のSPAに、削除の画面が含まれていた。
- 未確認: 本番でログインして、実際にプロジェクトを削除する操作。

## 17. 画面の作り直しの本番反映(2026-12-31)

15章・16章より前に、2回に分けて反映した。どちらも画面だけの変更で、Workerの処理、D1とDurable Objectsのschema、設定は変えていない。設計は[設計書](superpowers/specs/2026-12-31-cinematic-ui-design.md)にある。

| 確認 | 動きのある構成(#139、#140で`main`へ) | 背景の作り直し(#141、#142で`main`へ) |
|---|---|---|
| deployしたcommit | `4ddfd5c` | `44398d9` |
| 画面のURL | `/sign-in`をPC幅とスマートフォン幅で表示。崩れとエラーなし | 主な画面がすべて200 |
| 認証なしのAPIとMCP | 401 | 401 |
| 配信中のfile | 手元のbuildと一致 | 手元のbuildと一致 |
| ログインのbutton | Googleのログイン画面が開く | 開く。consoleのエラー0件 |

- ログイン後の実データでの表示と、普段の端末での動きの滑らかさは、同日にユーザーが確かめて問題なしとした。

## 18. 日次の棚卸しとCron(2026-12-31・2027-01-01)

| 実行 | 2026-12-31 | 2027-01-01 |
|---|---|---|
| 通常棚卸し(01:05 UTC) | 5 projectを読み、反映1件、失敗0件 | 5 projectを読み、反映0件、失敗0件 |
| 共有集約(続けて実行) | 候補0件、失敗0件 | 候補0件、失敗0件 |
| Cron(03:17 UTC) | 記録できず、未確認 | `outcome`は`ok`、例外なし |

2027-01-01のCronは、`wrangler tail`で記録した。

- `scheduled: finished`まで進み、CPU時間は18ms、`wallTime`は約5.1秒だった。
- 期限切れの行を54行消した(OAuthのaccess token 27、rate limit 27)。ほかの表は0行だった。
- 参照されていない本文のobjectを4件消した。飛ばしたproject(`skipped_projects`)は0件、`failed`は`false`だった。
- 2026-12-31のCronは、記録用のprocessが実行前に止まっていたため、結果を確かめていない。
