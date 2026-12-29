# 自動棚卸し・共通記憶集約の運用

## 実行の流れ

日次実行はローカルの定期実行(Linuxはsystemd user timer、macOSはlaunchd)で行います。毎日01:00 UTCに`scripts/curator/run-curation.sh`が通常projectの自動棚卸し(`run-maintenance.ts`)を実行してから、curator principalから読めるprojectの共通記憶集約(`run-dated-curation.ts`)を実行します。通常棚卸しが失敗しても共有集約は実行し、全体は失敗で終えます。各stepには専用credentialだけを渡し、通常棚卸しへcurator PATと`LTM_MAINTENANCE_TOKEN`を、共有集約へ`LTM_AUTO_MAINTENANCE_TOKEN`を渡しません。

curatorはGitHub Actionsで実行しません。このrepositoryはpublicで、self-hosted runnerを登録すると外部PRのworkflowがrunner上で任意のcodeを実行できるためです。ローカルではログイン済みの`claude` CLI(サブスクリプション)を使い、Anthropic API keyは使いません。wrapperは`~/.local/state/ltm-curator/run.lock`で定期実行と手動実行の重複を防ぎます。lockは持ち主のpidを記録し、強制終了や停電で残ったlockは次の実行が引き取ります(pidの記録がないlockは12時間後)。

通常projectの棚卸しはプロジェクト管理画面(`/projects`)でownerが有効化したprojectだけを対象にします。初期値はdisabledです。この画面ではmemory type別review周期とsession archive日数をprojectごとに変更できます。`__shared__`は通常棚卸しの対象外です。

通常棚卸しrunnerは`LTM_AUTO_MAINTENANCE_TOKEN`で専用MCP registryへ接続します。Claudeは標準入力で受けたsnapshotを確認してproposalだけを返し、trusted Node runnerがschema、memory hash、出典引用を検証してから`maintenance_apply`を呼びます。公開URLを取得する場合はHTTPS、公開IP、最大3回redirect、10秒、展開後1 MiBの制限を適用します。生のmodel出力、本文、URL、tokenはActions logへ書きません。

### 提案が反映される条件

`maintenance_apply`は次の操作だけを、条件を満たすときに反映します。条件はClaudeへの指示(`run-maintenance.ts`の`PROPOSAL_PROMPT`)にも同じ内容で書いてあり、`src/lib/maintenance/service-core.ts`を変えたら両方を直します。試運転はこの判定を通らないので、試運転の提案数は実際の反映数より多くなることがあります。

| 操作 | 条件 |
|---|---|
| 置き換えによるアーカイブ(`superseded`) | 有効な記憶が対象を`supersedes`に指定し、提案が対象とその記憶の両方を引用していて、confidenceが0.9以上。`session`は`session`以外の置き換え先になれない。対象が置き換え先より後に更新されていれば反映しない |
| 保管期限によるアーカイブ(`session_aged`) | `session`で、設定した保管日数を過ぎている |
| 見直し日の更新(`review`) | 本文は変えない。`confirmed`はconfidenceが0.9以上で、全てのURL出典を引用している |
| 切れたリンクの削除(`prune_links`) | 30日以上、同名の記憶が存在しない |

どちらのアーカイブも、次の場合は反映しません。

- 対象が`supersedes`に指定した古い記憶がまだ有効なとき。先に消すと、古い記憶の「置き換え済み」表示が外れて現役に見えるためです。runnerは作成が古い順に反映するので、連鎖は古い側から片付きます。
- ownerが復元したことのある記憶。残すと決めたものとして、以後は自動でアーカイブしません。片付けるときは手動で削除します。

本文の修正、統合、完了・期限切れによるアーカイブは自動では行いません。有効な内容を失う提案をserverで見分けられないためで、提案の形式(`src/lib/maintenance/proposal.ts`)が受け付けません。再開するときは、失う内容を検出する条件とテストを先に用意します。

置き換えた記憶を早く片付けたいときは、新しい記憶の`supersedes`に古い記憶の名前を指定してください。指定がない`project`の記憶は残り、`session`は保管日数を過ぎてから片付きます。

