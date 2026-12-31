import { env } from 'cloudflare:workers';
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { authRequired } from '@/lib/auth/config';
import { createPat } from '@/lib/auth/pat-core';
import { EMBEDDING_MODEL_ID } from '@/lib/search/embedder';
import { SHARED_PROJECT_ID } from '@/lib/slug';
import { TOOL_CATALOG } from '@/lib/telemetry/catalog';
import type { TelemetryStoreLike } from '@/lib/telemetry/store-core';

import { workerMcpDeps } from '../src/deps';
import type { Env } from '../src/env';
import { createApp } from '../src/index';
import { workerFetchSource } from '../src/maintenance/source-fetcher';
import { createEmbedder } from '../src/search/workers-ai-embedder';
import { D1AuthStore } from '../src/storage/d1-auth-store';
import { freshD1 } from './d1-helpers';

const ORIGIN = 'https://example.com';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// vitest.config.tsのminiflare bindings(test専用の値)。
const MAINTENANCE_TOKEN = 'test-maintenance-token';
const AUTO_MAINTENANCE_TOKEN = 'test-auto-maintenance-token';
const CURATOR = 'curator-1';
// 有効なweb sessionを作るtestだけで使うFirebase project ID。
const FIREBASE_PROJECT = 'test-project';

// ルートの`src/lib/mcp/server.ts`が通常modeで登録する17 tools(登録順)。
const TOOL_NAMES = [
  'remember_user_fact', 'remember_reference', 'remember_session_summary', 'remember_feedback', 'remember_project_fact',
  'update_memory', 'forget_memory', 'link_memories',
  'list_memories_by_type', 'search_by_tag', 'find_related', 'search_memories', 'get_memory', 'get_memory_index',
  'setup_client_environment', 'list_projects', 'reindex',
];

let counter = 0;
// DOの状態はtest間で残るため、projectの名前をtestごとに変える。
const uniqueProject = (base: string) => `mcp-${base}-${counter++}`;

let authStore: D1AuthStore;

beforeEach(async () => {
  authStore = new D1AuthStore(await freshD1());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const initialize = (id: number | string = 1) => ({
  jsonrpc: '2.0', id, method: 'initialize',
  params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 't', version: '0' } },
});
const toolCall = (name: string, args: Record<string, unknown> = {}, id: number | string = 2) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
});

interface CallInit {
  token?: string;
  headers?: Record<string, string>;
  method?: string;
  path?: string;
  body?: string;
  env?: Env;
  /** 省略時は`createExecutionContext`で作り、応答後に`waitUntil`の完了まで待つ。 */
  ctx?: ExecutionContext;
  app?: ReturnType<typeof createApp>;
}

