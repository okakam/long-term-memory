import type { ReactElement } from 'react';

import { callbackDestination, type OAuthAuthorizationPageProps } from '@/lib/oauth/authorization-page';

// 文字列版はWorkerからも使うため`src/lib/oauth/authorization-page.ts`に置く。
export { renderOAuthAuthorizationPage, type OAuthAuthorizationPageProps } from '@/lib/oauth/authorization-page';

export function OAuthAuthorizationPage({ transactionId, csrfToken, clientName, scope, redirectUri }: OAuthAuthorizationPageProps): ReactElement {
  return (
    <main className="oauth-shell">
      <section className="oauth-card">
        <p className="oauth-eyebrow">Long term memory</p>
        <h1>MCP接続を許可</h1>
        <p className="oauth-client"><strong>{clientName}</strong> が long-term-memory MCP への接続を要求しています。</p>
        <p className="oauth-scope"><span>付与される範囲</span><code>{scope}</code></p>
        <p className="oauth-scope"><span>接続先</span><code>{callbackDestination(redirectUri)}</code></p>
        <p className="oauth-note">自分で始めた接続でなければ、許可しないでください。project membershipとtool権限は、MCPリクエストごとに再確認されます。</p>
        <form className="oauth-actions" method="post" action="/oauth/authorize">
          <input type="hidden" name="transaction_id" value={transactionId} />
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <button className="oauth-approve" type="submit" name="decision" value="approve">許可</button>
          <button type="submit" name="decision" value="deny">拒否</button>
        </form>
      </section>
    </main>
  );
}
