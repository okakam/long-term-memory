import { describe, expect, test } from 'vitest';

import { getOAuthAuthorizationPageCsp } from '@/lib/oauth/authorization-csp';

describe('OAuth authorization page CSP', () => {
  test('redirect URIのpathではなく動的loopback originだけをform-actionへ加える', () => {
    const csp = getOAuthAuthorizationPageCsp('http://127.0.0.1:53124/callback/codex');

    expect(csp).toContain("form-action 'self' http://127.0.0.1:53124");
    expect(csp).not.toContain('/callback/codex');
    expect(csp).not.toContain('?');
  });

  test('Claude Codeのlocalhost callbackはoriginだけをform-actionへ加える', () => {
    const csp = getOAuthAuthorizationPageCsp('http://localhost:53124/callback');

    expect(csp).toContain("form-action 'self' http://localhost:53124");
    expect(csp).not.toContain('/callback');
  });

  test('Claudeコネクタのcallbackはhttps://claude.aiだけをform-actionへ加える', () => {
    const csp = getOAuthAuthorizationPageCsp('https://claude.ai/api/mcp/auth_callback');

    expect(csp.split(';').map((part) => part.trim())).toContain("form-action 'self' https://claude.ai");
    expect(csp).not.toContain('auth_callback');
  });

  test.each([
    'https://claude.ai/other',
    'https://claude.com/api/mcp/auth_callback',
    'http://localhost:0/callback/codex',
    'http://localhost.example/callback/codex',
    'http://[::1]/callback/codex',
    'https://127.0.0.1/callback/codex',
    'http://127.0.0.1:0/callback/codex',
    'http://192.0.2.10/callback/codex',
  ])('許可されないredirect URI %s をCSPへ変換しない', (redirectUri) => {
    expect(() => getOAuthAuthorizationPageCsp(redirectUri)).toThrow();
  });
});
