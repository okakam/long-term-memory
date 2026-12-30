# long-term-memory 現行再現仕様書

この文書は、現在の `long-term-memory` を別環境で再現するための日本語の運用正本です。移行の設計判断と実装順序は、次の文書を補助資料として参照します。

- 設計: `docs/superpowers/specs/2026-09-19-cloud-run-firebase-gcs-firestore-design.md`
- 実装計画: `docs/superpowers/plans/2026-09-20-cloud-run-gcs-storage.md`
- GCP/Firebase CLI手順: `docs/google-cloud-cli-setup.md`

## 0. 開発コンテナとCLI

開発コンテナには Node.js 24、pnpm、Codex CLI、GitHub CLI、Google Cloud CLI（`gcloud`）、Firebase CLI、OpenSSH Server（`sshd`）、`nc`（`netcat-openbsd`）、`jq`、`xz-utils`を導入する。Turso CLIは使用しない。CLIの導入と認証手順は `docs/google-cloud-cli-setup.md` と `.devcontainer/README.md` を正本とする。

開発用 `sshd` はコンテナ起動時に root の PID 1 として foreground 起動し、ホストの `127.0.0.1:2222` からコンテナの `22` 番ポートへ接続できるようにする。パスワード・秘密鍵はイメージやリポジトリへ含めず、SSH認証は公開鍵の登録を前提とする。

VS Code Dev Containerでは`remote.autoForwardPorts=true`、`remote.autoForwardPortsSource="process"`を既定にして、Codex OAuthの動的loopback callback listenerを自動転送する。自動検出されない場合はログイン中のcallback portだけをPortsパネルから一時転送する。固定callback portやport rangeは公開しない。

`.devcontainer/devcontainer.json` の `shutdownAction` は `none` とし、VS Codeを閉じても開発コンテナを停止しない。不要になったコンテナは明示的に停止する。

Google Cloudのリソース作成・IAM・Workload Identity Federation・Secret Managerは `gcloud` コマンドで実行する。FirebaseのFirestore Rules/Indexes適用は `firebase deploy --only firestore` を使用する。サービスアカウントJSON、APIキー、PAT、maintenance tokenをDockerfile・ソース・実在`.env`へ記載しない。

## 1. 目的と確定方針

旧Vercel/Turso/Blob/Redis/Clerkデータは移行せず破棄し、Cloud Run・Firebase Authentication・Google Cloud Storage (GCS)・Cloud Firestoreを空の状態から構築する。Cloud SQL、Redis、Firebase StorageクライアントSDK、常駐worker、Cloud Schedulerは使わない。

運用費は「常時起動サービスの費用を発生させない」ことを目標にする。Cloud Runはscale to zero、FirestoreはStandard、GCSは従量課金のため、アクセス量・保存量・ログ量が増えれば完全な金額ゼロにはならない。Artifact Registryはタグなしイメージを作成から3日後に自動削除し、不要なビルド成果物の蓄積を抑える。予算アラートと利用上限を必ず設定する。

## 2. 実行構成

| 層 | 正本・役割 |
|---|---|
| Cloud Run | Next.js単一コンテナ。Invokerは公開、アプリ層で`AUTH_REQUIRED=1`を強制する。Node.js 24、1 vCPU、512 MiB、min 0、max 1、concurrency 1、region `asia-northeast1` |
| Firebase Authentication with Identity Platform | Webのemail/password・Google認証。`@okakam.net`だけを許可するBlocking FunctionsとCloud Run側の二重検証を使う |
| Firestore | project、membership、memory metadata、name index、tombstone、MCP PAT hash、OAuth client/grant/token hashの永続保存 |
| GCS | Markdown本文のimmutable object。keyは `<prefix>/<project_id>/memories/<name>/<sha256>.md` |
| `/tmp` SQLite | FTS5・KG・検索用の再構築可能cache。コンテナ再起動で消える前提 |
| MCP | サーバー名は `long-term-memory`。`POST /api/mcp`、17 tools、OAuth access tokenまたはPATを `Authorization: Bearer` で受け付ける。project scopeはtool inputで選ぶ |

Markdown本文が唯一の本文正本であり、FirestoreとSQLiteへ本文全文を永続保存しない。Firestoreのmemory metadataはGCS keyとhashを持ち、reindex時にGCS本文・hash・frontmatter・tombstoneを照合する。

## 3. 認証・認可

