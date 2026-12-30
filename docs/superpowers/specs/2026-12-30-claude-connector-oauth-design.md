# Claudeカスタムコネクタ対応(OAuth callback)設計

- 日付: 2026-12-30
- 状態: 完了(2026-12-30に本番Workerへdeployし、実機で接続を確認)

## 1. 目的

claude.aiとClaudeデスクトップアプリの「カスタムコネクタ」から、`自動登録（DCR）`のまま`long-term-memory` MCPへ接続できるようにする。Cloudflare移行Phase 4では、認可境界の変更になるため対象外としていた。

## 2. 確認した事実

- web・Desktop・mobileのコネクタが使うcallbackは`https://claude.ai/api/mcp/auth_callback`の1つである([公式ドキュメント](https://claude.com/docs/connectors/building/authentication)、2026-12-30確認)。`claude.com`のcallbackは記載がない。
- PKCE S256を常に使う。public clientとして登録する。
- DCRで送るmetadataの一覧は公開されていない。`mcp-remote` 0.21.1に含まれるMCP SDKは、loopback以外のcallbackに`application_type: "web"`を付け、`mcp-remote`自身は`client_uri`・`software_id`・`software_version`も送る。
- 従来のDCRは、loopback以外のcallback、`native`以外の`application_type`、未知のmetadataをすべて400で拒否していた。

## 3. 決定

1. callbackは、従来のloopbackに加えて上のURLだけを、正規化前の文字列の完全一致で許可する。環境変数やwildcardでは広げない。
2. `application_type`は、loopbackでは`native`、コネクタでは`web`だけを受け付ける。省略は引き続き許可する。
3. 未知のmetadataは無視する(RFC 7591 section 2)。保存も応答もしない。既知のfieldの検証は緩めない。
4. 同意画面のCSP `form-action`には、再検証したcallbackのoriginだけを加える。コネクタでは`https://claude.ai`になる。
5. CIMDと、事前登録したOAuthクライアントには対応しない。DCRで足りる。

Cloud RunとWorkerは`src/lib`を共有するため、両方に同じ変更が入る。

## 4. 安全性

- 変わらないもの: `@okakam.net`のログイン、同意画面、CSRF、PKCE、scope(`mcp:access`)、tokenの期限とrotation、tool callごとのmembership確認。
- 変わるもの: tokenをAnthropic側が保持し、記憶の内容がAnthropicのサーバーを経由する。
- DCRの`client_name`は自己申告なので、同意画面の名前だけでは接続元を確かめられない。他人が始めた接続の同意を求められる恐れがあるため、利用手順に「自分で始めていない接続は許可しない」と書く。同意画面にも、検証済みcallbackのhostを「接続先」として表示し、同じ注意書きを添える(後続の修正で追加)。

## 5. 検証

- 自動test: callbackの完全一致と別表記の拒否、`application_type`の組み合わせ、未知fieldの無視、CSP、loopbackとの相互流用の拒否、workerdでの登録からtoken交換・`/api/mcp`・refreshまで。
- 実環境(2026-12-30): 本番Workerへdeployし、claude.aiから`自動登録（DCR）`で接続した。同意後にMCPの`initialize`が成功し、`list_projects`がproject 5件を返した。Claudeが登録時に送るmetadataは、現在の検証のまま受け付けられた。登録名は`Claude`だった。
- 未確認: token更新(access tokenは15分で切れる)後の継続利用と、`/settings/tokens`からの失効。