### Claudeの隔離と完了判定

両runnerは`scripts/curator/claude-runner.ts`だけを通してClaude CLIを起動します。

- 記憶は標準入力で渡します。道具(`--tools ""`)、MCP server、ユーザー設定・hook(`--setting-sources ""`)、会話の保存を使わないので、記憶に埋め込まれた指示があってもファイルの読み書きやcommand実行はできません。作業directoryは空の一時directoryです。
- 環境変数は`HOME`・`PATH`・proxyなど起動に要る名前だけを渡し、`LTM_*`や他serviceの認証情報、`ANTHROPIC_API_KEY`は渡しません。
- modelは`opus`、effortは`high`に固定し、ユーザー設定の変更に左右されないようにします。
- 出力形式はproposalのJSON Schemaで伝えます。schemaを伝えないと、modelが独自のfieldで返した提案を検証で全て捨てることになります。
- 終了codeが0で、応答が1件だけ、`subtype=success`、`is_error=false`、`stop_reason=end_turn`、結果がJSON配列のときだけ成功とします。`[]`は「提案なし」、それ以外は失敗です。
- 5分の時間切れ・出力512 KiB超過・runner停止のときは、Claudeのprocess groupごと止めます(TERMの5秒後にKILL)。正常終了後に残った子processも止めます。

共通記憶集約はcurator PATと`LTM_MAINTENANCE_TOKEN`を使用し、通常棚卸し用`LTM_AUTO_MAINTENANCE_TOKEN`は使いません。専用curation registryは5 tools(`report_run`を含む)だけを公開し、PATのUIDとmaintenance tokenをrequestごとに確認します。source projectのactive記憶を作成日時順に25件ずつ全page読み、sessionを含む全typeを候補にします。archivedは除外し、反映時にも現在statusとhashを確認します。Claudeは標準入力のsnapshotからJSON proposalだけを返し、MCP書き込みtoolは使えません。Node runnerがschema、source manifest、引用範囲、hash、capを確認してから反映します。source memoryとproposal memoryの全フィールドを共有前に機密情報filter(`src/lib/curation/sharing-filter.ts`)へ通します。filterは秘密鍵、主要serviceと`ltm_`のtoken、JWT、`password=`などの代入、URL内の認証情報、メールアドレス、ローカル・内部URL、private IPv4を検出します。既知の形しか検出できないので、機密でないことの保証にはなりません。元記憶は変更せず、共通記憶には`source_refs`を残します。共有上限40件に達した候補はID/hashだけを保留領域へ記録し、次の日次実行で再評価します。反映時にsource hashが変わった候補も現在のactive記憶とhashで保留し、次回以降に再評価します。既存記憶を完全削除して枠を作ることはありません。

日次cursorはprojectごとに`__shared__`配下のFirestore metadataへ保存します。初回はactive記憶の全履歴、以後は前回cursorから固定されたrun開始時刻までを処理します。本文をcursor/manifestへ保存しません。各pageのsource hashに対する全outcomeを記録し、全pageのsnapshotとoutcomeが完了したschedule runだけがcursorを進めます。途中失敗時はそのprojectを未完了のまま残し、次回runで再試行します。

## 手動実行

ローカルでは`DRY_RUN=1 GITHUB_EVENT_NAME=workflow_dispatch ~/.local/libexec/ltm-curator/run-curation.sh`のように環境変数で上書きして実行します。設定ファイルの値より実行時の`DRY_RUN`が優先されます。`GITHUB_EVENT_NAME`を`schedule`以外にすると手動実行扱いになり、日次cursorを更新しません。手動実行は書き込みを避けるため`DRY_RUN=1`から始めてください。共有集約の期間を指定する場合、UTC `YYYY-MM-DD`の`FROM_DATE`と`TO_DATE`を両方指定します。範囲は`FROM_DATE`当日00:00 UTCを含み、`TO_DATE`当日00:00 UTCを含まない半開区間です。片方だけの指定や存在しない日付、空範囲は拒否します。空欄の場合は初回全履歴（以後は日次cursor）を基準とします。