- ローカルは `AUTH_REQUIRED=0` で匿名開発を許可する。
- ローカルは `MCP_OAUTH_ENABLED=0` を既定とし、Firebase/Cloud Runのbrowser loginを要求せず再現テストできるようにする。本番OAuthをlocalへ持ち込まないことで、issuer、cookie、外部Identity Providerの設定混同を防ぐ。
- 本番は `AUTH_REQUIRED=1` とし、Firebase session cookieをHttpOnly・SameSite=Lax・Path=/で発行する。
- 本番のEmail/Password・Google認証は`@okakam.net`だけを許可する。Firebaseの`beforeUserCreated`・`beforeUserSignedIn`とCloud RunのFirebase Admin SDK principal検証で拒否する。
- Google OAuthの`hd=okakam.net`は表示上のヒントであり、認可判定には使わない。`user@sub.okakam.net`、類似ドメイン、メールアドレスなしは拒否する。
- Cloud RunのInvoker IAMは公開にし、Firebase session、OAuth access token、既存MCP PATによるアプリ層認証を必須にする。Cloud Run IAM認証を重ねるとブラウザのFirebase認証フローを遮断するため採用しない。
- API routeへ直接ID tokenを送る場合だけ `Authorization: Bearer <Firebase ID token>` を許可する。MCPはFirebase ID tokenではなくOAuth access tokenまたはMCP PATを使う。
- MCP OAuthはDCR、authorization code、PKCE S256、15分access token、30日refresh tokenを使い、Firebase sessionで本人確認した同意画面から発行する。DCRはscopeを省略可能とし、指定時は`mcp:access`だけを許可して登録responseには常に`mcp:access`を返す。`application_type`も省略可能とし、指定時はcallbackの種類と一致する値(loopbackは`native`、Claudeコネクタは`web`)だけを許可して登録responseへ返す。それ以外のscope/application typeは拒否し、未知のmetadataは無視する。loopback callbackはCodexの`http://127.0.0.1[:port]/<path>`とClaude Codeの`http://localhost[:port]/<path>`を使い、認可時はportだけ可変、hostとpathは完全一致とする。loopback以外では、Claudeのカスタムコネクタの`https://claude.ai/api/mcp/auth_callback`だけを完全一致で許可する。VS Code Dev Container内の利用ではprocessベースの自動port転送を使い、必要な場合は現在のcallback portだけを一時転送する。OAuthは `mcp:access` scopeだけを持ち、project roleをtokenへ複製しない。
- PAT本文は発行レスポンスで一度だけ返し、FirestoreにはSHA-256 hash、prefix、所有UID、期限、失効日時だけを保存する。OAuth client、authorization code、access/refresh tokenも本文を保存せずhashとprefixだけを保存する。
- project accessはtool invocationごとにFirestore membershipで判定する。`list_projects`は認証主体がowner/memberであるprojectを返し、空projectも含める。`list_projects`と`setup_client_environment`だけがproject指定を省略し、残り15 toolsは必須top-level `project_id`で対象を指定する。`__shared__` はread-onlyで、writeはcurator UIDのPAT principalと`LTM_MAINTENANCE_TOKEN`を満たすcuratorだけに限定し、OAuth credentialでは許可しない。
- Firestore client SDKからの直接read/writeは `firestore.rules` で全拒否し、Admin SDK経由だけでアクセスする。

## 4. 環境変数

実値は `.env.example` に書かず、Cloud RunではSecret ManagerまたはGitHub Actions environment secretから注入する。

### Cloud Run runtime

`LTM_STORAGE_DRIVER=cloud`、`AUTH_REQUIRED=1`、`MCP_OAUTH_ENABLED`、`PORT`、`LTM_GCS_BUCKET`、`LTM_GCS_PREFIX`、`FIREBASE_PROJECT_ID`、`NEXT_PUBLIC_FIREBASE_API_KEY`、`NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`、`NEXT_PUBLIC_FIREBASE_PROJECT_ID`、`NEXT_PUBLIC_FIREBASE_APP_ID`、`MCP_PUBLIC_URL`、`MCP_ALLOWED_ORIGINS`、`LTM_CURATOR_USER_ID`、`LTM_MAINTENANCE_TOKEN`、`LTM_AUTO_MAINTENANCE_TOKEN` を設定する。後者は通常project棚卸し専用で、curator PATやshared用maintenance tokenと共有しない。OAuth有効時は `MCP_OAUTH_ENABLED=1`、`AUTH_REQUIRED=1`、HTTPSの `MCP_PUBLIC_URL` を必須とする。

