import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { createPat } from '@/lib/auth/pat-core';
import { resolveMcpPrincipal } from '@/lib/mcp/principal-core';
import { handleMcpPost } from '@/lib/mcp/session-core';
import { OAuthServiceCore, type OAuthAuthorizationRequest } from '@/lib/oauth/service-core';
import { SqliteOAuthStore } from '@/lib/oauth/sqlite-store';

import { openAuthDb } from '../../support/auth-db';
import type { LocalIndexStore } from '../../support/local-index';
import { createMcpTestDeps, mcpRequest, type McpTestDeps } from '../../support/mcp';

const callback = 'http://127.0.0.1/callback/codex';
const verifier = 'verifier-that-is-long-enough-for-pkce-0123456789';
const resource = 'https://example.test/api/mcp';

let env: McpTestDeps;
let oauth: OAuthServiceCore;
let oauthDb: LocalIndexStore;

beforeEach(async () => {
  vi.stubEnv('AUTH_REQUIRED', '1');
  vi.stubEnv('MCP_OAUTH_ENABLED', '1');
  vi.stubEnv('MCP_PUBLIC_URL', 'https://example.test');
  oauthDb = openAuthDb();
  oauth = new OAuthServiceCore({ store: new SqliteOAuthStore(oauthDb), identityProvider: { getPrincipal: async () => null } });
  env = await createMcpTestDeps({ oauth });
  await env.authStore.createProject('secure-project', 'owner-1');
  await env.authStore.addMember('secure-project', 'member-1', 'member');
});

afterEach(() => {
  vi.unstubAllEnvs();
  env.close();
  oauthDb.close();
});

async function createOAuthToken(oauth: OAuthServiceCore, userId: string): Promise<string> {
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  const input: OAuthAuthorizationRequest = {
    clientId: '',
    redirectUri: callback,
    responseType: 'code',
    scope: 'mcp:access',
    resource,
    state: null,
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
  };
  const client = await oauth.registerPublicClient({
    clientName: `client-${userId}`,
    redirectUris: [callback],
    grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'],
    tokenEndpointAuthMethod: 'none',
  });
  const started = await oauth.beginAuthorization({ ...input, clientId: client.client_id });
  const approval = await oauth.approveAuthorization({
    transactionId: started.transactionId,
    csrfToken: started.csrfToken,
    userId,
    approved: true,
  });
  const token = await oauth.exchangeAuthorizationCode({
    clientId: client.client_id,
    code: approval.code!,
    redirectUri: callback,
    codeVerifier: verifier,
  });
  return token.accessToken;
}

/** `token`がなければ、Authorization headerを付けない。 */
function request(token: string | undefined, message: object, headers: Record<string, string> = {}): Request {
  return mcpRequest(message, { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers });
}

function listTools(token: string | undefined, headers: Record<string, string> = {}): Promise<Response> {
  return handleMcpPost(request(token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, headers), env.deps);
}

test('OAuth Bearerはqueryなしprotocol requestを認証し、credentialなしはresource metadata付き401になる', async () => {
  const missing = await listTools(undefined);
  expect(missing.status).toBe(401);
  expect(missing.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/api/mcp');

  const ownerToken = await createOAuthToken(oauth, 'owner-1');
  const memberToken = await createOAuthToken(oauth, 'member-1');
  const owner = await listTools(ownerToken);
  expect(owner.status).toBe(200);

  const member = await listTools(memberToken);
  expect(member.status).toBe(200);

  await oauth.revokeToken(ownerToken);
  const revoked = await listTools(ownerToken);
  expect(revoked.status).toBe(401);
  expect(revoked.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/api/mcp');
});

test('Firebase ID token形式はMCP Bearerとして扱わず、OAuthはmaintenance headerでもprotocol認証できる', async () => {
  const firebaseLike = await listTools('eyJhbGciOiJSUzI1NiJ9.firebase.id-token');
  expect(firebaseLike.status).toBe(401);

  vi.stubEnv('LTM_CURATOR_USER_ID', 'curator');
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'maintenance');
  const curatorToken = await createOAuthToken(oauth, 'curator');
  const sharedWrite = await listTools(curatorToken, { 'x-ltm-maintenance-token': 'maintenance' });
  expect(sharedWrite.status).toBe(200);
});

test('principal resolverはPATとOAuthをcredential kind付きで区別する', async () => {
  const oauthToken = await createOAuthToken(oauth, 'owner-1');
  await expect(resolveMcpPrincipal(request(oauthToken, {}), env.deps))
    .resolves.toMatchObject({ userId: 'owner-1', credentialKind: 'oauth' });
  const pat = await createPat('owner-1', 'cli', undefined, env.authStore);
  await expect(resolveMcpPrincipal(request(pat.token, {}), env.deps))
    .resolves.toMatchObject({ userId: 'owner-1', credentialKind: 'pat' });
});
