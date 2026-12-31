# cloudflare/(Cloudflare Workers版)

Cloud Run版を置き換えるWorker(Hono、Durable Objects、D1、R2)。2026-12-30から本番で動いている。deployはユーザーの許可を得て行う。Cloud Runは2026-12-30に削除したので、戻せない。設計は`docs/superpowers/specs/2026-11-28-cloudflare-migration-design.md`、計画は`docs/superpowers/plans/2026-11-28-cloudflare-migration.md`(ロードマップ)とその分割計画、計測は`docs/cloudflare-poc-results.md`にある。

## 構成

- `src/index.ts`: Honoのrouting。security header・same-origin guardのmiddlewareと、`src/routes/*`の配線だけを持つ。
- `src/routes/*`: route定義。handlerの本体はルートの`src/lib/http/*`にあり、ここではWorker用の`HttpDeps`(`src/deps.ts`)を渡すだけにする。
- `src/routes/deploy-guard.ts`: `AUTH_REQUIRED`が`1`でないWorkerを、loopback以外のhostでは503で止める。
- `src/routes/assets.ts`: `/assets/*`の配信。存在しないfileを、SPAのHTMLではなく404で返す。
- `src/routes/views.ts`: SPA用の読み取りAPI(`/api/auth/me`、`/api/views/*`)の配線。handlerは`src/lib/http/view-handlers.ts`。
- `src/dashboard-aggregator.ts`: `DashboardAggregator` DO。D1の利用履歴を読んでDashboardを集計する。認可はWorkerのhandlerが済ませる。
- `web/`: Vite + React SPA。`src/routes.tsx`(route)、`src/pages/`(loaderと画面)、`src/components/`(画面のcomponent)、`src/navigation.ts`(`useAppRouter`。Workerが返すpathへはページ全体で移る)、`src/firebase-client.ts`(browserのFirebaseログイン)、`src/globals.css`、`public/_headers`(Static Assetsの応答のheader。`test/headers.test.ts`がWorkerとの一致を検査する)、`test/`。
- `dist/`はWorkerのbuild出力(`build`)、`dist-web/`はSPAのbuild出力(`build:web`、`wrangler.jsonc`のassets directory)。どちらもcommitしない。
- `src/memory/router.ts`: `DoMemoryRouter`。MCP toolsからの呼び出しを、project IDごとの`ProjectStore` DO(`src/project-store.ts`)へ転送する。
- `src/storage/*`: D1(認証・OAuth・web session・users・telemetry)、DO SQLite、R2の実装。
- `src/auth/*`: Firebase ID tokenの検証、web session(`ltm_session` cookie)、cookieを認証に使わないpath(`/api/mcp`)の判定。
- `src/maintenance/source-fetcher.ts`: 出典URL取得(設計書5.8)。
- `src/cron.ts`: 日次の掃除(`17 3 * * *`、設計書5.9)。
- `migrations/`: D1のschema。`0001_auth.sql`はルートの`src/lib/auth/schema.sql`と一致させる(ルートのtestが差分を検出する)。

## コマンド

リポジトリのrootから`pnpm --dir cloudflare <cmd>`で実行する。pnpm 11では`--ignore-workspace`を付けない(`pnpm-workspace.yaml`の`allowBuilds`が読まれず、esbuild・workerdのbuild scriptが拒否される)。

| コマンド | 内容 |
|---|---|
| `pnpm --dir cloudflare install --frozen-lockfile` | 依存関係を入れる |
| `pnpm --dir cloudflare test` | SPAをbuildしてから、workerdのtest(Node専用依存のないルートのtestも含む)とSPAのtest(happy-dom)を実行する |
| `pnpm --dir cloudflare typecheck` | WorkerとSPAの型検査 |
| `pnpm --dir cloudflare build:web` | SPAを`dist-web/`へbuildする(`NODE_ENV=production`に固定) |
| `pnpm --dir cloudflare dev:web` | SPAの変更を監視してbuildし直す(`vite build --watch`)。`build:web`と違い`NODE_ENV`を固定しないので、shellの値がそのまま効く |
| `pnpm --dir cloudflare build` | SPAをbuildしてから`wrangler deploy --dry-run --outdir dist`(deployしない)。`node cloudflare/scripts/measure-bundle.mjs`でsizeを測る |
| `pnpm --dir cloudflare dev` | SPAをbuildしてから`wrangler dev`(`http://localhost:8787`、ローカルのD1・R2・DO) |