async function call(init: CallInit = {}): Promise<Response> {
  const { token, method = 'POST', path = '/api/mcp', body, env: bindings = env, app = createApp() } = init;
  const headers = new Headers({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...init.headers });
  if (token) headers.set('authorization', `Bearer ${token}`);
  const ctx = init.ctx ?? createExecutionContext();
  const response = await app.fetch(new Request(ORIGIN + path, { method, headers, body }), bindings, ctx);
  if (!init.ctx) await waitOnExecutionContext(ctx);
  return response;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function rpc(message: object, init: CallInit = {}): Promise<{ response: Response; body: any }> {
  const response = await call({ ...init, body: JSON.stringify(message) });
  expect(response.status).toBe(200);
  return { response, body: await response.json() };
}

async function tool(name: string, args: Record<string, unknown>, init: CallInit = {}) {
  const { body } = await rpc(toolCall(name, args), init);
  const result = body.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
  return { isError: result.isError === true, text: result.content[0]?.text ?? '' };
}

async function patFor(userId: string): Promise<string> {
  return (await createPat(userId, 'mcp test', undefined, authStore)).token;
}

async function projectOwnedBy(userId: string, base = 'alpha'): Promise<string> {
  const projectId = uniqueProject(base);
  await authStore.createProject(projectId, userId);
  return projectId;
}

async function telemetryRows() {
  return (await env.DB.prepare('SELECT event, project_id, session_id, user_id, tool, ok FROM telemetry_events ORDER BY id').all<{
    event: string; project_id: string; session_id: string | null; user_id: string | null; tool: string | null; ok: number | null;
  }>()).results;
}

describe('vars・secrets', () => {
  test('wrangler.jsoncのvarsとsecretがprocess.envに入り、shared codeの設定読み取りに届く', () => {
    expect(process.env.AUTH_REQUIRED).toBe(env.AUTH_REQUIRED);
    expect(env.AUTH_REQUIRED).toBe('1');
    expect(authRequired()).toBe(true);
    for (const name of ['MCP_OAUTH_ENABLED', 'MCP_PUBLIC_URL', 'MCP_ALLOWED_ORIGINS', 'FIREBASE_PROJECT_ID', 'ALLOWED_EMAIL_DOMAIN'] as const) {
      expect(process.env[name], name).toBe(env[name]);
    }
    expect(process.env.LTM_CURATOR_USER_ID).toBe(CURATOR);
    expect(process.env.LTM_MAINTENANCE_TOKEN).toBe(MAINTENANCE_TOKEN);
    expect(process.env.LTM_AUTO_MAINTENANCE_TOKEN).toBe(AUTO_MAINTENANCE_TOKEN);
  });
});

describe('POST /api/mcp', () => {
  test('initializeはUUIDのMcp-Session-Idを返し、connectを1行記録する', async () => {
    const token = await patFor('user-1');
    const { response, body } = await rpc(initialize(), { token });

    expect(body.result.serverInfo.name).toBe('long-term-memory');
    const sessionId = response.headers.get('mcp-session-id');
    expect(sessionId).toMatch(UUID);
    expect(await telemetryRows()).toEqual([
      { event: 'connect', project_id: '__global__', session_id: sessionId, user_id: 'user-1', tool: null, ok: 1 },
    ]);
  });

  test('tools/listは17 toolsを返す', async () => {
    const token = await patFor('user-1');
    const { body } = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { token });

    const names = body.result.tools.map((item: { name: string }) => item.name);
    expect(names).toEqual(TOOL_NAMES);
    expect([...names].sort()).toEqual([...TOOL_CATALOG.map((item) => item.tool), 'setup_client_environment'].sort());
  });

  test('2回目以降のtools/listも同じ定義を返す(isolate単位のcache)', async () => {
    const token = await patFor('user-1');
    const first = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { token });
    const second = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { token });
    expect(second.body).toEqual(first.body);
  });

  test('PATでremember_reference→get_memory→update_memory→link_memories→reindex→search_memories→forget_memoryが通る', async () => {
    const token = await patFor('user-1');
    const project = await projectOwnedBy('user-1');
    const step = async (name: string, args: Record<string, unknown>) => {
      const result = await tool(name, { project_id: project, ...args }, { token });
      expect(result.isError, `${name}: ${JSON.stringify(result.text)}`).toBe(false);
      return result.text;
    };

    expect(await step('remember_reference', {
      name: 'deploy-guide', description: 'デプロイ手順', body: '長期記憶サービスの本番デプロイ', url: 'https://example.test/deploy',
    })).toMatch(/^saved reference memory deploy-guide \(/);
    const saved = JSON.parse(await step('get_memory', { id_or_name: 'deploy-guide', include_shared: false }));
    expect(saved).toMatchObject({ name: 'deploy-guide', type: 'reference', scope: 'project', body: '長期記憶サービスの本番デプロイ\n\nURL: https://example.test/deploy' });
    expect(await step('update_memory', { id_or_name: 'deploy-guide', patch: { description: '更新したデプロイ手順' } }))
      .toMatch(/^updated deploy-guide \(/);
    expect(await step('link_memories', { src: 'deploy-guide', dst: 'release-notes' })).toBe('linked deploy-guide -> release-notes');
    expect(await step('reindex', {})).toBe('reindex complete');
    const found = JSON.parse(await step('search_memories', { query: '長期記憶', include_shared: false }));
    expect(found).toEqual([expect.objectContaining({ name: 'deploy-guide', description: '更新したデプロイ手順', links: ['release-notes'] })]);
    expect(await step('forget_memory', { id_or_name: 'deploy-guide', reason: 'test' })).toBe('forgot deploy-guide');

    const gone = await tool('get_memory', { project_id: project, id_or_name: 'deploy-guide', include_shared: false }, { token });
    expect(gone.isError).toBe(true);
  });

  test('credentialなし・不正なPATは401で、OAuth有効時はWWW-Authenticateを付ける', async () => {
    const listProjects = JSON.stringify(toolCall('list_projects'));
    const missing = await call({ body: listProjects });
    expect(missing.status).toBe(401);
    expect(await missing.text()).toBe('authentication required');
    expect((await call({ body: listProjects, token: 'ltm_not-a-real-token' })).status).toBe(401);

    vi.stubEnv('MCP_OAUTH_ENABLED', '1');
    vi.stubEnv('MCP_PUBLIC_URL', ORIGIN);
    const oauth = await call({ body: listProjects });
    expect(oauth.status).toBe(401);
    expect(oauth.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`,
    );
    expect(await telemetryRows()).toEqual([]);
  });

  test('/api/mcpはweb sessionのcookieを認証に使わず、Bearerと一緒に送られたcookieも見ない', async () => {
    // 実際のログイン(POST /api/auth/session)で有効なcookieを作り、web routeでは認証に通ることを先に確かめる。
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const firebaseKeys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] });
    const app = createApp({ firebaseKeys });
    const bindings: Env = { ...env, FIREBASE_PROJECT_ID: FIREBASE_PROJECT };
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({ email: 'user-1@okakam.net', email_verified: true, auth_time: now - 60 })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(`https://securetoken.google.com/${FIREBASE_PROJECT}`)
      .setAudience(FIREBASE_PROJECT)
      .setSubject('user-1')
      .setIssuedAt(now - 60)
      .setExpirationTime(now + 3600)
      .sign(privateKey);
    const signIn = await call({
      app, env: bindings, path: '/api/auth/session', body: JSON.stringify({ idToken }),
      headers: { host: 'example.com', origin: ORIGIN },
    });
    expect(signIn.status).toBe(204);
    const session = /^ltm_session=([A-Za-z0-9_-]{43});/.exec(signIn.headers.get('set-cookie') ?? '')?.[1];
    expect(session).toBeDefined();
    const cookie = `ltm_session=${session}`;
    const web = await call({ app, env: bindings, method: 'GET', path: '/api/projects', headers: { host: 'example.com', cookie } });
    expect(web.status).toBe(200);

    const listProjects = JSON.stringify(toolCall('list_projects'));
    const cookieOnly = await call({ app, env: bindings, body: listProjects, headers: { cookie } });
    expect(cookieOnly.status).toBe(401);
    expect(await cookieOnly.text()).toBe('authentication required');

    // user-2のPATとuser-1のcookieを一緒に送ると、PATのuser-2として扱う(user-1のprojectは見えない)。
    const ownProject = await projectOwnedBy('user-2', 'own');
    const cookieUsersProject = await projectOwnedBy('user-1', 'cookie');
    const listed = await tool('list_projects', {}, { app, env: bindings, token: await patFor('user-2'), headers: { cookie } });
    expect(listed.isError).toBe(false);
    const ids = (JSON.parse(listed.text) as Array<{ project_id: string }>).map((item) => item.project_id);
    expect(ids).toContain(ownProject);
    expect(ids).not.toContain(cookieUsersProject);
  });

  test('memberでないprojectへのtool callは200のisError', async () => {
    const token = await patFor('user-1');
    const other = await projectOwnedBy('user-2', 'other');

    const read = await tool('search_memories', { project_id: other, query: '長期記憶' }, { token });
    expect(read).toMatchObject({ isError: true });
    const write = await tool('remember_session_summary', { project_id: other, name: 'note', description: 'd', body: 'b' }, { token });
    expect(write).toMatchObject({ isError: true });
  });

  test('project_id queryは400', async () => {
    const token = await patFor('user-1');
    const response = await call({ token, path: '/api/mcp?project_id=x', body: JSON.stringify(toolCall('list_projects')) });
    expect(response.status).toBe(400);
  });

  test('壊れたJSON・jsonrpcのないmessageは400、notificationは202', async () => {
    const token = await patFor('user-1');
    expect((await call({ token, body: '{' })).status).toBe(400);
    expect((await call({ token, body: JSON.stringify({ id: 1, method: 'tools/list' }) })).status).toBe(400);
    expect((await call({ token, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status).toBe(202);
  });

  test('curator以外のPATは、maintenance tokenを付けても__shared__へ書けない', async () => {
    const token = await patFor('user-1');
    const result = await tool('remember_session_summary', {
      project_id: SHARED_PROJECT_ID, name: 'shared-note', description: 'd', body: 'b',
    }, { token, headers: { 'x-ltm-maintenance-token': MAINTENANCE_TOKEN } });
    expect(result).toEqual({ isError: true, text: expect.stringContaining('shared scope is read-only') });
  });

  test('curatorのPATとmaintenance tokenなら__shared__へ書ける(DOへgrantsSharedWriteが届く)', async () => {
    const token = await patFor(CURATOR);
    const name = `shared-note-${counter++}`;
    const denied = await tool('remember_session_summary', {
      project_id: SHARED_PROJECT_ID, name, description: 'd', body: 'b',
    }, { token });
    expect(denied.isError).toBe(true);

    const saved = await tool('remember_session_summary', {
      project_id: SHARED_PROJECT_ID, name, description: 'd', body: 'b',
    }, { token, headers: { 'x-ltm-maintenance-token': MAINTENANCE_TOKEN } });
    expect(saved).toEqual({ isError: false, text: expect.stringMatching(new RegExp(`^saved session memory ${name} \\(`)) });
    await tool('forget_memory', { project_id: SHARED_PROJECT_ID, id_or_name: name }, {
      token, headers: { 'x-ltm-maintenance-token': MAINTENANCE_TOKEN },
    });
  });

  test('telemetryのuser_idはproject指定のないtool callの行だけに入る', async () => {
    const token = await patFor('user-1');
    const project = await projectOwnedBy('user-1');
    const init = await rpc(initialize(), { token });
    const sessionId = init.response.headers.get('mcp-session-id')!;
    const headers = { 'mcp-session-id': sessionId };

    expect((await tool('list_projects', {}, { token, headers })).isError).toBe(false);
    expect((await tool('search_memories', { project_id: project, query: '長期記憶', include_shared: false }, { token, headers })).isError)
      .toBe(false);

    expect(await telemetryRows()).toEqual([
      { event: 'connect', project_id: '__global__', session_id: sessionId, user_id: 'user-1', tool: null, ok: 1 },
      { event: 'tool_call', project_id: '__global__', session_id: sessionId, user_id: 'user-1', tool: 'list_projects', ok: 1 },
      { event: 'tool_call', project_id: project, session_id: sessionId, user_id: null, tool: 'search_memories', ok: 1 },
    ]);
  });

  test('search_memoriesは引数のqueryVectorを無視し、応答に類似度とベクトルを含めない', async () => {
    const token = await patFor('user-1');
    const project = await projectOwnedBy('user-1');
    // どの入力も同じ向きのベクトルにする。語では一致しない質問も、意味では一致する。
    const direction = [1, ...Array<number>(1023).fill(0)];
    const AI = { run: async (_model: string, { text }: { text: string[] }) => ({ data: text.map(() => direction) }) } as unknown as Ai;
    const saved = await tool('remember_session_summary', { project_id: project, name: 'note', description: 'd', body: 'b' }, { token });
    expect(saved).toMatchObject({ isError: false });
    const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(project));
    await runInDurableObject(stub, (instance) => { instance.embedder = createEmbedder({ AI }); });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const args = { project_id: project, query: 'unrelatedword', include_shared: false };
    const queryVector = { model: EMBEDDING_MODEL_ID, vector: direction };
    expect(JSON.parse((await tool('search_memories', args, { token })).text)).toEqual([]);
    const ignored = await tool('search_memories', { ...args, queryVector }, { token });
    expect(JSON.parse(ignored.text)).toEqual([]);

    const found = JSON.parse((await tool('search_memories', args, { token, env: { ...env, AI } })).text);
    expect(found).toHaveLength(1);
    expect(Object.keys(found[0]).sort()).toEqual(
      ['body_chars', 'description', 'id', 'links', 'name', 'scope', 'tags', 'type', 'updated_at'],
    );
  });

  test('list_projectsはPATのuserがmemberのprojectだけを返す', async () => {
    const token = await patFor('user-1');
    const mine = await projectOwnedBy('user-1');
    await projectOwnedBy('user-2', 'other');

    const listed = JSON.parse((await tool('list_projects', {}, { token })).text);
    expect(listed).toEqual([expect.objectContaining({ project_id: mine, role: 'owner' })]);
  });

  test('出典URLの取得には設計書5.8のworkerFetchSourceを使う', () => {
    expect(workerMcpDeps(env, undefined).fetchSource).toBe(workerFetchSource);
  });
});

describe('telemetry障害時の応答(Review Focus 5)', () => {
  const throwingStore: TelemetryStoreLike = {
    recordToolCall: () => { throw new Error('telemetry down'); },
    recordConnect: () => Promise.reject(new Error('telemetry down')),
    rows: () => [],
    close: () => undefined,
  };

  /** 書き込みが返らないstore。呼ばれたことだけを記録する。 */
  function hangingStore(calls: string[]): TelemetryStoreLike {
    return {
      recordToolCall: () => { calls.push('tool_call'); return new Promise<void>(() => undefined); },
      recordConnect: () => { calls.push('connect'); return new Promise<void>(() => undefined); },
      rows: () => [],
      close: () => undefined,
    };
  }

  async function exchange(app: ReturnType<typeof createApp>, token: string, project: string, ctx?: ExecutionContext) {
    const init = await call({ app, token, ctx, body: JSON.stringify(initialize()) });
    const listed = await call({ app, token, ctx, body: JSON.stringify(toolCall('list_projects')) });
    const searched = await call({
      app, token, ctx, body: JSON.stringify(toolCall('search_memories', { project_id: project, query: '長期記憶', include_shared: false })),
    });
    return Promise.all([init, listed, searched].map(async (response) => ({ status: response.status, body: await response.text() })));
  }

  test('storeが例外を投げても、応答のstatusとbodyは正常時と同じ', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const token = await patFor('user-1');
    const project = await projectOwnedBy('user-1');

    const normal = await exchange(createApp(), token, project);
    const broken = await exchange(createApp({ telemetryStore: () => throwingStore }), token, project);

    expect(broken).toEqual(normal);
    expect(normal.map((item) => item.status)).toEqual([200, 200, 200]);
  });

  test('storeの書き込みが返らなくても応答を待たせず、書き込みはwaitUntilへ預ける', async () => {
    const token = await patFor('user-1');
    const project = await projectOwnedBy('user-1');
    const normal = await exchange(createApp(), token, project);

    const calls: string[] = [];
    const deferred: Promise<unknown>[] = [];
    const ctx = { waitUntil: (promise: Promise<unknown>) => { deferred.push(promise); }, passThroughOnException: () => undefined, props: {} };
    const hanging = await exchange(createApp({ telemetryStore: () => hangingStore(calls) }), token, project, ctx as unknown as ExecutionContext);

    expect(hanging).toEqual(normal);
    expect(calls).toEqual(['connect', 'tool_call', 'tool_call']);
    expect(deferred).toHaveLength(3);
    const settled = await Promise.race([Promise.all(deferred).then(() => 'settled'), new Promise((resolve) => setTimeout(resolve, 50, 'pending'))]);
    expect(settled).toBe('pending');
  });
});

describe('OPTIONS・GET・DELETE /api/mcp', () => {
  test('OPTIONSはMCP_ALLOWED_ORIGINSのoriginにだけCORS headerを返す', async () => {
    const bindings: Env = { ...env, MCP_ALLOWED_ORIGINS: 'https://client.example, https://other.example/path' };
    const allowed = await call({ method: 'OPTIONS', env: bindings, headers: { origin: 'https://other.example' } });
    expect(allowed.status).toBe(204);
    expect(Object.fromEntries(allowed.headers)).toMatchObject({
      'access-control-allow-origin': 'https://other.example',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'Authorization, Content-Type, X-LTM-Maintenance-Token, Mcp-Session-Id',
      vary: 'Origin',
    });

    const denied = await call({ method: 'OPTIONS', env: bindings, headers: { origin: 'https://evil.example' } });
    expect(denied.status).toBe(403);
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    expect((await call({ method: 'OPTIONS', env: bindings })).status).toBe(403);
  });

  test('MCP_ALLOWED_ORIGINSが空ならMCP_PUBLIC_URLのoriginを許可する', async () => {
    const bindings: Env = { ...env, MCP_ALLOWED_ORIGINS: '', MCP_PUBLIC_URL: 'https://public.example' };
    expect((await call({ method: 'OPTIONS', env: bindings, headers: { origin: 'https://public.example' } })).status).toBe(204);
    expect((await call({ method: 'OPTIONS', env: { ...bindings, MCP_PUBLIC_URL: '' }, headers: { origin: 'https://public.example' } })).status)
      .toBe(403);
  });

  test.each(['GET', 'DELETE'])('%sは405', async (method) => {
    const response = await call({ method });
    expect(response.status).toBe(405);
    expect(await response.text()).toBe('Method Not Allowed');
  });
});

describe('subrequest数(Task 2 review T2-M4の計測)', () => {
  interface Counts { d1: number; doCalls: number; doMethods: string[] }

  /** D1の文(batchは1回)とDO stubのmethod呼び出しを数えるenv。 */
  function countingEnv(counts: Counts): Env {
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === 'batch') return (statements: D1PreparedStatement[]) => { counts.d1 += 1; return target.batch(statements); };
        if (key !== 'prepare') return Reflect.get(target, key, target);
        return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, {
            get(inner, name) {
              const value = Reflect.get(inner, name, inner);
              if (name === 'bind') return (...args: unknown[]) => wrap(value.apply(inner, args));
              if (['all', 'run', 'first', 'raw'].includes(String(name))) {
                return (...args: unknown[]) => { counts.d1 += 1; return value.apply(inner, args); };
              }
              return typeof value === 'function' ? value.bind(inner) : value;
            },
          });
          return wrap(target.prepare(sql));
        };
      },
    });
    const namespace = {
      idFromName: (name: string) => env.PROJECT_STORE.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = env.PROJECT_STORE.get(id);
        return new Proxy(stub, {
          get(target, name) {
            const value = Reflect.get(target, name);
            if (typeof value !== 'function' || typeof name !== 'string') return value;
            // RPCのmethodは`apply`もRPC呼び出しとして扱うので、`Reflect.apply`で呼ぶ。
            return (...args: unknown[]) => {
              counts.doCalls += 1;
              counts.doMethods.push(name);
              return Reflect.apply(value, target, args);
            };
          },
        });
      },
    };
    return { ...env, DB: db, PROJECT_STORE: namespace as unknown as Env['PROJECT_STORE'] };
  }

  async function measure(message: object, init: CallInit): Promise<Counts> {
    const counts: Counts = { d1: 0, doCalls: 0, doMethods: [] };
    const response = await call({ ...init, env: countingEnv(counts), body: JSON.stringify(message) });
    expect(response.status).toBe(200);
    const body = await response.json() as { result?: { isError?: boolean } };
    expect(body.result?.isError, JSON.stringify(body)).toBeFalsy();
    return counts;
  }

  test.each([1, 3])('project数%iでのlist_projects(PAT)とmaintenance_list_projects', async (projects) => {
    const token = await patFor('user-1');
    for (let index = 0; index < projects; index += 1) await projectOwnedBy('user-1', 'count');

    const listed = await measure(toolCall('list_projects'), { token });
    // PAT検証(token参照・last_used更新)、membership一覧、telemetry 1行。DOは呼ばない。
    expect(listed).toEqual({ d1: 4, doCalls: 0, doMethods: [] });

    const maintenance = await measure(toolCall('maintenance_list_projects'), {
      token: AUTO_MAINTENANCE_TOKEN, headers: { 'x-ltm-operation-mode': 'maintenance' },
    });
    // D1のproject一覧とtelemetry 1行。DOはprojectごとにstats・getSettingsの2回、`__shared__`のstatsが1回。
    expect(maintenance.d1).toBe(2);
    expect(maintenance.doCalls).toBe(2 * projects + 1);
    expect(maintenance.doMethods.filter((name) => name === 'stats')).toHaveLength(projects + 1);
    expect(maintenance.doMethods.filter((name) => name === 'maintenance')).toHaveLength(projects);
  });
});
