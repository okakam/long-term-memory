import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { createHash } from 'node:crypto';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { buildContentSecurityPolicy } from '@/lib/security/content-security-policy';

import { createApp } from '../src/index';
import type { D1Sql } from '../src/storage/d1-sql';
import { D1WebSessionStore } from '../src/storage/d1-web-session-store';
import { freshD1 } from './d1-helpers';

// vitest.config.tsの`workers-oauth` project(`MCP_OAUTH_ENABLED=1`、`MCP_PUBLIC_URL`はtest専用のHTTPS origin)で動かす。
const PUBLIC_URL = 'https://ltm.example.test';
const RESOURCE = `${PUBLIC_URL}/api/mcp`;
const CODEX_REGISTERED = 'http://127.0.0.1:49210/callback/codex';
const CODEX_CALLBACK = 'http://127.0.0.1:53124/callback/codex';
const CLAUDE_REGISTERED = 'http://localhost:53125/callback';
const CLAUDE_CALLBACK = 'http://localhost:61000/callback';
const CONNECTOR_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'verifier-that-is-long-enough-for-pkce-0123456789';
const CHALLENGE = createHash('sha256').update(VERIFIER, 'utf8').digest('base64url');
const CLIENT_IP = '203.0.113.10';
const DEFAULT_CSP = buildContentSecurityPolicy();
const COMMON_SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
};
const TRANSACTION = /^ltm_oatx_[A-Za-z0-9_-]{43}$/;

let sql: D1Sql;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  sql = await freshD1();
  app = createApp();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

interface CallInit extends RequestInit {
  /** `ltm_session` cookieの値。 */
  session?: string;
  /** `ltm_session`以外のcookie。 */
  cookies?: Record<string, string>;
  /** `Origin` header。省略時は付けない。 */
  origin?: string;
  /** Cloudflareが付ける`CF-Connecting-IP`。nullなら付けない。 */
  ip?: string | null;
  /** requestのURLのorigin。Workerの内部URL・Hostの偽装を表す。 */
  base?: string;
}

async function call(path: string, init: CallInit = {}): Promise<Response> {
  const { session, cookies = {}, origin, ip = CLIENT_IP, base = PUBLIC_URL, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (!headers.has('host')) headers.set('host', new URL(base).host);
  if (ip !== null) headers.set('cf-connecting-ip', ip);
  if (origin !== undefined) headers.set('origin', origin);
  const jar = { ...cookies, ...(session ? { ltm_session: session } : {}) };
  if (Object.keys(jar).length > 0) {
    headers.set('cookie', Object.entries(jar).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('; '));
  }
  const ctx = createExecutionContext();
  const response = await app.fetch(new Request(base + path, { ...rest, headers }), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function rows<T>(query: string): Promise<T[]> {
  return (await env.DB.prepare(query).all<T>()).results;
}

/** Workerのweb session(D1にhashだけを持つ`ltm_session`)を作り、cookieの値を返す。 */
async function signedIn(uid = 'user-1'): Promise<string> {
  return (await new D1WebSessionStore(sql).create(uid, new Date().toISOString())).id;
}

function register(metadata: Record<string, unknown>, init: CallInit = {}): Promise<Response> {
  const { headers, ...rest } = init;
  return call('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers as Record<string, string> },
    body: JSON.stringify(metadata),
    ...rest,
  });
}

async function registerClient(redirectUri = CODEX_REGISTERED, clientName = 'Codex'): Promise<string> {
  const response = await register({ client_name: clientName, redirect_uris: [redirectUri] });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

function authorizePath(clientId: string, redirectUri = CODEX_CALLBACK, overrides: Record<string, string> = {}): string {
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'mcp:access',
    resource: RESOURCE,
    state: 'state-1',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    ...overrides,
  });
  return `/oauth/authorize?${query}`;
}

/** Set-Cookieから`name`の値を読む。 */
function setCookie(response: Response, name: string): string | null {
  for (const value of response.headers.getSetCookie()) {
    const [pair] = value.split(';');
    const separator = pair!.indexOf('=');
    if (pair!.slice(0, separator) === name) return decodeURIComponent(pair!.slice(separator + 1));
  }
  return null;
}

function setCookieLine(response: Response, name: string): string | undefined {
  return response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
}

function formAction(response: Response): string | undefined {
  return response.headers.get('content-security-policy')?.split(';').map((part) => part.trim())
    .find((directive) => directive.startsWith('form-action '));
}

function expectCommonSecurityHeaders(response: Response): void {
  for (const [name, value] of Object.entries(COMMON_SECURITY_HEADERS)) expect(response.headers.get(name), name).toBe(value);
}

interface Consent {
  response: Response;
  transactionId: string;
  csrfToken: string;
}

async function consent(clientId: string, session: string, redirectUri = CODEX_CALLBACK): Promise<Consent> {
  const response = await call(authorizePath(clientId, redirectUri), { session });
  expect(response.status).toBe(200);
  const html = await response.text();
  const transactionId = /name="transaction_id" value="([^"]+)"/.exec(html)?.[1] ?? '';
  const csrfToken = /name="csrf_token" value="([^"]+)"/.exec(html)?.[1] ?? '';
  expect(transactionId).toMatch(TRANSACTION);
  expect(csrfToken).toMatch(/^ltm_csrf_/);
  expect(setCookie(response, 'ltm_oauth_tx')).toBe(transactionId);
  expect(setCookie(response, 'ltm_oauth_csrf')).toBe(csrfToken);
  return { response, transactionId, csrfToken };
}

