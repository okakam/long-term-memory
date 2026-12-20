import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { fetchJwksWithCache } from '../src/auth/firebase-token';
import { resolveWorkerPrincipal } from '../src/auth/principal';
import { workerHttpDeps } from '../src/deps';
import type { Env } from '../src/env';
import { createApp } from '../src/index';
import { D1WebSessionStore } from '../src/storage/d1-web-session-store';
import { freshD1 } from './d1-helpers';

const PROJECT = 'test-project';
const ORIGIN = 'https://example.com';
const SESSION_COOKIE = /^ltm_session=([A-Za-z0-9_-]{43}); Max-Age=432000; HttpOnly; SameSite=Lax; Path=\/; Secure$/;

let privateKey: CryptoKey;
let keys: ReturnType<typeof createLocalJWKSet>;
let app: ReturnType<typeof createApp>;
const testEnv: Env = { ...env, FIREBASE_PROJECT_ID: PROJECT };

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' }] });
  app = createApp({ firebaseKeys: keys });
});

beforeEach(async () => {
  await freshD1();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** PoCのfirebase-token.test.tsと同じ形のFirebase ID token。時刻は実時間に合わせる(Workerは現在時刻で検証する)。 */
async function idToken(overrides: JWTPayload & { exp?: number } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { exp = now + 3600, ...claims } = overrides;
  return new SignJWT({ email: 'user@okakam.net', email_verified: true, auth_time: now - 60, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(`https://securetoken.google.com/${PROJECT}`)
    .setAudience((claims.aud as string | undefined) ?? PROJECT)
    .setSubject((claims.sub as string | undefined) ?? 'user-1')
    .setIssuedAt(now - 60)
    .setExpirationTime(exp)
    .sign(privateKey);
}

interface CallInit extends RequestInit {
  /** `ltm_session` cookieの値。 */
  session?: string;
  /** 状態を変えるrequestのOrigin。省略時は同一origin。nullならOriginを付けない。 */
  origin?: string | null;
  env?: Env;
}

async function call(path: string, init: CallInit = {}): Promise<Response> {
  const { session, origin = ORIGIN, env: bindings = testEnv, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('host', 'example.com');
  if (session) headers.set('cookie', `ltm_session=${session}`);
  if (origin !== null && (rest.method ?? 'GET') !== 'GET') headers.set('origin', origin);
  const ctx = createExecutionContext();
  const response = await app.fetch(new Request(ORIGIN + path, { ...rest, headers }), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function postSession(token: string, init: CallInit = {}): Promise<Response> {
  return call('/api/auth/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken: token }),
    ...init,
  });
}

async function signIn(sub = 'user-1', email = `${sub}@okakam.net`): Promise<string> {
  const response = await postSession(await idToken({ sub, email }));
  expect(response.status).toBe(204);
  const match = SESSION_COOKIE.exec(response.headers.get('set-cookie') ?? '');
  expect(match).not.toBeNull();
  return match![1]!;
}

async function rows<T>(sql: string): Promise<T[]> {
  return (await env.DB.prepare(sql).all<T>()).results;
}

describe('POST /api/auth/session', () => {
  test('有効なFirebase ID tokenで204とHttpOnly・Secure・SameSite=Laxの5日cookieを返し、usersをupsertする', async () => {
    const response = await postSession(await idToken({ sub: 'user-1', email: 'User@OKAKAM.net' }));

    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toMatch(SESSION_COOKIE);
    expect(await rows('SELECT uid, email FROM users')).toEqual([{ uid: 'user-1', email: 'user@okakam.net' }]);
    expect(await rows('SELECT uid FROM web_sessions WHERE revoked_at IS NULL')).toEqual([{ uid: 'user-1' }]);
  });

  test.each([
    ['別projectのaud', { aud: 'other-project' }, 401, 'authentication required'],
    ['期限切れ', { exp: Math.floor(Date.now() / 1000) - 1 }, 401, 'authentication required'],
    ['email_verified=false', { email_verified: false }, 401, 'authentication required'],
    ['@okakam.net以外', { email: 'user@example.com' }, 403, 'email domain is not allowed'],
    ['okakam.netのsubdomain', { email: 'user@sub.okakam.net' }, 403, 'email domain is not allowed'],
  ])('%sはcookieを発行しない', async (_label, claims, status, message) => {
    const response = await postSession(await idToken(claims as JWTPayload));

    expect(response.status).toBe(status);
    expect(await response.text()).toBe(message);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await rows('SELECT uid FROM users')).toEqual([]);
    expect(await rows('SELECT uid FROM web_sessions')).toEqual([]);
  });

  test('壊れたtoken・不正なbody・queryは拒否する', async () => {
    expect((await postSession('not-a-jwt')).status).toBe(401);
    expect((await call('/api/auth/session', { method: 'POST', body: '{' })).status).toBe(400);
    expect((await call('/api/auth/session', { method: 'POST', body: JSON.stringify({ idToken: 'x', extra: 1 }) })).status).toBe(400);
    const query = await call('/api/auth/session?next=/admin', { method: 'POST', body: JSON.stringify({ idToken: await idToken() }) });
    expect(query.status).toBe(400);
    expect(query.headers.get('set-cookie')).toBeNull();
  });

  test('FIREBASE_PROJECT_IDが未設定なら検証せずに401', async () => {
    const response = await postSession(await idToken(), { env: { ...testEnv, FIREBASE_PROJECT_ID: '' } });

    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  test('別のuidが同じemailで登録済みでもログインでき、usersは書き換えず、emailを含まない警告を出す(R7)', async () => {
    await env.DB.prepare('INSERT INTO users (uid, email, display_name, last_sign_in_at) VALUES (?, ?, NULL, ?)')
      .bind('old-uid', 'shared@okakam.net', '2026-01-01T00:00:00.000Z').run();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const session = await signIn('new-uid', 'shared@okakam.net');

    expect(await rows('SELECT uid, email FROM users')).toEqual([{ uid: 'old-uid', email: 'shared@okakam.net' }]);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('shared@okakam.net');
    const listed = await call('/api/auth/tokens', { session });
    expect(listed.status).toBe(200);
  });
});

describe('cookieによるweb API', () => {
  test('cookieで本人のPAT一覧を読め、DELETE /api/auth/session後は同じcookieで401になる', async () => {
    const session = await signIn();
    const listed = await call('/api/auth/tokens', { session });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([]);

    const signedOut = await call('/api/auth/session', { method: 'DELETE', session });
    expect(signedOut.status).toBe(204);
    expect(signedOut.headers.get('set-cookie')).toBe('ltm_session=; Max-Age=0; HttpOnly; SameSite=Lax; Path=/; Secure');
    expect(await rows('SELECT uid FROM web_sessions WHERE revoked_at IS NULL')).toEqual([]);

    const after = await call('/api/auth/tokens', { session });
    expect(after.status).toBe(401);
    expect(await after.text()).toBe('authentication required');
  });

  test('ログアウトはD1でsessionを失効できなくても、cookieを消す応答を返し、logにはerrorのnameだけを出す', async () => {
    const session = await signIn();
    vi.spyOn(D1WebSessionStore.prototype, 'revoke').mockRejectedValue(
      Object.assign(new Error('D1_ERROR: user-1@okakam.net secret detail'), { name: 'D1Error' }),
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const signedOut = await call('/api/auth/session', { method: 'DELETE', session });

    expect(signedOut.status).toBe(204);
    expect(signedOut.headers.get('set-cookie')).toBe('ltm_session=; Max-Age=0; HttpOnly; SameSite=Lax; Path=/; Secure');
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]).toEqual(['web session revoke failed; the cookie is cleared anyway', 'D1Error']);
  });

  test('cookieがない・未知のcookieは401', async () => {
    expect((await call('/api/auth/tokens')).status).toBe(401);
    expect((await call('/api/auth/tokens', { session: 'A'.repeat(43) })).status).toBe(401);
    expect((await call('/api/auth/oauth-grants')).status).toBe(401);
  });

  test('有効なcookieがあっても、別originからの状態を変えるrequestは403で何も変えない', async () => {
    const session = await signIn();

    const created = await call('/api/auth/tokens', {
      method: 'POST', session, origin: 'https://evil.example', body: JSON.stringify({ label: 'CSRF' }),
    });
    expect(created.status).toBe(403);
    const noOrigin = await call('/api/auth/tokens', {
      method: 'POST', session, origin: null, body: JSON.stringify({ label: 'no origin' }),
    });
    expect(noOrigin.status).toBe(403);
    expect(await rows('SELECT id FROM mcp_tokens')).toEqual([]);

    const signedOut = await call('/api/auth/session', { method: 'DELETE', session, origin: 'https://evil.example' });
    expect(signedOut.status).toBe(403);
    expect(await rows('SELECT uid FROM web_sessions WHERE revoked_at IS NULL')).toEqual([{ uid: 'user-1' }]);

    const loginCsrf = await postSession(await idToken({ sub: 'attacker' }), { origin: 'https://evil.example' });
    expect(loginCsrf.status).toBe(403);
    expect(loginCsrf.headers.get('set-cookie')).toBeNull();

    const grant = await call('/api/auth/oauth-grants?grant_id=00000000-0000-4000-8000-000000000001', {
      method: 'DELETE', session, origin: 'https://evil.example',
    });
    expect(grant.status).toBe(403);
  });
});

describe('/api/auth/tokens', () => {
  test('PATを作成・一覧・失効でき、他人のPATは失効できない', async () => {
    const owner = await signIn('user-1');
    const other = await signIn('user-2');

    const created = await call('/api/auth/tokens', { method: 'POST', session: owner, body: JSON.stringify({ label: 'CLI' }) });
    expect(created.status).toBe(201);
    const body = await created.json() as { token: string; token_id: string };
    expect(body.token).toMatch(/^ltm_[A-Za-z0-9_-]{43}$/);

    const listed = await (await call('/api/auth/tokens', { session: owner })).json() as Array<Record<string, unknown>>;
    expect(listed).toEqual([expect.objectContaining({ id: body.token_id, label: 'CLI', user_id: 'user-1', revoked_at: null })]);
    expect(listed[0]).not.toHaveProperty('token_hash');
    expect(await (await call('/api/auth/tokens', { session: other })).json()).toEqual([]);

    const foreign = await call(`/api/auth/tokens?token_id=${body.token_id}`, { method: 'DELETE', session: other });
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).toBe('MCP token not found');
    expect(await rows('SELECT id FROM mcp_tokens WHERE revoked_at IS NULL')).toEqual([{ id: body.token_id }]);

    const revoked = await call(`/api/auth/tokens?token_id=${body.token_id}`, { method: 'DELETE', session: owner });
    expect(revoked.status).toBe(204);
    const after = await (await call('/api/auth/tokens', { session: owner })).json() as Array<{ revoked_at: string | null }>;
    expect(after[0]!.revoked_at).not.toBeNull();
  });

  test('不正な入力は400', async () => {
    const session = await signIn();
    expect((await call('/api/auth/tokens', { method: 'POST', session, body: JSON.stringify({ label: ' ' }) })).status).toBe(400);
    expect((await call('/api/auth/tokens', { method: 'POST', session, body: JSON.stringify({ label: 'x', expires_at: '2000-01-01T00:00:00Z' }) })).status).toBe(400);
    const missing = await call('/api/auth/tokens', { method: 'DELETE', session });
    expect(missing.status).toBe(400);
    expect(await missing.text()).toBe('token_id is required');
  });
});

describe('/api/auth/oauth-grants', () => {
  test('本人のgrantだけを一覧し、失効できる', async () => {
    const session = await signIn('user-1');
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO oauth_clients VALUES ('client-1', 'Codex', '[]', '[]', '[]', 'none', ?)").bind(now),
      env.DB.prepare("INSERT INTO oauth_grants VALUES ('00000000-0000-4000-8000-000000000001', 'user-1', 'client-1', 'Codex', 'mcp:access', ?, ?, NULL, NULL)")
        .bind(`${ORIGIN}/api/mcp`, now),
      env.DB.prepare("INSERT INTO oauth_grants VALUES ('00000000-0000-4000-8000-000000000002', 'user-2', 'client-1', 'Codex', 'mcp:access', ?, ?, NULL, NULL)")
        .bind(`${ORIGIN}/api/mcp`, now),
    ]);

    const listed = await call('/api/auth/oauth-grants', { session });
    expect(listed.status).toBe(200);
    expect(listed.headers.get('cache-control')).toBe('no-store');
    expect(await listed.json()).toEqual([expect.objectContaining({ id: '00000000-0000-4000-8000-000000000001', client_name: 'Codex' })]);

    const invalid = await call('/api/auth/oauth-grants?grant_id=not-a-uuid', { method: 'DELETE', session });
    expect(invalid.status).toBe(400);
    const foreign = await call('/api/auth/oauth-grants?grant_id=00000000-0000-4000-8000-000000000002', { method: 'DELETE', session });
    expect(foreign.status).toBe(204);
    const revoked = await call('/api/auth/oauth-grants?grant_id=00000000-0000-4000-8000-000000000001', { method: 'DELETE', session });
    expect(revoked.status).toBe(204);
    expect(await rows('SELECT id FROM oauth_grants WHERE revoked_at IS NOT NULL')).toEqual([{ id: '00000000-0000-4000-8000-000000000001' }]);
  });
});

describe('GET /api/auth/config', () => {
  test('Firebaseの公開設定が揃っていなければ503、揃っていれば公開設定だけをno-storeで返す', async () => {
    const unavailable = await call('/api/auth/config');
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('cache-control')).toBe('no-store');

    const configured = await call('/api/auth/config', {
      env: { ...testEnv, FIREBASE_API_KEY: 'public-api-key', FIREBASE_AUTH_DOMAIN: 'example.firebaseapp.com', FIREBASE_APP_ID: 'app-id' },
    });
    expect(configured.status).toBe(200);
    expect(configured.headers.get('cache-control')).toBe('no-store');
    expect(await configured.json()).toEqual({
      apiKey: 'public-api-key', authDomain: 'example.firebaseapp.com', projectId: PROJECT, appId: 'app-id',
    });
    expect((await call('/api/auth/config?x=1')).status).toBe(400);
  });
});

describe('resolveWorkerPrincipal', () => {
  async function pat(session: string): Promise<string> {
    const created = await call('/api/auth/tokens', { method: 'POST', session, body: JSON.stringify({ label: 'MCP' }) });
    return (await created.json() as { token: string }).token;
  }

  function request(path: string, headers: Record<string, string>): Request {
    return new Request(ORIGIN + path, { method: 'POST', headers });
  }

  test('/api/mcpは有効なcookieだけでは認証しない', async () => {
    const session = await signIn();
    const deps = workerHttpDeps(testEnv, createExecutionContext());

    await expect(resolveWorkerPrincipal(request('/api/mcp', { cookie: `ltm_session=${session}` }), deps)).resolves.toBeNull();
  });

  test('/api/mcpはBearerのPATで解決し、cookieを見ない', async () => {
    const session = await signIn('user-1');
    const token = await pat(session);
    const otherSession = await signIn('user-2');
    const deps = workerHttpDeps(testEnv, createExecutionContext());

    const principal = await resolveWorkerPrincipal(
      request('/api/mcp', { authorization: `Bearer ${token}`, cookie: `ltm_session=${otherSession}` }), deps);
    expect(principal).toMatchObject({ userId: 'user-1', credentialKind: 'pat' });
    await expect(resolveWorkerPrincipal(request('/api/mcp', { authorization: 'Bearer ltm_invalid' }), deps)).resolves.toBeNull();
  });

  test('web routeはcookieだけで解決し、MCP用のBearerを受け付けない', async () => {
    const session = await signIn('user-1');
    const token = await pat(session);
    const deps = workerHttpDeps(testEnv, createExecutionContext());

    await expect(resolveWorkerPrincipal(request('/api/projects', { cookie: `ltm_session=${session}` }), deps))
      .resolves.toEqual({ userId: 'user-1', credentialKind: 'session' });
    await expect(resolveWorkerPrincipal(request('/api/projects', { authorization: `Bearer ${token}` }), deps)).resolves.toBeNull();
  });
});

describe('workerHttpDeps().users', () => {
  test('ログインしたuserをemail・uidで引け、許可外domainの行は返さない', async () => {
    await signIn('user-1', 'User-1@okakam.net');
    await env.DB.prepare('INSERT INTO users (uid, email, display_name, last_sign_in_at) VALUES (?, ?, NULL, ?)')
      .bind('outsider', 'outsider@example.com', new Date().toISOString()).run();
    const { users } = workerHttpDeps(testEnv, undefined);

    await expect(users.findByEmail(' USER-1@okakam.net ')).resolves.toEqual({ uid: 'user-1', email: 'user-1@okakam.net' });
    await expect(users.get('user-1')).resolves.toEqual({ uid: 'user-1', email: 'user-1@okakam.net' });
    await expect(users.findByEmail('outsider@example.com')).resolves.toBeNull();
    await expect(users.get('outsider')).resolves.toBeNull();
    await expect(users.findByEmail('nobody@okakam.net')).resolves.toBeNull();
  });
});

describe('fetchJwksWithCache', () => {
  test('Google JWKSの応答をCache APIに置き、2回目はfetchしない', async () => {
    const jwks = { keys: [{ kty: 'RSA', kid: 'k1', n: 'AQAB', e: 'AQAB' }] };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(jwks), {
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
    }));
    const url = `https://jwks.example.com/${crypto.randomUUID()}`;
    const init = { headers: new Headers(), method: 'GET' as const, redirect: 'manual' as const, signal: new AbortController().signal };

    expect(await (await fetchJwksWithCache(url, init)).json()).toEqual(jwks);
    expect(await (await fetchJwksWithCache(url, init)).json()).toEqual(jwks);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