testを個別に実行するときは、先にSPAをbuildする(Workerのtestも`dist-web/`を要する)。

```sh
pnpm --dir cloudflare build:web
pnpm --dir cloudflare exec vitest run test/view-routes.test.ts
pnpm --dir cloudflare exec vitest run -c web/vite.config.ts test/router.test.tsx
```

## ローカル設定(`.dev.vars`)

```sh
cp cloudflare/.dev.vars.example cloudflare/.dev.vars
```

- `.dev.vars`は`.gitignore`済みで、commitしない。値は`wrangler.jsonc`の`vars`より優先され、`process.env`にも入る。
- `LTM_MAINTENANCE_TOKEN`と`LTM_AUTO_MAINTENANCE_TOKEN`には、ローカルで生成した乱数(例: `openssl rand -hex 32`)を入れる。本番の値を流用しない。
- `AUTH_REQUIRED`はローカルでも`1`のままにする。`0`はWorkerでは一部にしか効かず、`/api/mcp`と`PUT`・`DELETE /api/memories/:id`は認証なしで開くのに、`/api/projects`等は401のままになる(設計書9章の挙動差)。認証済みの状態は、下記の`dev-bootstrap.mjs`で作る。
- MCPのOAuthはportなしのHTTPSの公開URLを要するため、ローカルでは`MCP_OAUTH_ENABLED=0`のままにし、PATで接続する。
- Firebaseの値(`FIREBASE_PROJECT_ID`等)はWeb UIのログインに使う。PATで行うsmokeでは空でよい。

## ローカルsmoke

`scripts/cloud-run-smoke.ts`を`wrangler dev`へ向ける(名前はCloud Runのころのまま)。

1. `wrangler dev`を起動する(別のterminal)。

   ```sh
   pnpm --dir cloudflare dev
   ```

2. smokeの前提を作る。`dev-bootstrap.mjs`は裏口を作らず、次の順に処理する。PATは標準出力にだけ出て、ファイルには書かれない。
   - ローカルD1へmigrationを適用する。
   - smoke用user(Firebaseには存在しない)とweb session(hashだけ)をD1へ入れる。
   - そのcookieと`Origin: http://localhost:8787`で実際のweb APIを呼ぶ。`POST /api/projects`でproject `smoke`を作り、`PATCH /api/projects/smoke/maintenance`で自動棚卸しを有効にし、`POST /api/auth/tokens`でPATを作る。
   - 最後にsessionを失効させる。

   project `smoke`が既にあれば409を受け入れて続けるので、何度実行してもよい(実行ごとに新しいPATができる)。

   ```sh
   PAT=$(node cloudflare/scripts/dev-bootstrap.mjs)
   ```

   - 接続先は`LTM_DEV_URL`、project名は`LTM_SMOKE_PROJECT_ID`で変えられる。
   - `wrangler dev --persist-to <dir>`で起動したときは、`LTM_DEV_PERSIST_TO=<dir>`も渡す。

3. smokeを実行する。

   ```sh
   CLOUD_RUN_URL=http://localhost:8787 LTM_MCP_TOKEN="$PAT" LTM_SMOKE_PROJECT_ID=smoke \
     LTM_AUTO_MAINTENANCE_TOKEN="$(grep '^LTM_AUTO_MAINTENANCE_TOKEN=' cloudflare/.dev.vars | cut -d= -f2-)" \
     pnpm dlx tsx scripts/cloud-run-smoke.ts
   ```

   `Cloud Run smoke: PASS`が出れば合格である。

## 画面の確認

SPAを`wrangler dev`で確かめる。結果は`docs/cloudflare-poc-results.md`の9章にある。

### Firebaseを使わない確認

