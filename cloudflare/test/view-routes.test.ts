import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createPat } from '@/lib/auth/pat-core';
import type { KgGraphData } from '@/lib/graph/builder';
import type { MemoriesViewResponse, MemoryViewResponse, ProjectsViewResponse, SearchViewResponse } from '@/lib/http/view-types';
import { DEFAULT_MAINTENANCE_SETTINGS } from '@/lib/maintenance/policy';
import type { SaveInput } from '@/lib/memory/types';
import { SHARED_PROJECT_ID } from '@/lib/slug';

import type { Env } from '../src/env';
import { createApp } from '../src/index';
import { DoMemoryRouter } from '../src/memory/router';
import type { ProjectStore } from '../src/project-store';
import { D1AuthStore } from '../src/storage/d1-auth-store';
import type { D1Sql } from '../src/storage/d1-sql';
import { D1UserDirectory } from '../src/storage/d1-user-directory';
import { D1WebSessionStore } from '../src/storage/d1-web-session-store';
import { freshD1 } from './d1-helpers';

const ORIGIN = 'https://example.com';
// vitest.config.tsのminiflare bindings(test専用の値)。
const CURATOR = 'curator-1';
const NOW = '2026-12-20T00:00:00.000Z';

let counter = 0;
// DOの状態はtest間で残るため、projectの名前をtestごとに変える。
const unique = (base: string) => `views-${base}-${counter++}`;

let sql: D1Sql;
let authStore: D1AuthStore;
let app: ReturnType<typeof createApp>;
/** `user-1`(`mine`のowner)のsession cookieの値とPAT。 */
let session: string;
let curatorSession: string;
let pat: string;
let mine: string;
/** `user-1`がmemberでないproject。 */
let othersProject: string;