手動write実行でも日次cursorは変更しません。dry-runはproposal作成までで、記憶の変更、outcome checkpoint、cursor更新を行いません(下記の実行報告だけは記録します)。スケジュール実行だけが完了したprojectのcursorを進めます。再実行やbackfillは安定したoperation IDと`source_refs`で重複登録を避けます。project単位でsnapshot・Claude・applyに失敗した場合、そのprojectのcursorは進めません。

## ローカル定期実行

Linuxでは`systemd/ltm-curator.service`と`systemd/ltm-curator.timer`、macOSでは`launchd/com.user.ltm-shared-curator.plist`を使います。`install.sh`が`uname`で選び、`LTM_CURATOR_SCHEDULER=systemd|launchd`で上書きできます。runnerはinstall時のrepository checkoutのcodeを実行するため、mainを追う専用checkoutからinstallし、更新時は`git pull`と`pnpm install --frozen-lockfile`の後にinstall scriptを再実行してください。

`scripts/curator/install.sh --check`は何も変更せずに、installしたコピーとcheckoutの差、checkoutと`origin/main`の差(curatorが使うpathだけ)を調べます。終了codeは0が最新、1が要更新、2が`origin/main`を確認できなかったことを表します。installしたwrapperは実行のたびにこれを呼び、結果をlogと実行報告へ出します。古くても実行は止めません。

### Linux(systemd user timer)

本番Cloud Runへ接続する場合は`LTM_MODE=remote`とし、設定ファイルへ`MCP_PUBLIC_URL`、curator UIDのPAT(`LTM_MCP_TOKEN`)、`LTM_MAINTENANCE_TOKEN`、`LTM_AUTO_MAINTENANCE_TOKEN`を設定します。後者2つはSecret Managerの`ltm-maintenance-prod`、`ltm-auto-maintenance-prod`と同じ値です。値を画面やlogへ出さず、設定ファイルは`chmod 600`にします。`CLAUDE_BIN`はログイン済みClaude CLIの絶対pathとし、`LTM_CURATOR_PATH`にnode・pnpm・claudeのdirectoryを含めます。

```bash
CLAUDE_BIN="$(command -v claude)" scripts/curator/install.sh
systemctl --user daemon-reload
systemctl --user enable --now ltm-curator.timer
systemctl --user list-timers ltm-curator.timer
```

timerは毎日01:00 UTC(日本時間10:00)に実行し、`Persistent=true`により停止中に過ぎた実行は次回起動後に1回実行します。ログアウト中も動かすには`loginctl enable-linger "$USER"`を有効にします。結果は`~/.local/state/ltm-curator/systemd.{out,err}.log`と`journalctl --user -u ltm-curator.service`で確認し、すぐ試す場合は`systemctl --user start ltm-curator.service`を使います。

### macOS(launchd)

macOSでは日次curationをユーザーのローカルMCPまたはCloud Runへ接続できます。repositoryの依存関係をinstallし、`.env.example`と同じローカルserver設定でMCP serverを起動してください。設定ファイルを用意します。

```bash
mkdir -p "$HOME/.config/ltm-curator"
cp scripts/curator/env.example "$HOME/.config/ltm-curator/env"
chmod 600 "$HOME/.config/ltm-curator/env"
```

`LTM_MODE=local`では接続先を`localhost`、`127.0.0.1`、`[::1]`に限定します。`LTM_MAINTENANCE_TOKEN`にはローカルserverの同名設定と同じ値を入れ、Claude CLIの絶対pathを`CLAUDE_BIN`へ、`pnpm`とClaude CLIを含むdirectoriesを`LTM_CURATOR_PATH`へ設定してください。local modeではPATを使わず、`LTM_MCP_TOKEN`は空欄のままで構いません。

初期状態の`DRY_RUN=1`は読み取り・proposal生成だけを行います。自動書き込みを有効にする場合は、設定ファイルで`DRY_RUN=0`に変更し、`CLAUDE_BIN`を指定して次を実行します。