interface DecisionInit extends Omit<CallInit, 'origin'> {
  decision?: 'approve' | 'deny';
  /** formの値を差し替える。 */
  form?: Record<string, string>;
  /** 省略時は`MCP_PUBLIC_URL`(同一origin)。nullならOriginを付けない。 */
  origin?: string | null;
}

/** 同意画面のformの送信。既定は同一originのbrowserが送る形(Origin、transaction・CSRF cookie)。 */
function decide(flow: Pick<Consent, 'transactionId' | 'csrfToken'>, init: DecisionInit = {}): Promise<Response> {
  const { decision = 'approve', form = {}, cookies, origin = PUBLIC_URL, headers, ...rest } = init;
  return call('/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers as Record<string, string> },
    body: new URLSearchParams({ transaction_id: flow.transactionId, csrf_token: flow.csrfToken, decision, ...form }),
    cookies: cookies ?? { ltm_oauth_tx: flow.transactionId, ltm_oauth_csrf: flow.csrfToken },
    origin: origin ?? undefined,
    ...rest,
  });
}

function tokenRequest(params: Record<string, string>, init: CallInit = {}): Promise<Response> {
  return call('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
    ...init,
  });
}

function revokeRequest(token: string): Promise<Response> {
  return call('/oauth/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  });
}

interface TokenSet { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string }

async function approvedCode(clientId: string, redirectUri = CODEX_CALLBACK): Promise<string> {
  const session = await signedIn();
  const flow = await consent(clientId, session, redirectUri);
  const approved = await decide(flow, { session });
  expect(approved.status).toBe(302);
  const code = new URL(approved.headers.get('location')!).searchParams.get('code');
  expect(code).toMatch(/^ltm_oac_/);
  return code!;
}

async function exchange(clientId: string, code: string, redirectUri = CODEX_CALLBACK): Promise<Response> {
  return tokenRequest({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: VERIFIER });
}

async function refresh(clientId: string, refreshToken: string): Promise<Response> {
  return tokenRequest({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken });
}

/** OAuth access tokenで`/api/mcp`の`initialize`を呼び、statusを返す。 */
async function mcpStatus(accessToken: string): Promise<number> {
  const response = await call('/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 't', version: '0' } },
    }),
  });
  await response.body?.cancel();
  return response.status;
}