beforeEach(async () => {
  sql = await freshD1();
  authStore = new D1AuthStore(sql);
  app = createApp();
  session = await signedIn('user-1');
  curatorSession = await signedIn(CURATOR);
  pat = (await createPat('user-1', 'mcp', undefined, authStore)).token;
  mine = await createProject('user-1', 'mine');
  othersProject = await createProject('other-1', 'others');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface CallInit extends RequestInit {
  /** `ltm_session` cookieの値。 */
  session?: string;
  env?: Env;
}

async function call(path: string, init: CallInit = {}): Promise<Response> {
  const { session: cookie, env: bindings = env, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('host', 'example.com');
  if (cookie) headers.set('cookie', `ltm_session=${cookie}`);
  const ctx = createExecutionContext();
  const response = await app.fetch(new Request(ORIGIN + path, { ...rest, headers }), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

/** Webで一度ログインしたuser(D1の`users`に行がある)と、そのsession cookieの値。 */
async function signedIn(uid: string): Promise<string> {
  await new D1UserDirectory(sql).upsert({ uid, email: `${uid}@okakam.net` }, NOW);
  return (await new D1WebSessionStore(sql).create(uid, new Date().toISOString())).id;
}

const router = (grantsSharedWrite = false) => new DoMemoryRouter(env, authStore, { grantsSharedWrite });

/** projectを作り、下の`remember`・`archive`が使うmutationのために自動棚卸しを有効にする(設定のversionは1になる)。 */
async function createProject(owner: string, base: string): Promise<string> {
  const projectId = unique(base);
  await authStore.createProject(projectId, owner);
  await env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId)).ensureProject(projectId, owner);
  await router().maintenanceStore.saveSettings(projectId, { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);
  return projectId;
}

/** 記憶を作る。`updated_at`を決めた値にするため、`now`を渡せるmutationを使う。 */
async function remember(projectId: string, input: Partial<SaveInput> & { name: string }, now = NOW): Promise<string> {
  const result = await router().applyMutationAsync({
    operation_id: unique('create'), project_id: projectId, expected_hashes: {}, expected_settings_version: 1,
    action: { type: 'create', input: { description: `${input.name}の説明`, type: 'project', body: '本文', ...input } },
    reason_code: 'confirmed', now,
  });
  expect(result.outcome).toBe('applied');
  return result.memory_ids[0]!;
}

async function archive(projectId: string, memoryId: string): Promise<void> {
  const current = (await router().getMaintenanceMemory(projectId, memoryId))!;
  const result = await router().applyMutationAsync({
    operation_id: unique('archive'), project_id: projectId, expected_hashes: { [memoryId]: current.content_hash },
    expected_settings_version: 1,
    action: { type: 'archive', memory_id: memoryId, archive_reason: 'completed' },
    reason_code: 'completed', now: NOW,
  });
  expect(result.outcome).toBe('applied');
}

/** `mine`に、置き換え済みのold・置き換え先のnew・種別の違うnote・tagのないplainを作る。更新はplain、note、new、oldの順に新しい。 */
async function seedMemories(): Promise<void> {
  await remember(mine, { name: 'old', tags: ['a'] }, '2026-12-01T00:00:00.000Z');
  await remember(mine, { name: 'new', tags: ['a'], supersedes: ['old'] }, '2026-12-02T00:00:00.000Z');
  await remember(mine, { name: 'note', type: 'feedback', tags: ['a', 'b'] }, '2026-12-03T00:00:00.000Z');
  await remember(mine, { name: 'plain' }, '2026-12-04T00:00:00.000Z');
}

type Namespace = DurableObjectNamespace<ProjectStore>;

/** DOへの呼び出しを`[project ID, method, args]`で記録し、本物のDOへ転送するenv。`fail`があれば転送せずに投げる。 */
function recordingEnv(calls: unknown[][], fail?: Error): Env {
  const namespace = {
    idFromName: (name: string) => env.PROJECT_STORE.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = env.PROJECT_STORE.get(id);
      return {
        stats: async (projectId: string) => {
          calls.push([projectId, 'stats']);
          if (fail) throw fail;
          return stub.stats(projectId);
        },
        invoke: async (...args: Parameters<typeof stub.invoke>) => {
          calls.push([args[0], args[1], args[2]]);
          if (fail) throw fail;
          return stub.invoke(...args);
        },
      };
    },
  } as unknown as Namespace;
  return { ...env, PROJECT_STORE: namespace };
}

describe('認証と認可', () => {
  test.each(['/api/auth/me', '/api/views/projects', '/api/views/projects/p', '/api/views/projects/p/memories',
    '/api/views/projects/p/memories/m', '/api/views/projects/p/graph', '/api/views/search?q=x'])('%s はcookieなし・Bearerだけなら401', async (path) => {
    const anonymous = await call(path);
    expect([anonymous.status, await anonymous.text()]).toEqual([401, 'authentication required']);
    const bearer = await call(path, { headers: { authorization: `Bearer ${pat}` } });
    expect([bearer.status, await bearer.text()]).toEqual([401, 'authentication required']);
  });

  test('memberでないprojectと存在しないprojectは、同じ403と本文を返し、DOを呼ばない', async () => {
    await remember(othersProject, { name: 'm' });
    const calls: unknown[][] = [];
    const bindings = recordingEnv(calls);
    // `/memories/Bad_Name`は、projectを読めないuserへ名前の検査結果(400)を返さない。
    for (const suffix of ['', '/memories', '/memories/m', '/memories/missing', '/memories/Bad_Name', '/graph']) {
      const other = await call(`/api/views/projects/${othersProject}${suffix}`, { session, env: bindings });
      const missing = await call(`/api/views/projects/no-such-project${suffix}`, { session, env: bindings });
      expect([other.status, await other.text()], suffix).toEqual([403, 'project access denied']);
      expect([missing.status, await missing.text()], suffix).toEqual([403, 'project access denied']);
      expect([...other.headers], suffix).toEqual([...missing.headers]);
    }
    expect(calls).toEqual([]);
  });

  test('curatorも、memberでないprojectは読めない', async () => {
    const response = await call(`/api/views/projects/${mine}/memories`, { session: curatorSession });
    expect([response.status, await response.text()]).toEqual([403, 'project access denied']);
  });

  test('memberから外れると、次のrequestから読めない', async () => {
    await remember(othersProject, { name: 'm', description: '検索語' });
    await authStore.addMember(othersProject, 'user-1', 'member');
    expect((await call(`/api/views/projects/${othersProject}/memories/m`, { session })).status).toBe(200);

    await authStore.removeMember(othersProject, 'user-1');

    expect((await call(`/api/views/projects/${othersProject}/memories/m`, { session })).status).toBe(403);
    const { projects } = await (await call('/api/views/projects', { session })).json<ProjectsViewResponse>();
    expect(projects.map((item) => item.id)).not.toContain(othersProject);
    expect(await (await call('/api/views/search?q=検索語', { session })).json()).toEqual({ results: [] });
  });

  test('不正なslugは400、__shared__は誰でも読める', async () => {
    const invalid = await call('/api/views/projects/Bad_Slug', { session });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toMatch(/^invalid project_id: Bad_Slug /);
    const invalidName = await call(`/api/views/projects/${mine}/memories/Bad_Name`, { session });
    expect(invalidName.status).toBe(400);
    expect(await invalidName.text()).toMatch(/^invalid memory name: Bad_Name /);
    for (const suffix of ['', '/memories', '/graph']) {
      expect((await call(`/api/views/projects/${SHARED_PROJECT_ID}${suffix}`, { session })).status, suffix).toBe(200);
    }
  });
});

describe('GET /api/auth/me', () => {
  test('can_manage_shared はcuratorだけtrue', async () => {
    expect(await (await call('/api/auth/me', { session })).json()).toEqual({ user_id: 'user-1', can_manage_shared: false });
    expect(await (await call('/api/auth/me', { session: curatorSession })).json()).toEqual({ user_id: 'curator-1', can_manage_shared: true });
  });

  test('LTM_CURATOR_USER_ID が空なら、だれもcan_manage_sharedにならない', async () => {
    vi.stubEnv('LTM_CURATOR_USER_ID', '');
    expect(await (await call('/api/auth/me', { session: curatorSession })).json()).toEqual({ user_id: 'curator-1', can_manage_shared: false });
  });
});

describe('GET /api/views/projects', () => {
  test('project一覧と検索は、memberのprojectと__shared__だけを含む', async () => {
    // mine・othersProjectの両方に「検索語」を含む記憶がある
    await remember(mine, { name: 'hit', body: '本文にある検索語' });
    await remember(mine, { name: 'miss' });
    await remember(othersProject, { name: 'hit', body: '本文にある検索語' });

    const { projects } = await (await call('/api/views/projects', { session })).json<ProjectsViewResponse>();
    expect(projects.map((item) => item.id).sort()).toEqual(['__shared__', mine].sort());
    expect(projects.find((item) => item.id === mine)).toEqual({ id: mine, count: 2, updated_at: NOW, shared: false });
    expect(projects.find((item) => item.id === SHARED_PROJECT_ID)).toMatchObject({ shared: true });

    const { results } = await (await call('/api/views/search?q=検索語', { session })).json<SearchViewResponse>();
    expect(results.map((item) => item.project_id)).toEqual([mine]);
    expect(results[0]!.memory).toMatchObject({ name: 'hit', type: 'project', description: 'hitの説明', updated_at: NOW });
    expect(results[0]!.memory).not.toHaveProperty('body');
  });
});

describe('GET /api/views/projects/:id', () => {
  test('種別ごとのactiveな件数を、0件の種別も含めて返す', async () => {
    await seedMemories();
    await archive(mine, await remember(mine, { name: 'done' }));
    expect(await (await call(`/api/views/projects/${mine}`, { session })).json())
      .toEqual({ project_id: mine, counts: { user: 0, feedback: 1, project: 3, reference: 0, session: 0 } });
  });
});

describe('GET /api/views/projects/:id/memories', () => {
  const names = async (query: string) => {
    const response = await call(`/api/views/projects/${mine}/memories${query}`, { session });
    expect(response.status).toBe(200);
    return (await response.json<MemoriesViewResponse>()).memories.map((item) => item.name);
  };

  test('記憶の一覧はtype・tagで絞れ、置き換え先を返す', async () => {
    // old(project, tag a)、new(project, tag a, supersedes: [old])、note(feedback, tag a)
    await seedMemories();
    const body = await (await call(`/api/views/projects/${mine}/memories?type=project&tag=a`, { session })).json<MemoriesViewResponse>();
    expect(body.memories.map((item) => item.name).sort()).toEqual(['new', 'old']);
    expect(body.superseded_by).toEqual({ old: 'new' });
    expect(body.memories.find((item) => item.name === 'old')).toEqual({
      id: expect.any(String), name: 'old', type: 'project', description: 'oldの説明', body_chars: 2,
      updated_at: '2026-12-01T00:00:00.000Z', tags: ['a'], links: [],
    });
  });

  test('更新の新しい順、同じ時刻なら名前順に並ぶ。空の条件と未知のtypeは無視する', async () => {
    await seedMemories();
    await remember(mine, { name: 'also-plain' }, '2026-12-04T00:00:00.000Z');
    const all = ['also-plain', 'plain', 'note', 'new', 'old'];
    expect(await names('')).toEqual(all);
    expect(await names('?type=&tag=')).toEqual(all);
    expect(await names('?type=unknown')).toEqual(all);
    expect(await names('?type=project')).toEqual(['also-plain', 'plain', 'new', 'old']);
    expect(await names('?tag=a')).toEqual(['note', 'new', 'old']);
    expect(await names('?type=unknown&tag=b')).toEqual(['note']);
    expect(await names('?tag=none')).toEqual([]);
  });

  test('本文を読まないmethodだけを使い、件数の上限はtypeありで500、なしで2,500', async () => {
    const calls: unknown[][] = [];
    const bindings = recordingEnv(calls);
    const invoked = async (query: string) => {
      calls.length = 0;
      expect((await call(`/api/views/projects/${mine}/memories${query}`, { session, env: bindings })).status).toBe(200);
      return calls.map(([, method, args]) => [method, ...(args as unknown[]).slice(1)]).sort();
    };
    expect(await invoked('')).toEqual([['listSummaries', { limit: 2500 }], ['supersededByMap']]);
    expect(await invoked('?type=project')).toEqual([['listSummaries', { type: 'project', limit: 500 }], ['supersededByMap']]);
    expect(await invoked('?type=project&tag=a')).toEqual([['searchByTagSummaries', ['a'], 'any'], ['supersededByMap']]);
  });
});

describe('GET /api/views/projects/:id/memories/:name', () => {
  test('記憶の詳細は本文を返し、ない名前は404', async () => {
    await seedMemories();
    const found = await (await call(`/api/views/projects/${mine}/memories/old`, { session })).json<MemoryViewResponse>();
    expect(found.memory).toMatchObject({ name: 'old', type: 'project', description: 'oldの説明', tags: ['a'] });
    expect(found.memory.body).toBe('本文');
    expect(found.superseded_by).toBe('new');
    const current = await (await call(`/api/views/projects/${mine}/memories/new`, { session })).json<MemoryViewResponse>();
    expect(current.superseded_by).toBeNull();
    const missing = await call(`/api/views/projects/${mine}/memories/missing`, { session });
    expect([missing.status, await missing.text()]).toEqual([404, 'memory not found']);
  });
});

describe('GET /api/views/projects/:id/graph', () => {
  test('記憶・entity・関係・linkを返し、archive済みの記憶とそれだけが持つentityを含めない', async () => {
    const entity = (name: string) => ({ name, aliases: [] });
    const alphaId = await remember(mine, {
      name: 'alpha', tags: ['a'], links: ['beta'],
      entities: [entity('Worker'), entity('D1')], triples: [['Worker', 'uses', 'D1']],
    });
    const betaId = await remember(mine, { name: 'beta', type: 'reference', entities: [entity('D1')] });
    await archive(mine, await remember(mine, {
      name: 'retired', links: ['alpha'],
      entities: [entity('Worker'), entity('Redis')], triples: [['Worker', 'used', 'Redis']],
    }));

    const response = await call(`/api/views/projects/${mine}/graph`, { session });

    expect(response.status).toBe(200);
    const graph = await response.json<KgGraphData>();
    expect(graph.memories).toEqual([
      { id: alphaId, name: 'alpha', type: 'project', description: 'alphaの説明', tags: ['a'] },
      { id: betaId, name: 'beta', type: 'reference', description: 'betaの説明', tags: [] },
    ]);
    expect(graph.entities.map((item) => item.name)).toEqual(['D1', 'Worker']);
    const entityId = (name: string) => graph.entities.find((item) => item.name === name)!.id;
    expect(graph.memberships).toHaveLength(3);
    expect(graph.memberships).toEqual(expect.arrayContaining([
      { memoryId: alphaId, entityId: entityId('Worker') },
      { memoryId: alphaId, entityId: entityId('D1') },
      { memoryId: betaId, entityId: entityId('D1') },
    ]));
    expect(graph.edges).toEqual([{ srcEntityId: entityId('Worker'), dstEntityId: entityId('D1'), relation: 'uses' }]);
    expect(graph.links).toEqual([{ srcMemoryId: alphaId, dstName: 'beta' }]);
  });
});

describe('GET /api/views/search', () => {
  test('project一覧と同じproject順に、projectごとに50件までの結果を並べる', async () => {
    const second = await createProject('other-1', 'second');
    await authStore.addMember(second, 'user-1', 'member');
    // 語はtestごとに変える(`__shared__`のDOはtest間で残る)。
    const word = unique('word');
    await remember(mine, { name: 'in-mine', description: word }, '2026-12-01T00:00:00.000Z');
    await remember(second, { name: 'in-second', description: word }, '2026-12-02T00:00:00.000Z');
    await router(true).saveAsync(SHARED_PROJECT_ID, { name: unique('shared'), description: word, type: 'reference', body: '本文' });
    const calls: unknown[][] = [];

    const { projects } = await (await call('/api/views/projects', { session })).json<ProjectsViewResponse>();
    const { results } = await (await call(`/api/views/search?q=${word}`, { session, env: recordingEnv(calls) })).json<SearchViewResponse>();

    // `__shared__`は今保存したので最も新しい。
    expect(projects.map((item) => item.id)).toEqual([SHARED_PROJECT_ID, second, mine]);
    expect(results.map((item) => item.project_id)).toEqual([SHARED_PROJECT_ID, second, mine]);
    const searches = calls.filter(([, method]) => method !== 'stats');
    expect(searches).toHaveLength(3);
    for (const [projectId, method, args] of searches) {
      expect([method, args]).toEqual(['searchSummaries', [projectId, word, { limit: 50 }]]);
    }
  });

  test.each(['', '?q='])('空のq(%s)は検索せず、空の結果を返す', async (query) => {
    const calls: unknown[][] = [];
    const response = await call(`/api/views/search${query}`, { session, env: recordingEnv(calls) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [] });
    expect(calls).toEqual([]);
  });
});

describe('応答', () => {
  test('応答はcacheさせない', async () => {
    await remember(mine, { name: 'm' });
    for (const path of ['/api/auth/me', '/api/views/projects', `/api/views/projects/${mine}`, `/api/views/projects/${mine}/memories`,
      `/api/views/projects/${mine}/memories/m`, `/api/views/projects/${mine}/graph`, '/api/views/search?q=x']) {
      const response = await call(path, { session });
      expect(response.status, path).toBe(200);
      expect(response.headers.get('cache-control'), path).toBe('no-store');
      expect(response.headers.get('content-type'), path).toMatch(/^application\/json/);
    }
    // 権限やsessionは変わるので、エラーもcacheさせない。
    for (const path of [`/api/views/projects/${othersProject}`, `/api/views/projects/${mine}/memories/missing`, '/api/views/projects/Bad_Slug']) {
      const response = await call(path, { session });
      expect(response.status, path).toBeGreaterThanOrEqual(400);
      expect(response.headers.get('cache-control'), path).toBe('no-store');
      expect(response.headers.get('content-type'), path).toMatch(/^text\/plain/);
    }
  });

  test('想定外の失敗は500 request failedとし、logにはerrorの名前だけを出す', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new TypeError(`secret detail about ${mine}`);
    for (const path of ['/api/views/projects', `/api/views/projects/${mine}/memories/m`, '/api/views/search?q=x']) {
      log.mockClear();
      const response = await call(path, { session, env: recordingEnv([], failure) });
      expect([response.status, await response.text()], path).toEqual([500, 'request failed']);
      expect(log.mock.calls, path).toEqual([[expect.any(String), 'TypeError']]);
      expect(JSON.stringify(log.mock.calls), path).not.toMatch(new RegExp(`secret detail|${mine}`));
    }
  });
});