GCSとFirestoreへのアクセスはCloud RunランタイムサービスアカウントのIAMとApplication Default Credentialsを使う。Firebase Adminのservice account JSONをrepositoryやコンテナへコピーしない。

### ローカル

`LTM_STORAGE_DRIVER=local`、`AUTH_REQUIRED=0`、`MCP_OAUTH_ENABLED=0`、`LTM_LOCAL_USER_ID=local-user`、`PORT=3939`、`LTM_HOME=.long-term-memory` を使う。localのWeb/APIはこの合成UIDへ紐付け、Firebaseへ接続しない。Dev Containerは `.devcontainer/compose.yaml` を使用し、開発用のnamed volumeへNode.js依存関係・Codex・gcloud/Firebase CLI設定を保存する。

## 5. データ保存契約

### GCS

GCS objectはcontent hashを含むためimmutable writeを基本とする。adapterはkey traversal、absolute path、backslash、project scope外keyを拒否し、書き込みには`ifGenerationMatch=0`を付ける。本文のhashはGCS metadataにも記録する。

### Firestore

project document配下にmembers、memories、names、tombstonesを持つ。PATは`mcpTokens/<token_hash>`、OAuth client/grant/authorization code/access/refresh tokenはhashをdocument IDとしたOAuth collectionへ保存する。OAuth rate counterは固定windowとTTL metadataを持つが、TTL削除の遅延を認可やrate limitの正本にしない。memory/name/tombstoneとcredential失効の変更はtransactionで行う。document size、transaction size、batch write上限を超える移行対象はimport前に拒否する。

### SQLite

SQLiteは `/tmp/long-term-memory/index.db` に作成し、WAL、foreign key、FTS5 trigram、既存KG tableを使う。save/update/search/KGはcacheを利用するが、cacheが空でもGCSとFirestoreからreindexできる。SQLiteをバックアップや本文正本として扱わない。

## 6. API・MCP・UI

未ログイン時のOAuth `/sign-in` redirectは`MCP_PUBLIC_URL`を基準にし、受信`Request.url`や内部Host名を公開しない。
OAuth consentの`/oauth/authorize`では、transaction保存済みのredirect URIを再検証し、response CSPの`form-action`へloopback callbackのorigin (`http://127.0.0.1[:port]`又は`http://localhost[:port]`)、又はClaudeコネクタの`https://claude.ai`だけを加える。callback pathやqueryは追加しない。Next.jsの静的CSPはこのrouteを除外し、その他のrouteでは`form-action 'self'`を維持する。共通security headersは全routeへ適用する。