```bash
CLAUDE_BIN="$(command -v claude)" scripts/curator/install.sh
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.user.ltm-shared-curator.plist"
```

launchdはmacOSのローカル時刻10:00に実行します。変更後にrunnerを更新するときはinstall scriptを再実行し、既存LaunchAgentをbootoutしてからbootstrapし直してください。Cloud Runを使う`LTM_MODE=remote`ではHTTPSの`MCP_PUBLIC_URL`、curator UIDのPAT、`LTM_MAINTENANCE_TOKEN`が必要です。curatorのGitHub Actions workflowは置かず、日次write実行はローカルのsystemd timer・launchdだけで行います。試験実行は設定ファイルの`DRY_RUN=1`で行い、`systemctl --user start`の呼び出し元環境変数はserviceへ渡らない点に注意してください。`LTM_MAINTENANCE_TOKEN`をSecret Managerへ登録するときは末尾改行を含めないでください(`printf '%s'`を使う)。改行が入るとCloud Run側の照合が一致せず、curation modeが`403 curator access required`になります。

## Secret設定

自動棚卸し専用tokenはランダムな長いsecretを1つ生成し、同じ値をCloud Run Secret Manager、GitHub repository secret(Cloud Run smoke用)、ローカルcuratorの設定ファイルに登録します。値をrepository、`.env`、issue、workflow logへ貼らないでください。

1. Secret Managerにtoken値を登録し、Cloud Run runtime service accountへ対象secretの`Secret Manager Secret Accessor`を付与します。
2. GitHub repository secret `LTM_AUTO_MAINTENANCE_TOKEN`に同じ値を登録します。Cloud Run deploy後のsmokeだけが読みます。ローカルcuratorの設定ファイル(`~/.config/ltm-curator/env`)にも同じ値を設定します。
3. GitHub production Environment variable `GCP_SECRET_LTM_AUTO_MAINTENANCE_TOKEN`にSecret Managerのsecret名を登録します。
4. Production deploy後、Cloud Run revisionの`LTM_AUTO_MAINTENANCE_TOKEN`がSecret Manager version `latest`を参照していることを確認します。token値を画面やlogから読み返しません。

従来のshared curator PATと`LTM_MAINTENANCE_TOKEN`は別credentialのままにします。通常棚卸しへ共有maintenance tokenやcurator PATを渡しません。共有集約にはcurator PATとmaintenance tokenを渡します。PAT失効やtoken rotation時はGitHub secret、Secret Managerのversion、ローカルcuratorの設定ファイルを同じ更新作業で切り替えます。

## 履歴と復元

プロジェクト管理画面(`/projects`)からownerが自動棚卸し設定、最新処理status、archive、revisionを確認できます。project memoryの復元はrevisionを選択して実行します。設定更新はversion競合を検出し、記憶復元は現在hash競合をHTTP 409で返します。shared履歴と復元requestはcurator UIDだけが扱えます。共有の復元ボタンはpending requestを作るだけで、次のscheduleまたはmanual writeのcuration jobがcurator PATとmaintenance tokenを再検証してから適用します。dry-runでは適用しません。読み取り・revision確認・適用時の一時障害は`pending`を保ち、次のwrite実行で再試行します。現在hashの不一致、memory消失、revision消失、CAS競合など安全に再試行できないrequestは`failed`として記録します。

履歴APIはevent、revision hash、operation ID、memory ID、理由コードだけを返します。本文、source URL、GCS object keyはブラウザへ返しません。自動棚卸しと共通集約は完全削除を行いません。利用者による手動の完全削除は従来どおりです。

## 稼働状況の確認

各runnerは実行の終わりに専用registryの`report_run`を呼び、成否・試運転か・反映数と、コピーが最新かだけを利用履歴へ記録します。project名、記憶本文、失敗の詳細は送りません。報告できなくても実行結果は変わりません。

Dashboard(`/dashboard`)の「アラート」R6に、通常棚卸しと共有集約の状態を別々に表示します。最終実行・最終成功は、選択した期間とその前の同じ長さの期間から探します。利用件数には含めません。

