import { afterEach, expect, test, vi } from 'vitest';

import { hashPat } from '@/lib/auth/pat-core';
import type { AuthStoreLike, TokenRecord } from '@/lib/auth/sql-store';
import { resolveMcpPrincipal } from '@/lib/mcp/principal-core';
import { OAuthProtocolError, type OAuthServiceCore } from '@/lib/oauth/service-core';

const PAT = 'ltm_valid-personal-access-token';
const OAUTH = 'ltm_oat_valid-oauth-access-token';

afterEach(() => {
  vi.unstubAllEnvs();
});

function token(overrides: Partial<TokenRecord> = {}): TokenRecord {
  return {
    id: 'token-1', user_id: 'user-1', token_hash: hashPat(PAT), token_prefix: PAT.slice(0, 12), label: 'ci',
    audience: 'mcp', created_at: '2026-12-01T00:00:00.000Z', last_used_at: null, expires_at: null, revoked_at: null,
    ...overrides,
  };
}

function deps(record: TokenRecord | null = token(), oauth: Partial<OAuthServiceCore> | null = null) {
  const authStore = {
    findTokenByHash: vi.fn(async (hash: string) => (record && record.token_hash === hash ? record : null)),
    touchToken: vi.fn(async () => undefined),
  };
  return { authStore, deps: { authStore: authStore as unknown as AuthStoreLike, oauth: oauth as OAuthServiceCore | null } };
}

function request(authorization?: string): Request {
  return new Request('https://example.test/api/mcp', { method: 'POST', headers: authorization ? { authorization } : {} });
}

function enableOAuth() {
  vi.stubEnv('AUTH_REQUIRED', '1');
  vi.stubEnv('MCP_OAUTH_ENABLED', '1');
  vi.stubEnv('MCP_PUBLIC_URL', 'https://example.test');
}

test('PATは注入したauthStoreで検証し、使用時刻を更新してpat principalを返す', async () => {
  const { authStore, deps: injected } = deps();
  await expect(resolveMcpPrincipal(request(`Bearer ${PAT}`), injected))
    .resolves.toEqual({ userId: 'user-1', credentialId: 'token-1', credentialKind: 'pat' });
  expect(authStore.findTokenByHash).toHaveBeenCalledWith(hashPat(PAT));
  expect(authStore.touchToken).toHaveBeenCalledWith('token-1', undefined, hashPat(PAT));
});

test('OAuth access tokenは注入したOAuth serviceで検証する', async () => {
  enableOAuth();
  const verifyAccessToken = vi.fn(async () => ({ userId: 'user-2', credentialId: 'grant-1', credentialKind: 'oauth' as const }));
  const { authStore, deps: injected } = deps(token(), { verifyAccessToken });
  await expect(resolveMcpPrincipal(request(`Bearer ${OAUTH}`), injected))
    .resolves.toEqual({ userId: 'user-2', credentialId: 'grant-1', credentialKind: 'oauth' });
  expect(verifyAccessToken).toHaveBeenCalledWith(OAUTH);
  expect(authStore.findTokenByHash).not.toHaveBeenCalled();
});

test('oauthがnullの配線ではOAuth access tokenを401にする', async () => {
  enableOAuth();
  const { deps: injected } = deps(token(), null);
  await expect(resolveMcpPrincipal(request(`Bearer ${OAUTH}`), injected)).rejects.toMatchObject({ status: 401 });
});

test('OAuthが無効な設定ではOAuth serviceを呼ばずに401にする', async () => {
  const verifyAccessToken = vi.fn();
  const { deps: injected } = deps(token(), { verifyAccessToken });
  await expect(resolveMcpPrincipal(request(`Bearer ${OAUTH}`), injected)).rejects.toMatchObject({ status: 401 });
  expect(verifyAccessToken).not.toHaveBeenCalled();
});

test('OAuth serviceが拒否したtokenはその401/403をそのまま返す', async () => {
  enableOAuth();
  const verifyAccessToken = vi.fn(async () => { throw new OAuthProtocolError('insufficient_scope', 'mcp:access is required'); });
  const { deps: injected } = deps(token(), { verifyAccessToken });
  await expect(resolveMcpPrincipal(request(`Bearer ${OAUTH}`), injected)).rejects.toMatchObject({ status: 403, code: 'insufficient_scope' });
});

test('credentialがなければstoreを読まずに401にする', async () => {
  const { authStore, deps: injected } = deps();
  await expect(resolveMcpPrincipal(request(), injected)).rejects.toMatchObject({ status: 401 });
  expect(authStore.findTokenByHash).not.toHaveBeenCalled();
});

test.each([
  ['Basic認証', `Basic ${PAT}`],
  ['ltm_以外のBearer', 'Bearer not-a-ltm-token'],
  ['自動棚卸し用token', 'Bearer ltm_auto_maintenance-token'],
  ['未登録のPAT', 'Bearer ltm_unknown-token'],
])('不正なcredential(%s)は401にする', async (_label, authorization) => {
  const { authStore, deps: injected } = deps();
  await expect(resolveMcpPrincipal(request(authorization), injected)).rejects.toMatchObject({ status: 401 });
  expect(authStore.touchToken).not.toHaveBeenCalled();
});

test.each([
  ['失効済み', token({ revoked_at: '2026-12-02T00:00:00.000Z' })],
  ['期限切れ', token({ expires_at: '2020-01-01T00:00:00.000Z' })],
])('%sのPATは401にする', async (_label, record) => {
  const { authStore, deps: injected } = deps(record);
  await expect(resolveMcpPrincipal(request(`Bearer ${PAT}`), injected)).rejects.toMatchObject({ status: 401 });
  expect(authStore.touchToken).not.toHaveBeenCalled();
});