describe('vars', () => {
  test('OAuthを有効にしたvarsがprocess.envに入り、metadataのissuerはMCP_PUBLIC_URLになる(Host・forwarded-hostに依らない)', async () => {
    expect(env.MCP_OAUTH_ENABLED).toBe('1');
    expect(env.MCP_PUBLIC_URL).toBe(PUBLIC_URL);
    expect(process.env.MCP_OAUTH_ENABLED).toBe('1');
    expect(process.env.MCP_PUBLIC_URL).toBe(PUBLIC_URL);

    const response = await call('/.well-known/oauth-authorization-server', {
      base: 'https://internal.example:8443',
      headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json() as Record<string, unknown>;
    expect(body).toEqual({
      issuer: PUBLIC_URL,
      authorization_endpoint: `${PUBLIC_URL}/oauth/authorize`,
      token_endpoint: `${PUBLIC_URL}/oauth/token`,
      registration_endpoint: `${PUBLIC_URL}/oauth/register`,
      revocation_endpoint: `${PUBLIC_URL}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp:access'],
    });
    expect(body).not.toHaveProperty('client_id_metadata_document_supported');
  });

  test('protected resource metadataはMCP resourceとauthorization serverを返す', async () => {
    const response = await call('/.well-known/oauth-protected-resource/api/mcp', { headers: { host: 'evil.example' } });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: [PUBLIC_URL],
      scopes_supported: ['mcp:access'],
      resource_name: 'long-term-memory',
    });
  });

  test('OAuthが無効なら全endpointが404、設定が不正なら500になる', async () => {
    vi.stubEnv('MCP_OAUTH_ENABLED', '0');
    for (const [method, path] of [
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', '/.well-known/oauth-protected-resource/api/mcp'],
      ['POST', '/oauth/register'],
      ['GET', '/oauth/authorize'],
      ['POST', '/oauth/authorize'],
      ['POST', '/oauth/token'],
      ['POST', '/oauth/revoke'],
    ] as const) {
      const response = await call(path, { method, origin: method === 'POST' ? PUBLIC_URL : undefined });
      expect(response.status, `${method} ${path}`).toBe(404);
      expect(await response.text()).toBe('Not Found');
    }

    vi.stubEnv('MCP_OAUTH_ENABLED', '1');
    vi.stubEnv('AUTH_REQUIRED', '0');
    for (const path of ['/.well-known/oauth-authorization-server', '/oauth/token']) {
      const response = await call(path, { method: path.startsWith('/oauth') ? 'POST' : 'GET' });
      // 公開hostでは、handlerの設定検査(500)より前にdeploy guardが止める。
      expect(response.status, path).toBe(503);
      expect(await response.json()).toEqual({ error: 'server_misconfigured' });
    }
  });
});

describe('POST /oauth/register (DCR)', () => {
  test('scope省略はmcp:accessを返し、application_typeは指定したときだけ返す', async () => {
    const omitted = await register({ client_name: 'Codex', redirect_uris: [CODEX_REGISTERED] });
    expect(omitted.status).toBe(201);
    expect(omitted.headers.get('cache-control')).toBe('no-store');
    const minimal = await omitted.json() as Record<string, unknown>;
    expect(minimal).toEqual({
      client_id: expect.stringMatching(/^ltm_cli_/),
      client_name: 'Codex',
      redirect_uris: [CODEX_REGISTERED],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'mcp:access',
      token_endpoint_auth_method: 'none',
    });

    const explicit = await register({
      client_name: 'Claude Code (long-term-memory)',
      redirect_uris: [CLAUDE_REGISTERED],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp:access',
      application_type: 'native',
    });
    expect(explicit.status).toBe(201);
    expect(await explicit.json()).toMatchObject({ scope: 'mcp:access', application_type: 'native', redirect_uris: [CLAUDE_REGISTERED] });

    expect(await rows('SELECT client_name FROM oauth_clients ORDER BY client_name')).toEqual([
      { client_name: 'Claude Code (long-term-memory)' }, { client_name: 'Codex' },
    ]);
  });

  test.each([
    ['scopeがmcp:access以外', { scope: 'mcp:write' }],
    ['scopeに他のscopeを含む', { scope: 'mcp:access offline_access' }],
    ['loopback callbackでapplication_typeがweb', { application_type: 'web' }],
    ['grant_typesがclient_credentials', { grant_types: ['client_credentials'] }],
    ['response_typesがtoken', { response_types: ['token'] }],
    ['client secret認証', { token_endpoint_auth_method: 'client_secret_post' }],
  ])('%sは400 invalid_client_metadata', async (_label, metadata) => {
    const response = await register({ redirect_uris: [CODEX_REGISTERED], ...metadata });
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: 'invalid_client_metadata' });
  });

  test.each([
    ['IPv6 loopback', 'http://[::1]:53124/callback'],
    ['HTTPS', 'https://127.0.0.1:53124/callback'],
    ['HTTPSのlocalhost', 'https://localhost:53124/callback'],
    ['port 0', 'http://127.0.0.1:0/callback'],
    ['localhostのport 0', 'http://localhost:0/callback'],
    ['root path', 'http://127.0.0.1:53124/'],
    ['pathなし', 'http://localhost:53124'],
    ['query', 'http://127.0.0.1:53124/callback?next=1'],
    ['fragment', 'http://localhost:53124/callback#frag'],
    ['loopback以外のhost', 'http://192.0.2.10:53124/callback'],
    ['localhostに似たhost', 'http://localhost.example/callback'],
    ['userinfo', 'http://user@127.0.0.1:53124/callback'],
    ['大文字のhost', 'http://LOCALHOST:53124/callback'],
    ['claude.aiの別path', 'https://claude.ai/other'],
    ['claude.aiのquery付き', 'https://claude.ai/api/mcp/auth_callback?next=1'],
    ['claude.aiに似たhost', 'https://claude.ai.example/api/mcp/auth_callback'],
    ['任意のHTTPS', 'https://client.example/callback'],
  ])('callbackが%sなら400 invalid_client_metadata', async (_label, redirectUri) => {
    const response = await register({ redirect_uris: [redirectUri] });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_client_metadata' });
    expect(await rows('SELECT client_id FROM oauth_clients')).toEqual([]);
  });

  test('未知のfieldを無視して登録し、応答へ含めない', async () => {
    const response = await register({
      client_name: 'Bridge', redirect_uris: [CLAUDE_REGISTERED],
      client_uri: 'https://client.example', software_id: 'id', software_version: '1', jwks_uri: 'https://example.com/jwks',
    });
    expect(response.status).toBe(201);
    expect(Object.keys(await response.json() as object).sort()).toEqual([
      'client_id', 'client_name', 'grant_types', 'redirect_uris', 'response_types', 'scope', 'token_endpoint_auth_method',
    ]);
  });

  test('JSON以外のcontent typeは400 invalid_request', async () => {
    const response = await call('/oauth/register', {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ redirect_uris: [CODEX_REGISTERED] }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
  });
});

describe('GET /oauth/authorize', () => {
  test('未ログインならMCP_PUBLIC_URLの/sign-inへ302し、内部URL・Host・forwarded-hostを戻り先に使わない', async () => {
    const clientId = await registerClient();

    const response = await call(authorizePath(clientId), {
      base: 'https://internal.example:8443',
      headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' },
    });

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(location.origin).toBe(PUBLIC_URL);
    expect(location.pathname).toBe('/sign-in');
    expect([...location.searchParams.keys()]).toEqual(['oauth_transaction']);
    const transactionId = location.searchParams.get('oauth_transaction')!;
    expect(transactionId).toMatch(TRANSACTION);
    expect(setCookie(response, 'ltm_oauth_tx')).toBe(transactionId);
    expect(setCookieLine(response, 'ltm_oauth_tx')).toMatch(/; Max-Age=600; HttpOnly; SameSite=Lax; Path=\/; Secure$/);
    expect(setCookieLine(response, 'ltm_oauth_csrf')).toMatch(/^ltm_oauth_csrf=ltm_csrf_[^;]+; Max-Age=600; HttpOnly; SameSite=Lax; Path=\/; Secure$/);
  });

  test('web sessionがあれば同意画面を返し、CSPのform-actionはselfと要求されたCodexのloopback originだけ', async () => {
    const clientId = await registerClient(CODEX_REGISTERED);

    const { response } = await consent(clientId, await signedIn(), CODEX_CALLBACK);

    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-security-policy')).toBe(buildContentSecurityPolicy([new URL(CODEX_CALLBACK)]));
    expect(formAction(response)).toBe("form-action 'self' http://127.0.0.1:53124");
    expect(response.headers.get('content-security-policy')).not.toContain('/callback');
    expect(response.headers.get('content-security-policy')).not.toContain('state-1');
    expectCommonSecurityHeaders(response);
  });

  test('Claude Codeのlocalhost callbackはport違いを許可し、そのoriginだけをform-actionへ加える', async () => {
    const clientId = await registerClient(CLAUDE_REGISTERED, 'Claude Code');

    const { response } = await consent(clientId, await signedIn(), CLAUDE_CALLBACK);

    expect(formAction(response)).toBe("form-action 'self' http://localhost:61000");
  });

  test('失効したweb sessionはsign-inへ戻す', async () => {
    const clientId = await registerClient();
    const session = await signedIn();
    await new D1WebSessionStore(sql).revoke(session, new Date().toISOString());

    const response = await call(authorizePath(clientId), { session });

    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('location')!).pathname).toBe('/sign-in');
  });

  test.each([
    ['hostが登録と違う(127.0.0.1→localhost)', 'http://localhost:53124/callback/codex', 'invalid_request'],
    ['pathが登録と違う', 'http://127.0.0.1:53124/callback/other', 'invalid_request'],
    ['IPv6', 'http://[::1]:53124/callback/codex', 'invalid_request'],
    ['HTTPS', 'https://127.0.0.1:53124/callback/codex', 'invalid_request'],
    ['port 0', 'http://127.0.0.1:0/callback/codex', 'invalid_request'],
    ['query', 'http://127.0.0.1:53124/callback/codex?x=1', 'invalid_request'],
    ['fragment', 'http://127.0.0.1:53124/callback/codex#x', 'invalid_request'],
  ])('redirect_uriの%sは400で、同意画面もtransactionも作らない', async (_label, redirectUri, error) => {
    const clientId = await registerClient(CODEX_REGISTERED);

    const response = await call(authorizePath(clientId, redirectUri), { session: await signedIn() });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error });
    expect(response.headers.get('content-security-policy')).toBe(DEFAULT_CSP);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await rows('SELECT id FROM oauth_authorization_transactions')).toEqual([]);
  });

  test('未知のclient・resource違い・PKCEなし・scope違いは拒否する', async () => {
    const clientId = await registerClient();
    const session = await signedIn();

    const unknown = await call(authorizePath('ltm_cli_unknown'), { session });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: 'invalid_client' });
    const resource = await call(authorizePath(clientId, CODEX_CALLBACK, { resource: 'https://evil.example/api/mcp' }), { session });
    expect(resource.status).toBe(400);
    expect(await resource.json()).toMatchObject({ error: 'invalid_target' });
    const plain = await call(authorizePath(clientId, CODEX_CALLBACK, { code_challenge_method: 'plain' }), { session });
    expect(plain.status).toBe(400);
    const scope = await call(authorizePath(clientId, CODEX_CALLBACK, { scope: 'mcp:admin' }), { session });
    expect(scope.status).toBe(400);
    const incomplete = await call(`/oauth/authorize?client_id=${clientId}`, { session });
    expect(incomplete.status).toBe(400);
    expect(await incomplete.json()).toMatchObject({ error: 'invalid_request' });
  });

  test('sign-in後にtransactionから再開した同意画面は、保存済みcallbackのoriginだけをCSPへ許可する', async () => {
    const clientId = await registerClient(CODEX_REGISTERED);
    const signIn = await call(authorizePath(clientId, CODEX_CALLBACK));
    const transactionId = new URL(signIn.headers.get('location')!).searchParams.get('oauth_transaction')!;
    const cookies = { ltm_oauth_tx: setCookie(signIn, 'ltm_oauth_tx')!, ltm_oauth_csrf: setCookie(signIn, 'ltm_oauth_csrf')! };

    const resumed = await call(`/oauth/authorize?oauth_transaction=${encodeURIComponent(transactionId)}`, { cookies, session: await signedIn() });

    expect(resumed.status).toBe(200);
    expect(formAction(resumed)).toBe("form-action 'self' http://127.0.0.1:53124");
    const html = await resumed.text();
    expect(html).toContain(`name="transaction_id" value="${transactionId}"`);
    expect(html).toContain(`name="csrf_token" value="${cookies.ltm_oauth_csrf}"`);
  });

  test('cookieと一致しないtransactionでは再開しない', async () => {
    const clientId = await registerClient();
    const signIn = await call(authorizePath(clientId));
    const transactionId = new URL(signIn.headers.get('location')!).searchParams.get('oauth_transaction')!;
    const session = await signedIn();

    const mismatched = await call(`/oauth/authorize?oauth_transaction=${encodeURIComponent(transactionId)}`, {
      cookies: { ltm_oauth_tx: `ltm_oatx_${'a'.repeat(43)}`, ltm_oauth_csrf: setCookie(signIn, 'ltm_oauth_csrf')! },
      session,
    });
    expect(mismatched.status).toBe(400);
    const wrongCsrf = await call(`/oauth/authorize?oauth_transaction=${encodeURIComponent(transactionId)}`, {
      cookies: { ltm_oauth_tx: transactionId, ltm_oauth_csrf: 'ltm_csrf_wrong' },
      session,
    });
    expect(wrongCsrf.status).toBe(400);
    expect(await wrongCsrf.json()).toMatchObject({ error: 'invalid_grant' });
  });
});

describe('POST /oauth/authorize (同意)', () => {
  test('approve→code→token→refresh rotation→revokeを通し、access tokenで/api/mcpを呼べる', async () => {
    const clientId = await registerClient(CODEX_REGISTERED);
    const session = await signedIn('user-1');
    const flow = await consent(clientId, session, CODEX_CALLBACK);

    const approved = await decide(flow, { session });
    expect(approved.status).toBe(302);
    const callback = new URL(approved.headers.get('location')!);
    expect(callback.origin).toBe('http://127.0.0.1:53124');
    expect(callback.pathname).toBe('/callback/codex');
    expect(callback.searchParams.get('state')).toBe('state-1');
    const code = callback.searchParams.get('code')!;
    expect(code).toMatch(/^ltm_oac_/);
    expect(setCookieLine(approved, 'ltm_oauth_tx')).toMatch(/^ltm_oauth_tx=; Max-Age=0;/);
    expect(setCookieLine(approved, 'ltm_oauth_csrf')).toMatch(/^ltm_oauth_csrf=; Max-Age=0;/);

    const exchanged = await exchange(clientId, code);
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get('cache-control')).toBe('no-store');
    const first = await exchanged.json() as TokenSet;
    expect(first).toMatchObject({ token_type: 'Bearer', expires_in: 900, scope: 'mcp:access' });
    expect(first.access_token).toMatch(/^ltm_oat_/);
    expect(first.refresh_token).toMatch(/^ltm_ort_/);
    expect(await rows('SELECT user_id, client_id FROM oauth_grants')).toEqual([{ user_id: 'user-1', client_id: clientId }]);

    // codeは1回だけ使える。
    const reused = await exchange(clientId, code);
    expect(reused.status).toBe(400);
    expect(await reused.json()).toMatchObject({ error: 'invalid_grant' });

    expect(await mcpStatus(first.access_token)).toBe(200);

    const rotated = await refresh(clientId, first.refresh_token);
    expect(rotated.status).toBe(200);
    const second = await rotated.json() as TokenSet;
    expect(second.access_token).not.toBe(first.access_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(await mcpStatus(second.access_token)).toBe(200);

    // access tokenの失効。
    const revokedAccess = await revokeRequest(second.access_token);
    expect(revokedAccess.status).toBe(204);
    expect(revokedAccess.headers.get('cache-control')).toBe('no-store');
    expect(await mcpStatus(second.access_token)).toBe(401);

    const third = await (await refresh(clientId, second.refresh_token)).json() as TokenSet;
    expect(await mcpStatus(third.access_token)).toBe(200);

    // rotation済みのrefresh tokenの再利用はfamilyとgrantのtokenを失効させる。
    const replay = await refresh(clientId, first.refresh_token);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: 'invalid_grant' });
    expect((await refresh(clientId, third.refresh_token)).status).toBe(400);
    expect(await mcpStatus(third.access_token)).toBe(401);

    // 未知のtokenのrevokeも204で、存在を開示しない。
    expect((await revokeRequest('ltm_oat_unknown')).status).toBe(204);
  });

  test('refresh tokenをrevokeすると以後のrefreshはinvalid_grant', async () => {
    const clientId = await registerClient();
    const tokens = await (await exchange(clientId, await approvedCode(clientId))).json() as TokenSet;

    expect((await revokeRequest(tokens.refresh_token)).status).toBe(204);

    const response = await refresh(clientId, tokens.refresh_token);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
  });

  test('Claude Codeのlocalhost callbackへcodeを返し、同じredirect_uriでtokenへ交換できる', async () => {
    const clientId = await registerClient(CLAUDE_REGISTERED, 'Claude Code');
    const flow = await consent(clientId, await signedIn(), CLAUDE_CALLBACK);

    const approved = await decide(flow, { session: await signedIn() });

    const callback = new URL(approved.headers.get('location')!);
    expect(callback.origin).toBe('http://localhost:61000');
    expect(callback.pathname).toBe('/callback');
    expect((await exchange(clientId, callback.searchParams.get('code')!, CLAUDE_CALLBACK)).status).toBe(200);
  });

  test('Claudeコネクタは登録から同意・token交換・refreshまで通り、/api/mcpを呼べる', async () => {
    const registered = await register({
      client_name: 'Claude', redirect_uris: [CONNECTOR_CALLBACK],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      token_endpoint_auth_method: 'none', scope: 'mcp:access', application_type: 'web', client_uri: 'https://claude.ai',
    });
    expect(registered.status).toBe(201);
    const client = await registered.json() as { client_id: string; application_type: string };
    expect(client.application_type).toBe('web');

    const session = await signedIn();
    const flow = await consent(client.client_id, session, CONNECTOR_CALLBACK);
    expect(formAction(flow.response)).toBe("form-action 'self' https://claude.ai");
    const approved = await decide(flow, { session });
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(CONNECTOR_CALLBACK);
    expect(location.searchParams.get('state')).toBe('state-1');

    const response = await exchange(client.client_id, location.searchParams.get('code')!, CONNECTOR_CALLBACK);
    expect(response.status).toBe(200);
    const tokens = await response.json() as TokenSet;
    expect(await mcpStatus(tokens.access_token)).toBe(200);
    expect((await refresh(client.client_id, tokens.refresh_token)).status).toBe(200);
  });

  test('loopbackで登録したclientはClaudeコネクタのcallbackを使えず、逆も使えない', async () => {
    const session = await signedIn();
    const loopback = await registerClient(CLAUDE_REGISTERED);
    const connector = await registerClient(CONNECTOR_CALLBACK, 'Claude');
    for (const path of [authorizePath(loopback, CONNECTOR_CALLBACK), authorizePath(connector, CLAUDE_CALLBACK)]) {
      const response = await call(path, { session });
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
    }
  });

  test('PKCE verifier・redirect_uri・client_idが違うcodeは交換できない', async () => {
    const clientId = await registerClient();
    const otherClient = await registerClient(CODEX_REGISTERED, 'Other');

    const wrongVerifier = await tokenRequest({
      grant_type: 'authorization_code', client_id: clientId, code: await approvedCode(clientId),
      redirect_uri: CODEX_CALLBACK, code_verifier: `${VERIFIER}-wrong`,
    });
    expect(wrongVerifier.status).toBe(400);
    expect(await wrongVerifier.json()).toMatchObject({ error: 'invalid_grant' });
    expect((await exchange(clientId, await approvedCode(clientId), 'http://127.0.0.1:53124/callback/other')).status).toBe(400);
    expect((await exchange(otherClient, await approvedCode(clientId))).status).toBe(400);
    expect(await rows('SELECT id FROM oauth_access_tokens')).toEqual([]);
  });

  test('token endpointはform以外・未対応grant_type・client_idなしを400で拒否する', async () => {
    const json = await call('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(json.status).toBe(400);
    expect(await json.json()).toMatchObject({ error: 'invalid_request' });
    expect((await tokenRequest({ grant_type: 'client_credentials', client_id: 'ltm_cli_x' })).status).toBe(400);
    expect((await tokenRequest({ grant_type: 'authorization_code' })).status).toBe(400);
    expect((await call('/oauth/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(400);
  });

  test('denyはcodeを発行せずcallbackへaccess_deniedを返す', async () => {
    const clientId = await registerClient();
    const flow = await consent(clientId, await signedIn(), CODEX_CALLBACK);

    const denied = await decide(flow, { decision: 'deny', session: await signedIn() });

    expect(denied.status).toBe(302);
    const callback = new URL(denied.headers.get('location')!);
    expect(callback.origin).toBe('http://127.0.0.1:53124');
    expect(callback.searchParams.get('error')).toBe('access_denied');
    expect(callback.searchParams.get('state')).toBe('state-1');
    expect(callback.searchParams.has('code')).toBe(false);
    expect(await rows('SELECT id FROM oauth_authorization_codes')).toEqual([]);
  });

  test.each<[string, DecisionInit]>([
    ['別originのOrigin', { origin: 'https://evil.example' }],
    ['Originなし', { origin: null }],
    ['Hostの偽装', { headers: { host: 'evil.example' } }],
  ])('%sのapproveはsame-origin guardで403になり、transactionを消費しない', async (_label, override) => {
    const clientId = await registerClient();
    const session = await signedIn();
    const flow = await consent(clientId, session, CODEX_CALLBACK);

    const forged = await decide(flow, { session, ...override });

    expect(forged.status).toBe(403);
    expect(await forged.text()).toBe('forbidden');
    expect(await rows('SELECT id FROM oauth_authorization_codes')).toEqual([]);

    const approved = await decide(flow, { session });
    expect(approved.status).toBe(302);
    expect(new URL(approved.headers.get('location')!).searchParams.get('code')).toMatch(/^ltm_oac_/);
  });

  test('web sessionのないapproveはcodeを発行せず、MCP_PUBLIC_URLのsign-inへ同じtransactionで戻す', async () => {
    const clientId = await registerClient();
    const flow = await consent(clientId, await signedIn(), CODEX_CALLBACK);

    const response = await decide(flow, { headers: { 'x-forwarded-host': 'evil.example' } });

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(location.origin).toBe(PUBLIC_URL);
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('oauth_transaction')).toBe(flow.transactionId);
    expect(await rows('SELECT id FROM oauth_authorization_codes')).toEqual([]);
  });

  test('formとcookieのtransaction・CSRF tokenが一致しない、又はformでないapproveは400', async () => {
    const clientId = await registerClient();
    const session = await signedIn();
    const flow = await consent(clientId, session, CODEX_CALLBACK);

    const csrfMismatch = await decide(flow, { session, cookies: { ltm_oauth_tx: flow.transactionId, ltm_oauth_csrf: 'ltm_csrf_other' } });
    expect(csrfMismatch.status).toBe(400);
    expect(await csrfMismatch.json()).toMatchObject({ error: 'invalid_request' });
    const noCookies = await decide(flow, { session, cookies: {} });
    expect(noCookies.status).toBe(400);
    const badDecision = await decide(flow, { session, form: { decision: 'maybe' } });
    expect(badDecision.status).toBe(400);
    const json = await call('/oauth/authorize', {
      method: 'POST', origin: PUBLIC_URL, session, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transaction_id: flow.transactionId, csrf_token: flow.csrfToken, decision: 'approve' }),
      cookies: { ltm_oauth_tx: flow.transactionId, ltm_oauth_csrf: flow.csrfToken },
    });
    expect(json.status).toBe(400);
    expect(await rows('SELECT id FROM oauth_authorization_codes')).toEqual([]);
  });
});

describe('rate limit', () => {
  test('同じclient IPのDCRは10分に5回までで6回目は429。X-Forwarded-Forを変えても回避できない', async () => {
    // 10分のwindowの境目をまたがないよう、時計をwindowの先頭へ固定する。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T00:00:01.000Z'));
    const metadata = { client_name: 'Codex', redirect_uris: [CODEX_REGISTERED] };

    for (let index = 0; index < 5; index += 1) {
      const response = await register(metadata, { headers: { 'x-forwarded-for': `198.51.100.${index}` } });
      expect(response.status, `request ${index + 1}`).toBe(201);
    }
    const limited = await register(metadata, { headers: { 'x-forwarded-for': '198.51.100.99' } });

    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('600');
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(await limited.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(await rows('SELECT client_id FROM oauth_clients')).toHaveLength(5);

    // 別のclient IPは同じwindowでも登録できる。
    expect((await register(metadata, { ip: '203.0.113.20' })).status).toBe(201);
  });

  test('CF-Connecting-IPがなければX-Forwarded-Forを鍵に使わず、1つの鍵で数える', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T00:00:01.000Z'));
    const metadata = { client_name: 'Codex', redirect_uris: [CODEX_REGISTERED] };

    for (let index = 0; index < 5; index += 1) {
      const response = await register(metadata, { ip: null, headers: { 'x-forwarded-for': `198.51.100.${index}` } });
      expect(response.status, `request ${index + 1}`).toBe(201);
    }
    const limited = await register(metadata, { ip: null, headers: { 'x-forwarded-for': '198.51.100.99' } });
    expect(limited.status).toBe(429);
  });
});

describe('security headers', () => {
  test('/oauth/authorize以外のrouteはform-action selfのCSPと共通headerを返し、callback originを含まない', async () => {
    const clientId = await registerClient(CODEX_REGISTERED);
    await consent(clientId, await signedIn(), CODEX_CALLBACK);

    for (const [method, path] of [
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', '/.well-known/oauth-protected-resource/api/mcp'],
      ['GET', '/api/health'],
      ['POST', '/oauth/token'],
      ['GET', '/oauth/unknown'],
      ['GET', '/sign-in'],
    ] as const) {
      const response = await call(path, { method });
      expect(response.headers.get('content-security-policy'), `${method} ${path}`).toBe(DEFAULT_CSP);
      expect(formAction(response), `${method} ${path}`).toBe("form-action 'self'");
      expectCommonSecurityHeaders(response);
      await response.body?.cancel();
    }
  });

  test('同意画面以外の/oauth/authorizeの応答(sign-inへの302、error)は既定のCSPを返す', async () => {
    const clientId = await registerClient(CODEX_REGISTERED);

    const signIn = await call(authorizePath(clientId, CODEX_CALLBACK));
    expect(signIn.status).toBe(302);
    expect(signIn.headers.get('content-security-policy')).toBe(DEFAULT_CSP);
    expectCommonSecurityHeaders(signIn);
    const invalid = await call('/oauth/authorize?client_id=x', { session: await signedIn() });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('content-security-policy')).toBe(DEFAULT_CSP);
  });
});
