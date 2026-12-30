import { describe, expect, test } from 'vitest';

import { hashOpaqueSecret } from '@/lib/oauth/crypto';
import type { OAuthStoreLike } from '@/lib/oauth/store-contract';
import type {
  OAuthAccessToken,
  OAuthAuthorizationCode,
  OAuthClient,
  OAuthGrantSummary,
  OAuthRefreshToken,
  OAuthTokenSet,
} from '@/lib/oauth/types';

/** 元は`tests/lib/oauth/sqlite-store.test.ts`。ルート(better-sqlite3)とworkerd(D1)で実行する。openは空のstoreを返す。 */
export type OAuthStoreOpener = () => Promise<OAuthStoreLike>;

export function client(): OAuthClient {
  return {
    id: 'client-1',
    client_id: 'client-1',
    client_name: 'Codex',
    redirect_uris: ['http://127.0.0.1/callback/abc'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    created_at: '2026-09-21T00:00:00.000Z',
  };
}

function authorizationCode(): OAuthAuthorizationCode {
  return {
    id: 'code-id',
    code_hash: hashOpaqueSecret('code-secret'),
    code_prefix: 'ltm_oac_code',
    user_id: 'user-1',
    client_id: 'client-1',
    grant_id: 'grant-1',
    redirect_uri: 'http://127.0.0.1/callback/abc',
    code_challenge: 'challenge',
    code_challenge_method: 'S256',
    scope: 'mcp:access',
    resource: 'https://ltm.okakam.net/api/mcp',
    created_at: '2026-09-21T00:00:00.000Z',
    expires_at: '2099-09-21T00:01:00.000Z',
    consumed_at: null,
    revoked_at: null,
  };
}

export function tokenSet(overrides: Partial<OAuthTokenSet> = {}): OAuthTokenSet {
  const grant: OAuthGrantSummary = {
    id: 'grant-1',
    user_id: 'user-1',
    client_id: 'client-1',
    client_name: 'Codex',
    scope: 'mcp:access',
    resource: 'https://ltm.okakam.net/api/mcp',
    created_at: '2026-09-21T00:00:00.000Z',
    last_used_at: null,
    revoked_at: null,
  };
  const accessToken: OAuthAccessToken = {
    id: 'access-1',
    token_hash: hashOpaqueSecret('access-secret'),
    token_prefix: 'ltm_oat_acce',
    user_id: 'user-1',
    client_id: 'client-1',
    grant_id: 'grant-1',
    scope: 'mcp:access',
    resource: grant.resource,
    created_at: grant.created_at,
    last_used_at: null,
    expires_at: '2026-09-21T00:15:00.000Z',
    revoked_at: null,
  };
  const refreshToken: OAuthRefreshToken = {
    id: 'refresh-1',
    token_hash: hashOpaqueSecret('refresh-secret'),
    token_prefix: 'ltm_ort_refr',
    family_id: 'family-1',
    user_id: 'user-1',
    client_id: 'client-1',
    grant_id: 'grant-1',
    scope: 'mcp:access',
    resource: grant.resource,
    created_at: grant.created_at,
    expires_at: '2026-10-21T00:00:00.000Z',
    last_used_at: null,
    replaced_at: null,
    revoked_at: null,
  };
  return { grant, accessToken, refreshToken, ...overrides };
}

export function defineOAuthStoreContract(name: string, open: OAuthStoreOpener): void {
  const run = async (fn: (store: OAuthStoreLike) => Promise<void>): Promise<void> => {
    const store = await open();
    try {
      await fn(store);
    } finally {
      await store.close?.();
    }
  };

  describe(`OAuth store契約: ${name}`, () => {
    test('client/codeを一回だけ消費する', () => run(async (store) => {
      await store.registerClient(client());
      await store.createTokenSet(tokenSet());
      await store.createAuthorizationCode(authorizationCode());

      await expect(store.getClient('client-1')).resolves.toMatchObject({ client_name: 'Codex' });
      await expect(store.consumeAuthorizationCode({
        codeHash: hashOpaqueSecret('code-secret'),
        clientId: 'client-1',
        redirectUri: 'http://127.0.0.1/callback/abc',
      })).resolves.toMatchObject({ user_id: 'user-1' });
      await expect(store.consumeAuthorizationCode({
        codeHash: hashOpaqueSecret('code-secret'),
        clientId: 'client-1',
        redirectUri: 'http://127.0.0.1/callback/abc',
      })).resolves.toBeNull();
    }));

    test('refreshをrotateし、family失効とrate limitを原子的に扱う', () => run(async (store) => {
      const first = tokenSet();
      await store.registerClient(client());
      await store.createTokenSet(first);
      const next = tokenSet({
        accessToken: { ...first.accessToken, id: 'access-2', token_hash: hashOpaqueSecret('access-next') },
        refreshToken: { ...first.refreshToken, id: 'refresh-2', token_hash: hashOpaqueSecret('refresh-next') },
      });

      await expect(store.rotateRefreshToken({
        refreshTokenHash: first.refreshToken.token_hash,
        clientId: 'client-1',
        resource: null,
        now: '2026-09-21T00:02:00.000Z',
        next,
      })).resolves.toMatchObject({ grant: { id: 'grant-1' } });
      await expect(store.findRefreshTokenByHash(first.refreshToken.token_hash)).resolves.toMatchObject({
        replaced_at: '2026-09-21T00:02:00.000Z',
      });

      await expect(store.rotateRefreshToken({
        refreshTokenHash: first.refreshToken.token_hash,
        clientId: 'client-1',
        resource: null,
        now: '2026-09-21T00:03:00.000Z',
        next,
      })).resolves.toBeNull();
      await expect(store.revokeRefreshTokenFamilyByHash(next.refreshToken.token_hash, '2026-09-21T00:04:00.000Z'))
        .resolves.toBe(true);
      await expect(store.findAccessTokenByHash(first.accessToken.token_hash)).resolves.toMatchObject({
        revoked_at: '2026-09-21T00:04:00.000Z',
      });
      await expect(store.findRefreshTokenByHash(next.refreshToken.token_hash)).resolves.toMatchObject({
        revoked_at: '2026-09-21T00:04:00.000Z',
      });

      const input = { bucket: 'token' as const, keyHash: 'key', limit: 2, windowSeconds: 600 as const, now: '2026-09-21T00:00:00.000Z' };
      await expect(store.takeRateLimit(input)).resolves.toBe(true);
      await expect(store.takeRateLimit(input)).resolves.toBe(true);
      await expect(store.takeRateLimit(input)).resolves.toBe(false);
      await expect(store.takeRateLimit({ ...input, now: '2026-09-21T00:11:00.000Z' })).resolves.toBe(true);
    }));

    test('同じcodeを同時に2回消費しても成功は1回だけ', () => run(async (store) => {
      await store.registerClient(client());
      await store.createTokenSet(tokenSet());
      await store.createAuthorizationCode(authorizationCode());
      const input = { codeHash: hashOpaqueSecret('code-secret'), clientId: 'client-1', redirectUri: 'http://127.0.0.1/callback/abc' };
      const results = await Promise.all([store.consumeAuthorizationCode(input), store.consumeAuthorizationCode(input)]);
      expect(results.filter((result) => result !== null)).toHaveLength(1);
    }));

    test('同じrefresh tokenを同時に2回rotateしても成功は1回だけ', () => run(async (store) => {
      const first = tokenSet();
      await store.registerClient(client());
      await store.createTokenSet(first);
      const next = (suffix: string) => tokenSet({
        accessToken: { ...first.accessToken, id: `access-${suffix}`, token_hash: hashOpaqueSecret(`access-${suffix}`) },
        refreshToken: { ...first.refreshToken, id: `refresh-${suffix}`, token_hash: hashOpaqueSecret(`refresh-${suffix}`) },
      });
      const rotate = (suffix: string) => store.rotateRefreshToken({
        refreshTokenHash: first.refreshToken.token_hash, clientId: 'client-1', resource: null, now: '2026-09-21T00:02:00.000Z', next: next(suffix),
      });
      const results = await Promise.all([rotate('a'), rotate('b')]);
      expect(results.filter((result) => result !== null)).toHaveLength(1);
      const issued = await Promise.all(['a', 'b'].map((suffix) => store.findRefreshTokenByHash(hashOpaqueSecret(`refresh-${suffix}`))));
      expect(issued.filter((token) => token !== null)).toHaveLength(1);
    }));

    test('refreshは期限切れ、別client、別resource、失効済みでは確保しない', () => run(async (store) => {
      const first = tokenSet();
      await store.registerClient(client());
      await store.createTokenSet(first);
      const next = tokenSet({
        accessToken: { ...first.accessToken, id: 'access-2', token_hash: hashOpaqueSecret('access-next') },
        refreshToken: { ...first.refreshToken, id: 'refresh-2', token_hash: hashOpaqueSecret('refresh-next') },
      });
      const base = { refreshTokenHash: first.refreshToken.token_hash, clientId: 'client-1', resource: null, now: '2026-09-21T00:02:00.000Z', next };
      await expect(store.rotateRefreshToken({ ...base, now: '2026-10-21T00:00:00.000Z' })).resolves.toBeNull();
      await expect(store.rotateRefreshToken({ ...base, clientId: 'client-2' })).resolves.toBeNull();
      await expect(store.rotateRefreshToken({ ...base, resource: 'https://evil.example/api/mcp' })).resolves.toBeNull();
      await expect(store.findRefreshTokenByHash(first.refreshToken.token_hash)).resolves.toMatchObject({ replaced_at: null, revoked_at: null });
      await expect(store.rotateRefreshToken({ ...base, resource: first.grant.resource })).resolves.toMatchObject({ grant: { id: 'grant-1' } });
      await expect(store.findAccessTokenByHash(hashOpaqueSecret('access-next'))).resolves.toMatchObject({ grant_id: 'grant-1' });
      expect((await store.listGrants('user-1'))[0].last_used_at).toBe('2026-09-21T00:02:00.000Z');
    }));

    test('grantが失効済みなら、失効の付いていないtokenも失効として扱い、rotateしない', () => run(async (store) => {
      const first = tokenSet();
      const revokedAt = '2026-09-21T00:01:00.000Z';
      await store.registerClient(client());
      await store.createTokenSet({ ...first, grant: { ...first.grant, revoked_at: revokedAt } });
      await expect(store.findAccessTokenByHash(first.accessToken.token_hash)).resolves.toMatchObject({ id: 'access-1', revoked_at: revokedAt });
      await expect(store.findRefreshTokenByHash(first.refreshToken.token_hash)).resolves.toMatchObject({ id: 'refresh-1', revoked_at: revokedAt });
      const next = tokenSet({
        accessToken: { ...first.accessToken, id: 'access-2', token_hash: hashOpaqueSecret('access-next') },
        refreshToken: { ...first.refreshToken, id: 'refresh-2', token_hash: hashOpaqueSecret('refresh-next') },
      });
      await expect(store.rotateRefreshToken({
        refreshTokenHash: first.refreshToken.token_hash, clientId: 'client-1', resource: null, now: '2026-09-21T00:02:00.000Z', next,
      })).resolves.toBeNull();
      await expect(store.findAccessTokenByHash(hashOpaqueSecret('access-next'))).resolves.toBeNull();
      await expect(store.findRefreshTokenByHash(hashOpaqueSecret('refresh-next'))).resolves.toBeNull();
    }));

    test('authorization transactionはcsrfが一致したときに一回だけ消費する', () => run(async (store) => {
      await store.registerClient(client());
      const transaction = {
        id: 'transaction-1', transaction_hash: hashOpaqueSecret('transaction-secret'), transaction_prefix: 'ltm_oatx_tra',
        client_id: 'client-1', redirect_uri: 'http://127.0.0.1/callback/abc', response_type: 'code' as const, scope: 'mcp:access' as const,
        resource: 'https://ltm.okakam.net/api/mcp', state: 'state-1', code_challenge: 'challenge', code_challenge_method: 'S256' as const,
        csrf_hash: hashOpaqueSecret('csrf'), user_id: null, created_at: '2026-09-21T00:00:00.000Z', expires_at: '2099-09-21T00:10:00.000Z',
        consumed_at: null, revoked_at: null,
      };
      await store.createAuthorizationTransaction(transaction);
      const input = { id: transaction.transaction_hash, csrfHash: transaction.csrf_hash, userId: 'user-1' };
      await expect(store.consumeAuthorizationTransaction({ ...input, csrfHash: hashOpaqueSecret('other') })).resolves.toBeNull();
      const results = await Promise.all([store.consumeAuthorizationTransaction(input), store.consumeAuthorizationTransaction(input)]);
      const consumed = results.filter((result) => result !== null);
      expect(consumed).toHaveLength(1);
      expect(consumed[0]).toMatchObject({ user_id: 'user-1', state: 'state-1' });
      expect(consumed[0]?.consumed_at).toEqual(expect.any(String));
      await expect(store.getAuthorizationTransaction(transaction.transaction_hash)).resolves.toMatchObject({ user_id: 'user-1' });
    }));

    test('access token失効とgrant失効は対象だけを一回だけ失効する', () => run(async (store) => {
      const first = tokenSet();
      await store.registerClient(client());
      await store.createTokenSet(first);
      await store.createAuthorizationCode(authorizationCode());
      await expect(store.revokeAccessTokenByHash(first.accessToken.token_hash, '2026-09-21T00:05:00.000Z')).resolves.toBe(true);
      await expect(store.revokeAccessTokenByHash(first.accessToken.token_hash, '2026-09-21T00:06:00.000Z')).resolves.toBe(false);
      await expect(store.findAccessTokenByHash(first.accessToken.token_hash)).resolves.toMatchObject({ revoked_at: '2026-09-21T00:05:00.000Z' });

      await expect(store.revokeGrant('user-2', 'grant-1', '2026-09-21T00:07:00.000Z')).resolves.toBe(false);
      await expect(store.revokeGrant('user-1', 'grant-1', '2026-09-21T00:08:00.000Z')).resolves.toBe(true);
      expect((await store.listGrants('user-1'))[0].revoked_at).toBe('2026-09-21T00:08:00.000Z');
      await expect(store.findRefreshTokenByHash(first.refreshToken.token_hash)).resolves.toMatchObject({ revoked_at: '2026-09-21T00:08:00.000Z' });
      await expect(store.consumeAuthorizationCode({
        codeHash: hashOpaqueSecret('code-secret'), clientId: 'client-1', redirectUri: 'http://127.0.0.1/callback/abc',
      })).resolves.toBeNull();
    }));

    test('rate limitはwindowごとに上限まで許可し、別keyは独立に数える', () => run(async (store) => {
      const input = { bucket: 'register' as const, keyHash: 'key-a', limit: 1, windowSeconds: 600 as const, now: '2026-09-21T00:00:00.000Z' };
      const results = await Promise.all([store.takeRateLimit(input), store.takeRateLimit(input)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      await expect(store.takeRateLimit({ ...input, keyHash: 'key-b' })).resolves.toBe(true);
    }));
  });
}