- `GET /api/health`: 認証不要のCloud Run health check。
- `/api/auth/session`: Firebase ID tokenを短期session cookieへ交換。余計なquery parameterは拒否。
- `/api/projects`、`/api/projects/:id/members`、`/api/auth/tokens`、`/api/memories/:id`: Firebase principalとFirestore membershipをservice呼び出し前に検証する。
- `/.well-known/oauth-protected-resource/api/mcp`、`/.well-known/oauth-authorization-server`、`/oauth/register`、`/oauth/authorize`、`/oauth/token`、`/oauth/revoke`: Codex向けDCR/PKCE OAuth endpoint。metadataとOAuth endpointは`Cache-Control: no-store`を返す。
- `/api/mcp`: queryなしのStreamable HTTP endpoint。`project_id` queryがあるrequestはHTTP 400で拒否する。`initialize`、`tools/list`、`list_projects`と`setup_client_environment`はproject scopeを取らず、それ以外の15 toolsはtop-level必須`project_id`を受ける。requestごとにOAuth access tokenまたはPATを検証し、projectを扱う15 toolsのinvocationごとにmembershipとtool別権限を再評価する。principal不在・無効はHTTP 401、認証済みtool callのmembership/role拒否はJSON-RPC tool error (`isError: true`) をHTTP 200で返す。失効済みgrantを拒否し、認証主体やproject stateをmodule globalへ保存しない。
- `/api/auth/oauth-grants`: Firebase session本人のOAuth接続一覧と失効だけを許可し、token本文・hash・refresh familyは返さない。
- `/dashboard`: Firebaseでログインした本人がアクセスできる範囲の利用状況を表示し、期間とprojectで絞り込む。
- `/projects`: Firebaseでログインした作成者がprojectを作成するとFirestore membershipの`owner`になる。ownerだけが登録済み許可ドメインのメールアドレスをmemberへ追加し、role変更・削除を行える。OAuth同意はmembershipを変更せず、MCP requestごとにmembershipを再評価する。ownerは通常project単位で自動棚卸しを有効化し、memory type別review日数とsession archive日数を設定できる。設定はversion付きで保存し、更新競合はHTTP 409として再読み込みを促す。初期状態はdisabledとする。
- プロジェクト管理画面の`/api/projects/:id/maintenance/history`はowner向けにeventとarchive一覧をページングし、選択した記憶のrevision metadataと現在hashを返す。本文・source URL・内部GCS keyは返さない。`/api/projects/:id/maintenance/restore`はsame-originとowner membershipを再確認してからrevisionを復元し、hash競合時はHTTP 409を返す。
- `__shared__`の履歴GETと`/api/projects/__shared__/maintenance/restore-requests`はcurator UIDだけに許可する。プロジェクト管理画面から共有restore requestを作成できるが、本文やrevision内容を直接書き込まない。共有curator jobはcurator PATと`LTM_MAINTENANCE_TOKEN`を専用curation registryで再検証し、現在hashとrevisionを照合してrequestを適用し、pending/succeeded/failedを記録する。
- Web UIは `/sign-in` と `/sign-up` をpublicにし、Firebase client SDKのemail/password・Google providerを使う。Firebase公開設定は `/api/auth/config` からno-storeで取得でき、client bundleへ秘密値を埋め込まない。共有scopeでは編集・削除を表示しない。

MCP toolsは次の17個を維持する。

`list_memories_by_type`、`search_by_tag`、`find_related`、`search_memories`、`get_memory`、`get_memory_index`、`remember_user_fact`、`remember_reference`、`remember_session_summary`、`remember_feedback`、`remember_project_fact`、`update_memory`、`forget_memory`、`link_memories`、`list_projects`、`setup_client_environment`、`reindex`。

`list_projects`で利用可能projectを確認してから、projectを扱う15 toolsでは同じcallのtop-level `project_id`へ対象slugを渡す。プロジェクト管理画面がprojectのallowlistとowner/member管理の正本であり、MCP接続ごとのproject設定はない。認証済み利用者の`list_projects`応答は`project_id`、`role`、`created_at`、`updated_at`のみを含み、`owner_user_id`は公開しない。

利用者が初期設定・更新を依頼した場合、`setup_client_environment`はMCP add/login完了後に`client: "claude-code"`又は`client: "codex"`で呼び、project_idは渡さない。schema_version、config_version、guide_markdown、SHA-256付きassetsを返し、呼び出し側agentがローカルへ適用する。Claude Codeはuser config directory、Codexはagent自身が`git rev-parse --show-toplevel`で解決したcurrent repositoryを対象にする。Cloud Runはclient filesystemへ書き込まない。プロジェクト管理画面のproject/member変更は手動で行い、curator/CI用PAT設定を通常clientへ適用しない。

## 7. 初期セットアップと旧環境の扱い

1. 旧Vercel Project、Blob、Turso、Clerk、Redisのデータは移行せず破棄する。
2. 旧providerのcredential、環境変数、GitHub連携を削除する。新しいCloud Run/Firebase/GCS/Firestoreの設定と混同しない。
3. Cloud Run、Firebase Authentication with Identity Platform、Firestore、GCSを新規作成し、空のプロジェクトと`@okakam.net`のsmoke用ユーザーを用意する。
4. `firebase deploy --project="$LTM_PROJECT_ID" --only functions`でAuth Blocking Functionsをデプロイし、Firebase Consoleでbefore user created / before user signed inの登録を確認する。
5. Cloud Run smokeでhealth、initialize、tools/list 17件、project_idなしのCodex setup（client、schema version、asset hashes、guide content）、save、search、get、update、link、reindex、deleteを確認する。renameはMCP公開tool対象外のため`CloudMemoryService`の回帰テストで確認する。
6. 初期データは新環境で作成し、以後のバックアップ・復旧手順をrepository外へ保存する。

## 8. CI/CD

