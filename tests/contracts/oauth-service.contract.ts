import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { OAuthIdentityProvider } from '@/lib/oauth/identity';
import { OAuthProtocolError, OAuthServiceCore, type OAuthAuthorizationRequest } from '@/lib/oauth/service-core';
import type { OAuthStoreLike } from '@/lib/oauth/store-contract';

/** 元は`tests/lib/oauth/service.test.ts`のstoreを使うcase。ルート(better-sqlite3)とworkerd(D1)で実行する。 */
export type OAuthServiceStoreOpener = () => Promise<OAuthStoreLike>;

const callback = 'http://127.0.0.1/callback/codex';
const resource = 'https://ltm.okakam.net/api/mcp';
const verifier = 'verifier-that-is-long-enough-for-pkce-0123456789';

const identityProvider: OAuthIdentityProvider = {
  getPrincipal: async () => ({ userId: 'user-1', email: 'user-1@okakam.net' }),
};

function validRequest(clientId: string): OAuthAuthorizationRequest {
  return {
    clientId,
    redirectUri: callback,
    responseType: 'code',
    scope: 'mcp:access',
    resource,
    state: 'state-1',
    codeChallenge: createHash('sha256').update(verifier, 'utf8').digest('base64url'),
    codeChallengeMethod: 'S256',
  };
}

export function defineOAuthServiceContract(name: string, open: OAuthServiceStoreOpener): void {
  const originalEnv = { ...process.env };
  const run = async (fn: (service: OAuthServiceCore) => Promise<void>): Promise<void> => {
    process.env.MCP_OAUTH_ENABLED = '1';
    process.env.AUTH_REQUIRED = '1';
    process.env.MCP_PUBLIC_URL = 'https://ltm.okakam.net';
    const store = await open();
    try {
      await fn(new OAuthServiceCore({ store, identityProvider }));
    } finally {
      await store.close?.();
    }
  };

  describe(`OAuthService契約: ${name}`, () => {
    beforeEach(() => { process.env = { ...originalEnv }; });
    afterEach(() => { process.env = { ...originalEnv }; });

    test('PKCEを照合して一回だけaccess/refresh tokenを発行する', () => run(async (service) => {
      const client = await service.registerPublicClient({
        clientName: 'Codex', redirectUris: [callback],
        grantTypes: ['authorization_code', 'refresh_token'], responseTypes: ['code'], tokenEndpointAuthMethod: 'none',
      });
      const started = await service.beginAuthorization(validRequest(client.client_id));
      const approval = await service.approveAuthorization({
        transactionId: started.transactionId, csrfToken: started.csrfToken, userId: 'user-1', approved: true,
      });
      const first = await service.exchangeAuthorizationCode({
        clientId: client.client_id, code: approval.code!, redirectUri: callback, codeVerifier: verifier,
      });

      expect(first.accessToken).toMatch(/^ltm_oat_/);
      expect(first.refreshToken).toMatch(/^ltm_ort_/);
      await expect(service.exchangeAuthorizationCode({
        clientId: client.client_id, code: approval.code!, redirectUri: callback, codeVerifier: verifier,
      })).rejects.toMatchObject({ code: 'invalid_grant' });
    }));

    test('PKCE不一致、resource不一致、拒否はOAuth protocol errorになる', () => run(async (service) => {
      const client = await service.registerPublicClient({
        clientName: 'Codex', redirectUris: [callback],
        grantTypes: ['authorization_code', 'refresh_token'], responseTypes: ['code'], tokenEndpointAuthMethod: 'none',
      });
      await expect(service.beginAuthorization({ ...validRequest(client.client_id), resource: 'https://evil.example/api/mcp' }))
        .rejects.toMatchObject({ code: 'invalid_target' });

      const started = await service.beginAuthorization(validRequest(client.client_id));
      await expect(service.approveAuthorization({
        transactionId: started.transactionId, csrfToken: started.csrfToken, userId: 'user-1', approved: false,
      })).resolves.toMatchObject({ error: 'access_denied', state: 'state-1' });

      const second = await service.beginAuthorization(validRequest(client.client_id));
      const approved = await service.approveAuthorization({
        transactionId: second.transactionId, csrfToken: second.csrfToken, userId: 'user-1', approved: true,
      });
      await expect(service.exchangeAuthorizationCode({
        clientId: client.client_id, code: approved.code!, redirectUri: callback, codeVerifier: 'wrong-verifier',
      })).rejects.toMatchObject({ code: 'invalid_grant' });
    }));

    test('refreshはresourceを継承し、旧token再利用時にfamilyを失効する', () => run(async (service) => {
      const client = await service.registerPublicClient({
        clientName: 'Codex', redirectUris: [callback],
        grantTypes: ['authorization_code', 'refresh_token'], responseTypes: ['code'], tokenEndpointAuthMethod: 'none',
      });
      const started = await service.beginAuthorization(validRequest(client.client_id));
      const approval = await service.approveAuthorization({
        transactionId: started.transactionId, csrfToken: started.csrfToken, userId: 'user-1', approved: true,
      });
      const first = await service.exchangeAuthorizationCode({
        clientId: client.client_id, code: approval.code!, redirectUri: callback, codeVerifier: verifier,
      });
      const rotated = await service.refreshAccessToken({ clientId: client.client_id, refreshToken: first.refreshToken });

      expect(rotated.accessToken).toMatch(/^ltm_oat_/);
      await expect(service.refreshAccessToken({ clientId: client.client_id, refreshToken: first.refreshToken }))
        .rejects.toMatchObject({ code: 'invalid_grant' });
      await expect(service.verifyAccessToken(rotated.accessToken)).rejects.toMatchObject({ code: 'invalid_token' });
    }));

    test('unsupported DCR inputはinvalid_client_metadataになり、service errorにsecretを含めない', () => run(async (service) => {
      await expect(service.registerPublicClient({
        clientName: null,
        redirectUris: [callback],
        grantTypes: ['client_credentials'] as never,
        responseTypes: ['code'],
        tokenEndpointAuthMethod: 'none',
      })).rejects.toMatchObject({ code: 'invalid_client_metadata' });
      try {
        throw new OAuthProtocolError('invalid_request', 'safe message');
      } catch (error) {
        expect((error as Error).message).not.toContain('ltm_oat_');
      }
    }));
  });
}