1. `pnpm --dir cloudflare dev`を起動する(起動の前に`pnpm build:web`が走る)。
2. web sessionを作る。`--web-session`はproject `smoke`を用意したあと、PATを作らずに、8時間有効の`ltm_session`の値だけを標準出力へ出し、失効させない。ローカルD1にだけ書く。

   ```sh
   SESSION=$(node cloudflare/scripts/dev-bootstrap.mjs --web-session)
   ```

3. browserで`http://localhost:8787/sign-in`を開き、DevToolsのConsoleで次を実行してから、`http://localhost:8787/`を開く(値は`echo "$SESSION"`で確かめる)。Chromiumは`http://localhost`で`Secure` cookieを受け付ける。

   ```js
   document.cookie = 'ltm_session=<値>; Path=/; Secure'
   ```

- Firebaseの値が空なので、`GET /api/auth/config`は503になり、Headerには「ログイン」が出る。ログアウトは確かめられない。
- 使い終わった値は共有しない。早く無効にするには、そのcookieを持つbrowserのDevToolsのConsoleで次を実行する。

  ```js
  fetch('/api/auth/session', { method: 'DELETE' })
  ```

### Firebaseでのログイン

1. `.dev.vars`の`FIREBASE_PROJECT_ID`・`FIREBASE_API_KEY`・`FIREBASE_AUTH_DOMAIN`・`FIREBASE_APP_ID`に、FirebaseのWeb設定(公開値)を入れる。
2. Firebaseの承認済みドメインに`localhost`がなければ追加する。
3. `wrangler dev`を起動し直し、`/sign-in`でGoogle popupのログインとログアウトを確かめる。本番と同じFirebase projectを使うと、初めてのログインで実際のアカウントができる。Workerはメール確認済みのアカウントだけを受け付ける。

## deploy

deployは、ユーザーの許可を得てから行う。Worker URL・UID・database IDなどの識別子とsecretは、publicリポジトリへ書かない。

1. D1とR2を作る(初回だけ): `pnpm --dir cloudflare exec wrangler d1 create ltm-core-staging --update-config=false`、`pnpm --dir cloudflare exec wrangler r2 bucket create ltm-markdown-staging --update-config=false`。`--update-config=false`を外すと、実在のIDがcommit対象の`wrangler.jsonc`へ書き込まれうる。
2. `cloudflare/deploy-settings.example.json`を`cloudflare/.deploy/staging.json`へ複製し、実値を入れる。`publicUrl`は`https://<workerName>.<subdomain>.workers.dev`で、末尾に`/`を付けない。
3. `cloudflare/.deploy/staging.secrets.json`に、`LTM_MAINTENANCE_TOKEN`と`LTM_AUTO_MAINTENANCE_TOKEN`を持つJSONを置く。staging用に別々の乱数を作り、本番の値を流用しない。
4. `node cloudflare/scripts/deploy.mjs staging --dry-run`で、設定の生成とbuildを確かめる(Cloudflareへは送らない)。
5. `pnpm --dir cloudflare deploy:staging`で、D1 migrationの適用とWorkerのdeployを行う。その前に、D1の名前とIDが同じD1を指すことと、R2 bucketの実在を確かめる。

本番も同じ手順で、`.deploy/production.json`・`.deploy/production.secrets.json`と`pnpm --dir cloudflare deploy:production`を使う。違いは次のとおり。

- 名前はWorker `ltm`、D1 `ltm-core`、R2 `ltm-markdown`に固定している。stagingではこの3つを拒否する。
- 未commitの変更があるとき、又はHEADが`origin/main`と違うときはdeployしない(`--dry-run`では確かめない)。
- secrets fileに、終わったデータ移行の`LTM_MIGRATION_TOKEN`が残っていれば止まる。消してからやり直す。

`.deploy/`と、生成される`wrangler.deploy.<env>.json`は`.gitignore`済みである。`AUTH_REQUIRED`と`MCP_OAUTH_ENABLED`は設定項目になく、必ず`1`になる。wranglerはvarsの値を画面に表示するので、出力をissueやPRへ貼らない。

### 意味検索(Workers AI)