`.github/workflows/cloud-run.yml` はPR作成時とPRブランチへのpush時にrootのtest・lint・production build・Docker build・built image上の`/api/health`起動確認に加えてFunctions専用のinstall・test・buildを実行し、runtime secretを渡さない。Next.jsは`next start`時にも`next.config.ts`を読み込むため、runner imageにはそこから参照するproject module依存を含める。Firebase Functionsの本番デプロイはFirebase CLIの認証済み操作としてCloud Run deployとは分離する。mainへのPRマージで発生するpush、またはmainブランチからのmanual dispatchだけがWorkload Identity Federationでdeployする。deploy jobは `production` Environmentを使い、verify完了後にProduction deployを1本だけ実行する。`GCP_PROJECT_ID`、`GCP_WORKLOAD_IDENTITY_PROVIDER`、`GCP_DEPLOY_SERVICE_ACCOUNT`、`GCP_RUNTIME_SERVICE_ACCOUNT` はGitHub Environment secretから読み、非秘密のFirebase/GCS/OAuth flagはEnvironment variables、maintenance tokenだけはSecret Manager secret参照でCloud Runへ注入する。Environmentの詳細は`docs/cloud-run-production-deployment.md`を参照する。

ローカルのsystemd user timer(Linux)又はlaunchd(macOS)が毎日01:00 UTCに`scripts/curator/run-curation.sh`を起動し、通常projectの自動棚卸しと共通記憶集約を順に実行する。publicリポジトリのためself-hosted runnerは登録せず、curatorのGitHub Actions workflowは置かない。wrapperのlockで定期実行と手動実行を直列化する。通常棚卸しはownerが有効化したprojectだけを専用`LTM_AUTO_MAINTENANCE_TOKEN`で処理する。shared集約はcurator PATと`LTM_MAINTENANCE_TOKEN`を使い、curator principalから読めるprojectのactive記憶を作成日時のUTC半開期間で全type（sessionを含む）読み、元projectを変更せず`__shared__`に`source_refs`付きで反映する。runnerは25件単位で全pageを処理し、各pageのoutcome確認後にのみ完了扱いとする。日次cursorとhash manifestは`__shared__`配下へ保存し、本文は保存しない。手動実行はUTC `YYYY-MM-DD`の`FROM_DATE`/`TO_DATE`を対で受ける。手動処理とdry-runは日次cursorを更新しない。手順は`docs/memory-automation.md`を正本とする。

deploy設定は `gcloud run deploy` の `--min 0 --max 1 --concurrency 1 --cpu 1 --memory 512Mi --timeout 300` を初期値とする。Cloud Run URL、PAT、Firebase設定はproduction environmentからsmokeへ渡し、OAuth tokenはCodex CLIのlogin storeで扱い、ログへ出力しない。flag offのPAT smoke後にだけOAuth flagをonへ切り替え、失敗時はoffへ戻してPAT経路を確認する。

## 9. 検証コマンド

依存ライブラリはNode.js 24・pnpm 11.1.3で管理する。現行の固定バージョンはNext.js / eslint-config-next 16.4.6、React / React DOM 19.3.0とする。これらはユーザー指定により最新安定版へ更新した。その他の依存範囲内の更新では`package.json`の範囲・固定指定を維持し、ルートと`functions/`それぞれの`pnpm-lock.yaml`へ解決済みバージョンを記録する。更新コマンドがmanifestの下限を書き換えた場合は元の指定へ戻し、lockfileを同期してからfrozen installを確認する。Functionsは`functions/pnpm-workspace.yaml`を持つ独立したworkspace rootとして、`--ignore-workspace`を付けずにCIと同じ`--ignore-scripts`でインストールする。間接依存の既知脆弱性は各`pnpm-workspace.yaml`の`overrides`で同じmajorの修正版へ上げる。2026-10-12の更新内容・検証結果は`docs/superpowers/plans/2026-10-12-dependency-update.md`を参照する。

```bash
pnpm install --frozen-lockfile
pnpm --dir functions install --frozen-lockfile --ignore-scripts
pnpm --dir functions test
pnpm --dir functions build
pnpm test
pnpm lint
pnpm exec tsc --noEmit
NODE_ENV=production pnpm build
git diff --check
docker compose -f .devcontainer/compose.yaml config --quiet
```

実環境へ接続するまで、Cloud Run smokeは「未実行」と報告する。旧データのmigration verifyは空スタート方針のため対象外とする。ローカルfake、unit test、production buildの成功だけで外部provider接続済みとは扱わない。
