# long-term-memory

Markdownを正本にする長期記憶アプリケーションです。Cloudflare Workers上のMCPサーバーを、Claude Code・Codex・Claudeアプリから利用できます。

## Codexから接続する

次のURLを一度だけ登録してOAuthログインします。`<公開URL>`は実際のhost名に置き換えます。公開URLは管理者に確認してください。利用可能なプロジェクトは`list_projects`で確認し、各tool callのtop-level `project_id`で対象を選びます。projectの作成とmember管理はプロジェクト管理画面(`/projects`)で行います。

```bash
codex mcp add long-term-memory \
  --url 'https://<公開URL>/api/mcp'
codex mcp login long-term-memory
```

ブラウザーでFirebaseログインと接続の同意を完了します。登録状態は`codex mcp list`で確認できます。詳しい運用手順は[Codex / Claude Code向けMCP設定](docs/post-mcp-setup.md)を参照してください。

## Claude Codeから接続する

Claude CodeもCodexと同じくOAuthで接続します。PAT本文を入力する必要はありません。

```bash
claude mcp add --transport http --scope user long-term-memory \
  'https://<公開URL>/api/mcp'
```

Claude Codeを起動して`/mcp`を開き、`long-term-memory`を選んで`Authenticate`を実行します。ブラウザでFirebaseログインと接続の同意を完了すると、Claude Codeがtokenを管理します。登録状態は`claude mcp list`又は`/mcp`で確認でき、接続は`/settings/tokens`の`OAuth 接続（Claude Code / Codex）`から失効できます。以前PAT付きで登録していた場合は、`claude mcp remove --scope user long-term-memory`で削除してから再登録してください。

接続後、Claude Codeで`setup_client_environment`を`{"client": "claude-code"}`で呼ぶと、skill・hook・`CLAUDE.md`ルールをユーザー設定へ配置する手順を取得できます。projectの選び方はCodexと同じで、`list_projects`で確認して各tool callの`project_id`で指定します。PATはcurator・CI・Cloud Run smokeなどの機械接続用です。

## ローカル開発

Node.js 24 (LTS)とpnpmを使います。Node.jsのバージョンは`.nvmrc`（現在`24.22.1`）を正本とし、nvmでは`nvm use`で切り替えます。GitHub Actionsは`node-version-file: .nvmrc`で同じ版を使い、Dev Containerのimage tagはテストで`.nvmrc`と一致することを検証します。

```bash
nvm install
nvm use
pnpm install --frozen-lockfile
pnpm --dir cloudflare install --frozen-lockfile
cp cloudflare/.dev.vars.example cloudflare/.dev.vars
pnpm --dir cloudflare dev
```

`.dev.vars`の`LTM_MAINTENANCE_TOKEN`と`LTM_AUTO_MAINTENANCE_TOKEN`には、ローカルで生成した乱数を入れます。画面とAPIは`http://localhost:8787`で開きます。別のterminalで`node cloudflare/scripts/dev-bootstrap.mjs`を実行すると、smoke用のprojectとPATができます。詳しい手順は[cloudflare/README.md](cloudflare/README.md)を参照してください。

## ドキュメント

- [現行再現仕様書](docs/reproduction-spec.md)
- [Cloudflare Workers版の開発・deploy・移行](cloudflare/README.md)
- [Google Cloud / Firebase初期設定](docs/google-cloud-cli-setup.md)(Firebase Authenticationの手順は現役。Cloud Runの手順は記録)
- [Cloud Run本番デプロイ](docs/cloud-run-production-deployment.md)(記録)