| 表示 | 意味 |
|---|---|
| 正常 | 最後の実行が書き込みありで成功した。変更が0件でも正常です |
| 試運転中 | 最後の実行が`DRY_RUN=1`で成功した。記憶は変更されていません |
| 最後の実行が失敗 | runnerが失敗を報告した。ローカルのlogを確認します |
| 2日以上実行の報告がありません | timerの停止、PATHや認証の問題などでrunnerが最後まで動いていません |
| 実行の報告がありません | 期間内に一度も報告がない |

コピーが古いときは「R6 棚卸し用コピー: 古いため更新が必要」も表示します。専用checkoutで次を実行してください。

```bash
git pull --ff-only
pnpm install --frozen-lockfile
CLAUDE_BIN="$(command -v claude)" scripts/curator/install.sh
scripts/curator/install.sh --check
```

## 失敗の確認

- 通常棚卸しのsummaryはproject数、適用数、skip数、`rejected`(形式・引用・hashの検証で捨てた提案の数)、失敗数だけを出します。検証に合わない提案はその1件だけを捨て、同じprojectの他の提案は処理を続けます。`failed`が1以上なら通常棚卸しを失敗扱いにし、共有集約は続行します。
- 通常棚卸しでprojectの処理が失敗すると、stderrのlog(Linuxは`~/.local/state/ltm-curator/systemd.err.log`)へ`maintenance failed: project="…" stage=… reason=…`を1行ずつ出します。決まったcodeだけを出し、記憶本文、URL、modelの出力、例外の内容は出しません。`stage`は`list_projects`・`snapshot`・`sources`・`proposal`・`apply`です。
  - MCP: `request_failed`(通信・応答の異常)、`tool_rejected`(serverが拒否)、`invalid_response`(応答の形が違う)、`settings_changed`(実行中に棚卸し設定が変わった)
  - Claude CLI: `input_too_large`、`output_too_large`、`spawn_failed`、`timeout`、`exit_nonzero`、`response_invalid`、`response_error`、`response_incomplete`(途中で切れた、または拒否)、`result_not_json`、`result_not_array`
  - `unexpected`: 上記以外。runnerの不具合を疑います
- 共有集約のsummaryの`candidates`は検証を通った提案、`rejected`は形式・引用・hashの検証で捨てた提案の数です。`candidates`が0で`rejected`が多い状態が続く場合は、modelの出力形式を疑います。
- 共有集約が失敗した場合、日次cursorは未完了projectで進みません。次回の定期実行で再試行します。
- 共有restore requestの読み取り・revision確認・適用で一時障害が起きた場合はrequestをpendingのまま保ち、runnerは結果checkpointを送らず次のwrite実行で再試行します。hash/revision競合など安全に再試行できない状態はrequestをfailedとしてプロジェクト管理画面へ表示します。
- URL取得の失敗・曖昧な根拠・矛盾は候補を変更せず、再確認予定にします。
- `LTM_AUTO_MAINTENANCE_TOKEN`が欠落・無効なら通常棚卸しjobが失敗します。共有集約tokenの代替にはしません。
- runnerのraw Claude stdoutやstderrはlogへ出しません。原因調査にはsafe summary、systemd・launchdのlogと終了status、memory IDと監査eventを使います。

## ローカル受入

```bash
pnpm exec vitest run tests/curator/claude-runner.test.ts tests/curator/run-curation-wrapper.test.ts tests/curator/install-check.test.ts tests/curator/maintenance-runner.test.ts tests/curator/dated-curation.test.ts tests/deploy/memory-maintenance.test.ts tests/deploy/dated-curation.test.ts tests/curator/curator-skill.test.ts
pnpm test
pnpm lint
pnpm exec tsc --noEmit
NODE_ENV=production pnpm build
```

Cloud Run/Firebase/GCS/Firestoreの実環境smokeは、GitHub secrets、opt-in smoke project、Firebase identity、GCP IAMの設定後に行います。repository内のテスト成功を実環境受入完了として扱いません。