`.deploy/<env>.json`の`semanticSearch`を`true`にしてdeployすると、`AI` bindingが加わり、言い換えや文でも記憶を探せる。省略時と`false`では、語の検索だけで動く。切り替えるときは、値を変えてdeployし直す。

- 有効にすると、すべてのprojectの有効な記憶の名前・説明・本文と、検索の質問を、同じCloudflare accountのWorkers AIへ送る。
- 記憶のベクトルは、書き込みの数秒後にDOのalarmが作る。有効にする前からある記憶は、そのprojectを最初に検索したときから順に作る。移行の作業はない。
- 無料枠(1日10,000 Neurons、00:00 UTCに戻る)を超えるかWorkers AIが止まると、検索は語の検索だけになる。保存と検索は失敗しない。
- 失敗は`embedding: …`と`search: query embedding failed`のlogに、段階・エラー名・件数だけを出す。
- commitする`wrangler.jsonc`には`ai`を書かない。Workers AIのbindingはローカルでも本物のサービスへつながるので、testと`pnpm dev`では常に無効にする。

### CPU時間を測る

`cloudflare/`で`pnpm exec wrangler tail <Worker名> --format json > .deploy/tail.json`を動かしながらrequestを送り、止めてから`node scripts/tail-summary.mjs .deploy/tail.json`で集計する。接続に約9秒かかる。tailはeventを間引くので、件数も必ず見る。続けて呼ぶと取得できないことがあるため、requestの間に0.8秒ほど空ける。tailの出力はURLとheaderを含むので、`.deploy/`の外へ置かない。

## 本番データの移行(記録)

2026-12-30に、Cloud Run(Firestore・GCS)からWorkerへデータを移し終えた。結果は`docs/cloudflare-poc-results.md` 11章にある。移行のAPIとscriptは役目を終えたので削除した。中身が要るときは、削除したcommit(`edf4698`)の1つ前を見る。

## emailを別の人へ割り当て直す

Firebaseで同じemailのaccountを作り直すと、uidが変わる。D1の`users`には古いuidの行が残り、emailでのmember追加は古いuidへ権限を付ける。新しい人をmemberへ追加する前に、次の順で古いuidを片付ける。本番のデータを書き換えるので、ユーザーの許可を得て行う。

1. 古いuidを確かめる: `SELECT uid FROM users WHERE email = '<email>'`。
2. 古いuidだけがownerのprojectがあれば、先にプロジェクト管理画面で別のownerを追加する。
3. 古いuidの資格情報を失効させ、membershipと`users`の行を消す。`<now>`はISO 8601のUTC(例: `2026-12-30T00:00:00.000Z`)とする。

   ```sql
   UPDATE mcp_tokens SET revoked_at = '<now>' WHERE user_id = '<古いuid>' AND revoked_at IS NULL;
   UPDATE oauth_authorization_codes SET revoked_at = '<now>' WHERE user_id = '<古いuid>' AND consumed_at IS NULL AND revoked_at IS NULL;
   UPDATE oauth_grants SET revoked_at = '<now>' WHERE user_id = '<古いuid>' AND revoked_at IS NULL;
   DELETE FROM web_sessions WHERE uid = '<古いuid>';
   DELETE FROM project_members WHERE user_id = '<古いuid>';
   DELETE FROM users WHERE uid = '<古いuid>';
   ```

4. 新しい人に一度ログインしてもらい、`users`へ登録されてからmemberへ追加する。

SQLは`cloudflare/`で`WRANGLER_WRITE_LOGS=false pnpm exec wrangler d1 execute ltm-core --remote --config wrangler.deploy.production.json --command "<SQL>"`のように実行する。`WRANGLER_WRITE_LOGS=false`は、emailとuidをwranglerのログfileへ残さないためである。

## stateとCron

- ローカルのstate(D1・R2・DO)は`cloudflare/.wrangler/state`にある。最初からやり直すときは、`wrangler dev`を止めてからこのdirectoryを消す。
- Cron(`scheduled`)はローカルでは自動で動かない。試すときは`curl "http://localhost:8787/cdn-cgi/local/scheduled"`で呼ぶ。
