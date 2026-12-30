import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { OAuthAuthorizationPage, renderOAuthAuthorizationPage } from '@/components/OAuthAuthorizationPage';

test('OAuth同意画面は安全なPOST formを維持し認証shellを描画する', () => {
  const html = renderOAuthAuthorizationPage({
    transactionId: 'ltm_oatx_test',
    csrfToken: 'csrf-token',
    clientName: '<Codex>',
    scope: 'mcp:access',
    redirectUri: 'http://127.0.0.1:53124/callback/codex',
  });

  expect(html).toContain('class="oauth-shell"');
  expect(html).toContain('method="post" action="/oauth/authorize"');
  expect(html).toContain('name="transaction_id" value="ltm_oatx_test"');
  expect(html).toContain('name="csrf_token" value="csrf-token"');
  expect(html).toContain('name="decision" value="approve"');
  expect(html).toContain('&lt;Codex&gt;');
});

test.each([
  ['https://claude.ai/api/mcp/auth_callback', 'claude.ai'],
  ['http://127.0.0.1:53124/callback/codex', '127.0.0.1（この端末のアプリ）'],
  ['http://localhost:53124/callback', 'localhost（この端末のアプリ）'],
])('OAuth同意画面はclientの自己申告名とは別に、検証済みcallbackの接続先を示す: %s', (redirectUri, destination) => {
  const props = { transactionId: 't', csrfToken: 'c', clientName: 'Claude', scope: 'mcp:access', redirectUri };
  for (const html of [renderOAuthAuthorizationPage(props), renderToStaticMarkup(OAuthAuthorizationPage(props))]) {
    expect(html).toContain(`<span>接続先</span><code>${destination}</code>`);
    expect(html).toContain('自分で始めた接続でなければ、許可しないでください。');
  }
});

test('OAuth同意画面は許可していないcallbackでは描画しない', () => {
  expect(() => renderOAuthAuthorizationPage({
    transactionId: 't', csrfToken: 'c', clientName: 'Claude', scope: 'mcp:access', redirectUri: 'https://evil.example/callback',
  })).toThrow();
});
