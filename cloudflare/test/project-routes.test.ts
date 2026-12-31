import { env } from 'cloudflare:workers';
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createPat } from '@/lib/auth/pat-core';
import { DEFAULT_MAINTENANCE_SETTINGS } from '@/lib/maintenance/policy';
import { SHARED_PROJECT_ID } from '@/lib/slug';
import { FirestoreMetadataStore } from '@/lib/storage/firestore-metadata';

import type { Env } from '../src/env';
import { createApp } from '../src/index';
import { DoMemoryRouter } from '../src/memory/router';
import type { ProjectStore } from '../src/project-store';
import { D1AuthStore } from '../src/storage/d1-auth-store';
import { DoDocumentGateway } from '../src/storage/do-document-gateway';
import type { D1Sql } from '../src/storage/d1-sql';
import { D1UserDirectory } from '../src/storage/d1-user-directory';
import { D1WebSessionStore } from '../src/storage/d1-web-session-store';
import { freshD1 } from './d1-helpers';

const ORIGIN = 'https://example.com';
// vitest.config.tsのminiflare bindings(test専用の値)。
const CURATOR = 'curator-1';
const NOW = '2026-12-20T00:00:00.000Z';

let counter = 0;
// DOの状態はtest間で残るため、projectと記憶の名前をtestごとに変える。
const unique = (base: string) => `routes-${base}-${counter++}`;

let sql: D1Sql;
let authStore: D1AuthStore;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  sql = await freshD1();
  authStore = new D1AuthStore(sql);
  app = createApp();
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface CallInit extends RequestInit {
  /** `ltm_session` cookieの値。 */
  session?: string;
  /** 状態を変えるrequestの`Origin`。省略時は同一origin。nullなら付けない。 */
  origin?: string | null;
  /** JSONで送るbody。 */
  json?: unknown;
  env?: Env;
}

async function call(path: string, init: CallInit = {}): Promise<Response> {
  const { session, origin = ORIGIN, json, env: bindings = env, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('host', 'example.com');
  if (session) headers.set('cookie', `ltm_session=${session}`);
  if (origin !== null && (rest.method ?? 'GET') !== 'GET') headers.set('origin', origin);
  if (json !== undefined) headers.set('content-type', 'application/json');
  const ctx = createExecutionContext();
  const body = json !== undefined ? JSON.stringify(json) : rest.body;
  const response = await app.fetch(new Request(ORIGIN + path, { ...rest, headers, body }), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

/** Webで一度ログインしたuser(D1の`users`に行がある)と、そのsession cookieの値。dev-bootstrapと同じ作り方。 */
async function signedIn(uid: string, email = `${uid}@okakam.net`): Promise<string> {
  await new D1UserDirectory(sql).upsert({ uid, email }, NOW);
  return (await new D1WebSessionStore(sql).create(uid, new Date().toISOString())).id;
}

/** ログインしたことのあるuser(sessionは使わない)。 */
async function registered(uid: string, email = `${uid}@okakam.net`): Promise<void> {
  await new D1UserDirectory(sql).upsert({ uid, email }, NOW);
}

async function createProject(session: string, base = 'project'): Promise<string> {
  const projectId = unique(base);
  const response = await call('/api/projects', { method: 'POST', session, json: { slug: projectId } });
  expect(response.status).toBe(201);
  return projectId;
}

async function rows<T>(query: string, ...args: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(query).bind(...args).all<T>()).results;
}

const stubFor = (projectId: string) => env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId));

async function projectRecordInDo(projectId: string) {
  return runInDurableObject(stubFor(projectId), (_instance, state) =>
    new FirestoreMetadataStore(new DoDocumentGateway(state.storage)).getProject(projectId));
}

async function settingsInDo(projectId: string) {
  return runInDurableObject(stubFor(projectId), (_instance, state) =>
    new FirestoreMetadataStore(new DoDocumentGateway(state.storage)).getMaintenanceSettings(projectId));
}

function router(grantsSharedWrite = false): DoMemoryRouter {
  return new DoMemoryRouter(env, authStore, { grantsSharedWrite });
}

type Namespace = DurableObjectNamespace<ProjectStore>;

/** `ensureProject`だけが失敗するDO namespace(project作成時のDO障害)。 */
function envWithFailingEnsure(): Env {
  const namespace = {
    idFromName: (name: string) => env.PROJECT_STORE.idFromName(name),
    get: () => ({ ensureProject: () => Promise.reject(new Error('project store unavailable')) }),
  } as unknown as Namespace;
  return { ...env, PROJECT_STORE: namespace };
}

/** `invoke`の指定methodの直前に`before`を実行してから、本物のDOへ転送するnamespace。 */
function envWithHook(method: string, before: () => Promise<void>): Env {
  const namespace = {
    idFromName: (name: string) => env.PROJECT_STORE.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = env.PROJECT_STORE.get(id);
      return {
        ensureProject: (...args: Parameters<typeof stub.ensureProject>) => stub.ensureProject(...args),
        maintenance: (...args: Parameters<typeof stub.maintenance>) => stub.maintenance(...args),
        curation: (...args: Parameters<typeof stub.curation>) => stub.curation(...args),
        stats: (...args: Parameters<typeof stub.stats>) => stub.stats(...args),
        invoke: async (...args: Parameters<typeof stub.invoke>) => {
          if (args[1] === method) await before();
          return stub.invoke(...args);
        },
      };
    },
  } as unknown as Namespace;
  return { ...env, PROJECT_STORE: namespace };
}

/** JSONの全objectのkeyを再帰的に集める。 */
function allKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) allKeys(item, keys);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      keys.add(key);
      allKeys(item, keys);
    }
  }
  return keys;
}

const enabledSettings = (version: number) => ({
  ...DEFAULT_MAINTENANCE_SETTINGS,
  review_days: { ...DEFAULT_MAINTENANCE_SETTINGS.review_days },
  enabled: true,
  version,
});

async function enableMaintenance(session: string, projectId: string): Promise<number> {
  const response = await call(`/api/projects/${projectId}/maintenance`, { method: 'PATCH', session, json: enabledSettings(0) });
  expect(response.status).toBe(200);
  return ((await response.json()) as { version: number }).version;
}

const SECRET_BODY = 'この本文は履歴応答に出してはならない';
const SOURCE_URL = 'https://docs.example.org/private-source';

/**
 * 自動棚卸しを有効にしたprojectに、URL出典を付けてからarchiveした記憶を作る(revisionが2つできる)。
 * 記憶の作成・棚卸しはMCP(自動棚卸し)の経路と同じrouterで行う。
 */
async function archivedMemory(session: string) {
  const projectId = await createProject(session, 'history');
  const version = await enableMaintenance(session, projectId);
  const svc = router();
  const saved = await svc.saveAsync(projectId, { name: unique('note'), description: '履歴の確認', type: 'reference', body: SECRET_BODY });
  let current = (await svc.getMaintenanceMemory(projectId, saved.id))!;
  const reviewed = await svc.applyMutationAsync({
    operation_id: unique('review'), project_id: projectId, expected_hashes: { [saved.id]: current.content_hash },
    expected_settings_version: version,
    action: {
      type: 'review', memory_id: saved.id, review_state: 'confirmed', next_review_at: '2027-06-01T00:00:00.000Z',
      // 確認日時のない出典でも、続くarchiveで書き直せることを兼ねて確かめる。
      sources: [{ kind: 'url', url: SOURCE_URL, captured_at: '2026-12-01T00:00:00.000Z' }],
    },
    reason_code: 'confirmed', now: '2026-12-10T00:00:00.000Z',
  });
  expect(reviewed.outcome).toBe('applied');
  current = (await svc.getMaintenanceMemory(projectId, saved.id))!;
  expect(current.memory.sources).toEqual([expect.objectContaining({ url: SOURCE_URL })]);
  const archived = await svc.applyMutationAsync({
    operation_id: unique('archive'), project_id: projectId, expected_hashes: { [saved.id]: current.content_hash },
    expected_settings_version: version,
    action: { type: 'archive', memory_id: saved.id, archive_reason: 'completed' },
    reason_code: 'completed', now: '2026-12-11T00:00:00.000Z',
  });
  expect(archived.outcome).toBe('applied');
  const after = (await svc.getMaintenanceMemory(projectId, saved.id))!;
  const revisions = await svc.listRevisionsAsync(projectId, saved.id);
  expect(revisions.length).toBeGreaterThanOrEqual(2);
  return { projectId, memoryId: saved.id, currentHash: after.content_hash, revisions };
}

describe('/api/projects', () => {
  test('project作成でD1とDOの両方にprojectができ、作成者がownerになる', async () => {
    const session = await signedIn('owner-1');
    const projectId = unique('create');

    const response = await call('/api/projects', { method: 'POST', session, json: { slug: projectId } });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ project_id: projectId, owner_user_id: 'owner-1' });
    expect(await rows('SELECT project_id, owner_user_id FROM projects')).toEqual([{ project_id: projectId, owner_user_id: 'owner-1' }]);
    expect(await rows('SELECT project_id, user_id, role FROM project_members'))
      .toEqual([{ project_id: projectId, user_id: 'owner-1', role: 'owner' }]);
    expect(await projectRecordInDo(projectId)).toMatchObject({ project_id: projectId, owner_user_id: 'owner-1' });

    const listed = await call('/api/projects', { session });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([expect.objectContaining({ project_id: projectId, owner_user_id: 'owner-1', role: 'owner' })]);
  });

  test('一覧は本人がmemberのprojectだけを返す', async () => {
    const owner = await signedIn('owner-1');
    const outsider = await signedIn('outsider-1');
    await createProject(owner);

    const listed = await call('/api/projects', { session: outsider });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([]);
  });

  test('既存projectは409、__shared__と不正なslugは400、未ログインは401', async () => {
    const session = await signedIn('owner-1');
    const projectId = await createProject(session);

    const duplicate = await call('/api/projects', { method: 'POST', session, json: { slug: projectId } });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.text()).toBe('project already exists');

    // `__shared__`はslugの形式検査で先に400になる(Cloud Runと同じ)。
    const shared = await call('/api/projects', { method: 'POST', session, json: { slug: SHARED_PROJECT_ID } });
    expect(shared.status).toBe(400);

    expect((await call('/api/projects', { method: 'POST', session, json: { slug: 'Bad_Project' } })).status).toBe(400);
    expect((await call('/api/projects', { method: 'POST', session, json: {} })).status).toBe(400);

    const anonymous = await call('/api/projects', { method: 'POST', json: { slug: unique('anon') } });
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).toBe('authentication required');
    expect((await call('/api/projects')).status).toBe(401);
    expect(await rows('SELECT project_id FROM projects')).toEqual([{ project_id: projectId }]);
  });

  test('別originのPOSTはmiddlewareの403 forbidden、MCPのBearer(PAT)はweb APIの認証に使えない', async () => {
    const session = await signedIn('owner-1');
    const projectId = unique('csrf');

    const crossOrigin = await call('/api/projects', { method: 'POST', session, origin: 'https://evil.example', json: { slug: projectId } });
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.text()).toBe('forbidden');
    expect(crossOrigin.headers.get('cache-control')).toBe('no-store');
    const noOrigin = await call('/api/projects', { method: 'POST', session, origin: null, json: { slug: projectId } });
    expect(noOrigin.status).toBe(403);

    const { token } = await createPat('owner-1', 'web', undefined, authStore);
    const bearer = await call('/api/projects', { method: 'POST', headers: { authorization: `Bearer ${token}` }, json: { slug: projectId } });
    expect(bearer.status).toBe(401);
    expect((await call('/api/projects', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    expect(await rows('SELECT project_id FROM projects')).toEqual([]);
  });

  test('DOのensureProjectが失敗しても201を返し、最初の書き込みでrouterがDOのprojectを補う', async () => {
    const session = await signedIn('owner-1');
    const projectId = unique('repair');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const created = await call('/api/projects', { method: 'POST', session, json: { slug: projectId }, env: envWithFailingEnsure() });

    expect(created.status).toBe(201);
    expect(await rows('SELECT project_id FROM projects')).toEqual([{ project_id: projectId }]);
    expect(warn).toHaveBeenCalled();
    expect(await projectRecordInDo(projectId)).toBeNull();

    // 次の書き込み(MCPのremember_reference)で、routerがD1のownerでensureProjectして再試行する。
    const { token } = await createPat('owner-1', 'mcp', undefined, authStore);
    const ctx = createExecutionContext();
    const saved = await app.fetch(new Request(`${ORIGIN}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'remember_reference', arguments: { project_id: projectId, name: 'first-note', description: '最初の記憶', body: '本文' } },
      }),
    }), env, ctx);
    await waitOnExecutionContext(ctx);
    const result = (await saved.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(result.result.isError, result.result.content[0]?.text).not.toBe(true);
    expect(result.result.content[0]?.text).toMatch(/^saved reference memory first-note \(/);
    expect(await projectRecordInDo(projectId)).toMatchObject({ project_id: projectId, owner_user_id: 'owner-1' });
  });
});

describe('DELETE /api/projects/:id', () => {
  const remove = (projectId: string, init: CallInit = {}) =>
    call(`/api/projects/${projectId}`, { method: 'DELETE', json: { confirm: projectId }, ...init });
  const objects = async (projectId: string) => (await env.MARKDOWN.list({ prefix: `${projectId}/` })).objects.length;
  const projectWithMemory = async (session: string) => {
    const projectId = await createProject(session, 'delete');
    await router().saveAsync(projectId, { name: 'kept-note', description: '削除の確認', type: 'project', body: SECRET_BODY });
    return projectId;
  };
  /** `destroy`だけが失敗するDO namespace。 */
  const envWithFailingDestroy = (projectId: string): Env => ({
    ...env,
    PROJECT_STORE: {
      idFromName: (name: string) => env.PROJECT_STORE.idFromName(name),
      get: () => ({ destroy: () => Promise.reject(new Error(`cannot delete ${projectId}`)) }),
    } as unknown as Namespace,
  });

  test('ownerが削除すると中身もmembershipも消え、同じ名前で空のprojectを作れる', async () => {
    const owner = await signedIn('owner-1');
    const projectId = await projectWithMemory(owner);

    expect((await remove(projectId, { session: owner })).status).toBe(204);
    expect(await (await call('/api/projects', { session: owner })).json()).toEqual([]);
    expect((await call(`/api/projects/${projectId}/members`, { session: owner })).status).toBe(403);
    expect(await objects(projectId)).toBe(0);
    expect((await remove(projectId, { session: owner })).status).toBe(403);

    expect((await call('/api/projects', { method: 'POST', session: owner, json: { slug: projectId } })).status).toBe(201);
    expect(await projectRecordInDo(projectId)).toMatchObject({ owner_user_id: 'owner-1' });
    expect(await router().listSummaries(projectId)).toEqual([]);
    await router().saveAsync(projectId, { name: 'new-note', description: '作り直し', type: 'project', body: '本文' });
    expect((await router().listSummaries(projectId)).map(({ name }) => name)).toEqual(['new-note']);
  });

  test('確認の名前が違えば400、owner以外・存在しないproject・__shared__・別originは403、未ログインは401', async () => {
    const owner = await signedIn('owner-1');
    const member = await signedIn('member-1');
    const outsider = await signedIn('outsider-1');
    const projectId = await projectWithMemory(owner);
    await authStore.addMember(projectId, 'member-1');

    for (const json of [{ confirm: 'another' }, {}, undefined]) {
      expect((await remove(projectId, { session: owner, json })).status, JSON.stringify(json)).toBe(400);
    }
    expect((await remove(projectId, { session: member })).status).toBe(403);
    expect((await remove(projectId, { session: outsider })).status).toBe(403);
    expect((await remove(unique('missing'), { session: owner })).status).toBe(403);
    expect((await remove(SHARED_PROJECT_ID, { session: owner })).status).toBe(403);
    expect((await remove(projectId, { session: owner, origin: 'https://evil.example' })).status).toBe(403);
    expect((await remove(projectId)).status).toBe(401);

    expect(await objects(projectId)).toBe(1);
    expect((await router().listSummaries(projectId)).map(({ name }) => name)).toEqual(['kept-note']);
  });

  test('中身を消せなければ503を返してprojectを残し、もう一度削除できる', async () => {
    const owner = await signedIn('owner-1');
    const projectId = await projectWithMemory(owner);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const failed = await remove(projectId, { session: owner, env: envWithFailingDestroy(projectId) });

    expect(failed.status).toBe(503);
    expect(await failed.text()).toBe('project deletion failed');
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(projectId);
    expect(await (await call('/api/projects', { session: owner })).json()).toHaveLength(1);
    expect((await remove(projectId, { session: owner })).status).toBe(204);
  });

  test('D1から消す前に止まったprojectがあっても、一覧と全体の検索は動き、もう一度削除できる', async () => {
    const owner = await signedIn('owner-1');
    const halfDeleted = await projectWithMemory(owner);
    const other = await projectWithMemory(owner);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(D1AuthStore.prototype, 'deleteProject').mockRejectedValueOnce(new Error('d1 unavailable'));
    expect((await remove(halfDeleted, { session: owner })).status).toBe(503);

    const listed = await call('/api/views/projects', { session: owner });
    expect(listed.status).toBe(200);
    expect((await listed.json() as { projects: unknown[] }).projects).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: halfDeleted, count: 0 }), expect.objectContaining({ id: other, count: 1 }),
    ]));
    const found = await call('/api/views/search?q=kept-note', { session: owner });
    expect(found.status).toBe(200);
    expect((await found.json() as { results: Array<{ project_id: string }> }).results.map((item) => item.project_id)).toEqual([other]);
    expect((await call(`/api/views/projects/${halfDeleted}`, { session: owner })).status).toBe(200);
    expect((await remove(halfDeleted, { session: owner })).status).toBe(204);
  });
});

describe('/api/projects/:id/members', () => {
  test('ownerはログイン済みuserをemailで追加し、一覧・role変更・削除できる', async () => {
    const owner = await signedIn('owner-1');
    await registered('member-1', 'Member.One@okakam.net');
    const projectId = await createProject(owner);
    const path = `/api/projects/${projectId}/members`;

    const added = await call(path, { method: 'POST', session: owner, json: { email: 'MEMBER.One@okakam.net' } });
    expect(added.status).toBe(201);
    expect(await added.json()).toEqual({ project_id: projectId, user_id: 'member-1', email: 'member.one@okakam.net', role: 'member' });

    const listed = await call(path, { session: owner });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([
      { user_id: 'member-1', email: 'member.one@okakam.net', role: 'member' },
      { user_id: 'owner-1', email: 'owner-1@okakam.net', role: 'owner' },
    ]);

    const promoted = await call(path, { method: 'PATCH', session: owner, json: { user_id: 'member-1', role: 'owner' } });
    expect(promoted.status).toBe(200);
    expect(await promoted.json()).toEqual({ project_id: projectId, user_id: 'member-1', role: 'owner' });
    // ownerが2人いれば、片方をmemberへ戻せる。
    const demoted = await call(path, { method: 'PATCH', session: owner, json: { user_id: 'member-1', role: 'member' } });
    expect(demoted.status).toBe(200);

    const removed = await call(`${path}?user_id=member-1`, { method: 'DELETE', session: owner });
    expect(removed.status).toBe(204);
    expect(await rows('SELECT user_id, role FROM project_members WHERE project_id = ?', projectId))
      .toEqual([{ user_id: 'owner-1', role: 'owner' }]);
  });

  test('最後のownerはmemberへ変更も削除もできない(409)', async () => {
    const owner = await signedIn('owner-1');
    await registered('owner-2');
    const projectId = await createProject(owner);
    const path = `/api/projects/${projectId}/members`;

    const demote = await call(path, { method: 'PATCH', session: owner, json: { user_id: 'owner-1', role: 'member' } });
    expect(demote.status).toBe(409);
    expect(await demote.text()).toBe('at least one owner is required');
    const remove = await call(`${path}?user_id=owner-1`, { method: 'DELETE', session: owner });
    expect(remove.status).toBe(409);
    expect(await rows('SELECT user_id, role FROM project_members WHERE project_id = ?', projectId))
      .toEqual([{ user_id: 'owner-1', role: 'owner' }]);

    // 別のownerを足せば、元のownerを外せる。
    expect((await call(path, { method: 'POST', session: owner, json: { email: 'owner-2@okakam.net', role: 'owner' } })).status).toBe(201);
    expect((await call(`${path}?user_id=owner-1`, { method: 'DELETE', session: owner })).status).toBe(204);
    expect(await rows('SELECT user_id, role FROM project_members WHERE project_id = ?', projectId))
      .toEqual([{ user_id: 'owner-2', role: 'owner' }]);
  });

  test('一度もログインしていないemail・許可外domainのemailは追加できない(400)', async () => {
    const owner = await signedIn('owner-1');
    await registered('outside-1', 'someone@example.com');
    const projectId = await createProject(owner);
    const path = `/api/projects/${projectId}/members`;

    for (const email of ['never-signed-in@okakam.net', 'someone@example.com']) {
      const response = await call(path, { method: 'POST', session: owner, json: { email } });
      expect(response.status, email).toBe(400);
      expect(await response.text()).toBe('member account was not found');
    }
    expect(await rows('SELECT user_id FROM project_members WHERE project_id = ?', projectId)).toEqual([{ user_id: 'owner-1' }]);
  });

  test('memberはmemberを管理できず(403)、一覧は読める。memberでないuserは一覧も読めない', async () => {
    const owner = await signedIn('owner-1');
    const member = await signedIn('member-1');
    const outsider = await signedIn('outsider-1');
    await registered('other-1');
    const projectId = await createProject(owner);
    const path = `/api/projects/${projectId}/members`;
    expect((await call(path, { method: 'POST', session: owner, json: { email: 'member-1@okakam.net' } })).status).toBe(201);

    for (const init of [
      { method: 'POST', json: { email: 'other-1@okakam.net' } },
      { method: 'PATCH', json: { user_id: 'member-1', role: 'owner' } },
    ] as const) {
      const response = await call(path, { ...init, session: member });
      expect(response.status, init.method).toBe(403);
      expect(await response.text()).toBe('project access denied');
    }
    expect((await call(`${path}?user_id=owner-1`, { method: 'DELETE', session: member })).status).toBe(403);
    expect((await call(path, { session: member })).status).toBe(200);
    expect((await call(path, { session: outsider })).status).toBe(403);
    expect((await call(path, { method: 'POST', session: outsider, json: { email: 'other-1@okakam.net' } })).status).toBe(403);
    expect(await rows('SELECT user_id, role FROM project_members WHERE project_id = ? ORDER BY user_id', projectId)).toEqual([
      { user_id: 'member-1', role: 'member' },
      { user_id: 'owner-1', role: 'owner' },
    ]);
  });

  test('__shared__にはmemberを追加できず、未ログインは401、別originは403 forbidden', async () => {
    const owner = await signedIn('owner-1');
    await registered('member-1');
    const projectId = await createProject(owner);

    const shared = await call(`/api/projects/${SHARED_PROJECT_ID}/members`, { method: 'POST', session: owner, json: { email: 'member-1@okakam.net' } });
    expect(shared.status).toBe(403);
    expect((await call(`/api/projects/${projectId}/members`)).status).toBe(401);
    const crossOrigin = await call(`/api/projects/${projectId}/members`, {
      method: 'POST', session: owner, origin: 'https://evil.example', json: { email: 'member-1@okakam.net' },
    });
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.text()).toBe('forbidden');
    expect(await rows('SELECT user_id FROM project_members WHERE project_id = ?', projectId)).toEqual([{ user_id: 'owner-1' }]);
  });
});

describe('/api/projects/:id/maintenance', () => {
  test('ownerはsession cookieとOriginのPATCHで自動棚卸しを有効にでき、設定はDOに入る', async () => {
    const owner = await signedIn('owner-1');
    const projectId = await createProject(owner);
    const path = `/api/projects/${projectId}/maintenance`;

    const initial = await call(path, { session: owner });
    expect(initial.status).toBe(200);
    expect(initial.headers.get('cache-control')).toBe('no-store');
    expect(await initial.json()).toEqual({ ...DEFAULT_MAINTENANCE_SETTINGS });

    const updated = await call(path, { method: 'PATCH', session: owner, json: enabledSettings(0) });
    expect(updated.status).toBe(200);
    expect(updated.headers.get('cache-control')).toBe('no-store');
    expect(await updated.json()).toEqual(enabledSettings(1));

    expect(await (await call(path, { session: owner })).json()).toEqual(enabledSettings(1));
    expect(await settingsInDo(projectId)).toEqual(enabledSettings(1));
    // 設定はD1に置かない(D1には自動棚卸しのtableがない)。
    expect(await rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%maint%'")).toEqual([]);
  });

  test('memberは設定を読めず変更もできない(403)', async () => {
    const owner = await signedIn('owner-1');
    const member = await signedIn('member-1');
    const projectId = await createProject(owner);
    await authStore.addMember(projectId, 'member-1', 'member');
    const path = `/api/projects/${projectId}/maintenance`;

    const read = await call(path, { session: member });
    expect(read.status).toBe(403);
    expect(await read.text()).toBe('project access denied');
    const write = await call(path, { method: 'PATCH', session: member, json: enabledSettings(0) });
    expect(write.status).toBe(403);
    expect(await settingsInDo(projectId)).toMatchObject({ enabled: false, version: 0 });
  });

  test('更新の直前にmembershipを読み直し、降格されたownerは変更できない', async () => {
    const owner = await signedIn('owner-1');
    await registered('owner-2');
    const projectId = await createProject(owner);
    const path = `/api/projects/${projectId}/maintenance`;
    expect((await call(path, { session: owner })).status).toBe(200);

    await authStore.addMember(projectId, 'owner-2', 'owner');
    await authStore.setMemberRole(projectId, 'owner-1', 'member');

    const response = await call(path, { method: 'PATCH', session: owner, json: enabledSettings(0) });
    expect(response.status).toBe(403);
    expect(await settingsInDo(projectId)).toMatchObject({ enabled: false, version: 0 });
  });

  test('version不一致は409、不正な設定は400、__shared__は403、未ログインは401、別originは403 forbidden', async () => {
    const owner = await signedIn('owner-1');
    const projectId = await createProject(owner);
    const path = `/api/projects/${projectId}/maintenance`;

    const stale = await call(path, { method: 'PATCH', session: owner, json: enabledSettings(5) });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toBe('maintenance settings changed; reload and retry');
    const invalid = await call(path, { method: 'PATCH', session: owner, json: { ...enabledSettings(0), review_days: { project: 0 } } });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toBe('invalid maintenance settings');
    const broken = await call(path, { method: 'PATCH', session: owner, body: '{', headers: { 'content-type': 'application/json' } });
    expect(broken.status).toBe(400);
    expect(await broken.text()).toBe('invalid JSON body');

    expect((await call(`/api/projects/${SHARED_PROJECT_ID}/maintenance`, { session: owner })).status).toBe(403);
    expect((await call(path)).status).toBe(401);
    const crossOrigin = await call(path, { method: 'PATCH', session: owner, origin: 'https://evil.example', json: enabledSettings(0) });
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.text()).toBe('forbidden');
    expect(await settingsInDo(projectId)).toMatchObject({ enabled: false, version: 0 });
  });
});

describe('/api/projects/:id/maintenance/history', () => {
  test('履歴はarchiveとrevisionのmetadataを返し、本文・source URL・内部object keyを含めない', async () => {
    const owner = await signedIn('owner-1');
    const { projectId, memoryId, currentHash, revisions } = await archivedMemory(owner);

    const response = await call(`/api/projects/${projectId}/maintenance/history?memory_id=${memoryId}`, { session: owner });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      archives: [expect.objectContaining({ memory_id: memoryId, archive_reason: 'completed', current_hash: currentHash })],
      selected_memory: { memory_id: memoryId, status: 'archived', current_hash: currentHash },
    });
    expect((body.events as unknown[]).length).toBe(2);
    expect((body.selected_memory as { revisions: Array<{ id: string }> }).revisions.map((revision) => revision.id).sort())
      .toEqual(revisions.map((revision) => revision.id).sort());
    const keys = allKeys(body);
    for (const key of ['body', 'url', 'content_key', 'sources']) expect(keys.has(key), key).toBe(false);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(SECRET_BODY);
    expect(serialized).not.toContain(SOURCE_URL);
    expect(serialized).not.toContain(`${projectId}/memories/`);
  });

  test('memberは履歴を読めず、sharedの履歴はcurator UIDだけが読める', async () => {
    const owner = await signedIn('owner-1');
    const member = await signedIn('member-1');
    const curator = await signedIn(CURATOR);
    const projectId = await createProject(owner);
    await authStore.addMember(projectId, 'member-1', 'member');

    expect((await call(`/api/projects/${projectId}/maintenance/history`, { session: member })).status).toBe(403);
    expect((await call(`/api/projects/${projectId}/maintenance/history`, { session: owner })).status).toBe(200);
    expect((await call(`/api/projects/${projectId}/maintenance/history`, { session: curator })).status).toBe(403);

    const sharedPath = `/api/projects/${SHARED_PROJECT_ID}/maintenance/history`;
    expect((await call(sharedPath, { session: owner })).status).toBe(403);
    const shared = await call(sharedPath, { session: curator });
    expect(shared.status).toBe(200);
    expect(await shared.json()).toMatchObject({ events: expect.any(Array), archives: expect.any(Array), selected_memory: null });
  });

  test('不正なcursor・limitは400、存在しない記憶は404(DOから返った例外もCloud Runと同じ応答にする)', async () => {
    const owner = await signedIn('owner-1');
    const projectId = await createProject(owner);
    const path = `/api/projects/${projectId}/maintenance/history`;

    const cursor = await call(`${path}?after=not-a-cursor`, { session: owner });
    expect(cursor.status).toBe(400);
    expect(await cursor.text()).toBe('invalid history cursor');
    const limit = await call(`${path}?limit=0`, { session: owner });
    expect(limit.status).toBe(400);
    expect(await limit.text()).toBe('invalid history query');
    const missing = await call(`${path}?memory_id=missing-memory`, { session: owner });
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('memory not found');
  });
});

describe('/api/projects/:id/maintenance/restore', () => {
  test('ownerはarchiveした記憶をrevisionから復元できる', async () => {
    const owner = await signedIn('owner-1');
    const { projectId, memoryId, currentHash, revisions } = await archivedMemory(owner);
    const revision = revisions.find((item) => item.reason_code === 'completed')!;

    const response = await call(`/api/projects/${projectId}/maintenance/restore`, {
      method: 'POST', session: owner,
      json: { memory_id: memoryId, revision_id: revision.id, expected_hash: currentHash, operation_id: unique('restore') },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ outcome: 'applied', memory_id: memoryId, status: 'active' });
    expect((await router().getMaintenanceMemory(projectId, memoryId))!.memory.status ?? 'active').toBe('active');
  });

  test('復元の直前にmembershipを読み直し、途中で降格されたownerは復元できない', async () => {
    const owner = await signedIn('owner-1');
    await registered('owner-2');
    const { projectId, memoryId, currentHash, revisions } = await archivedMemory(owner);
    await authStore.addMember(projectId, 'owner-2', 'owner');
    // 最初の確認のあと、revisionを読む間にownerが降格される。
    const demoteDuringCheck = envWithHook('listRevisionsAsync', async () => {
      await authStore.setMemberRole(projectId, 'owner-1', 'member');
    });

    const response = await call(`/api/projects/${projectId}/maintenance/restore`, {
      method: 'POST', session: owner, env: demoteDuringCheck,
      json: { memory_id: memoryId, revision_id: revisions[0]!.id, expected_hash: currentHash, operation_id: unique('restore') },
    });

    expect(response.status).toBe(403);
    expect(await response.text()).toBe('project access denied');
    expect((await authStore.getMembership(projectId, 'owner-1'))?.role).toBe('member');
    expect((await router().getMaintenanceMemory(projectId, memoryId))!.memory.status).toBe('archived');
  });

  test('memberは復元できず、sharedは403、古いhashは409、存在しないrevisionは404', async () => {
    const owner = await signedIn('owner-1');
    const member = await signedIn('member-1');
    const { projectId, memoryId, currentHash, revisions } = await archivedMemory(owner);
    await authStore.addMember(projectId, 'member-1', 'member');
    const path = `/api/projects/${projectId}/maintenance/restore`;
    const input = (overrides: Record<string, unknown> = {}) => ({
      memory_id: memoryId, revision_id: revisions[0]!.id, expected_hash: currentHash, operation_id: unique('restore'), ...overrides,
    });

    expect((await call(path, { method: 'POST', session: member, json: input() })).status).toBe(403);
    expect((await call(`/api/projects/${SHARED_PROJECT_ID}/maintenance/restore`, { method: 'POST', session: owner, json: input() })).status)
      .toBe(403);
    const stale = await call(path, { method: 'POST', session: owner, json: input({ expected_hash: 'c'.repeat(64) }) });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toBe('memory changed; reload history and retry');
    const missing = await call(path, { method: 'POST', session: owner, json: input({ revision_id: 'missing-revision' }) });
    expect(missing.status).toBe(404);
    expect((await call(path, { method: 'POST', session: owner, json: { memory_id: memoryId } })).status).toBe(400);
    expect((await router().getMaintenanceMemory(projectId, memoryId))!.memory.status).toBe('archived');
  });
});

describe('/api/projects/__shared__/maintenance/restore-requests', () => {
  /** `__shared__`の記憶を作り、patchでrevisionを1つ作る(curatorの共有昇格・棚卸しと同じ書き込み権限のrouter)。 */
  async function sharedMemoryWithRevision() {
    const svc = router(true);
    const saved = await svc.saveAsync(SHARED_PROJECT_ID, { name: unique('shared'), description: '共有の記憶', type: 'reference', body: '共有の本文' });
    const before = (await svc.getMaintenanceMemory(SHARED_PROJECT_ID, saved.id))!;
    const patched = await svc.applyMutationAsync({
      operation_id: unique('shared-patch'), project_id: SHARED_PROJECT_ID, expected_hashes: { [saved.id]: before.content_hash },
      action: { type: 'patch', memory_id: saved.id, patch: { body: '更新した共有の本文' } },
      reason_code: 'confirmed', now: '2026-12-10T00:00:00.000Z',
    });
    expect(patched.outcome).toBe('applied');
    const current = (await svc.getMaintenanceMemory(SHARED_PROJECT_ID, saved.id))!;
    const revisions = await svc.listRevisionsAsync(SHARED_PROJECT_ID, saved.id);
    return { memoryId: saved.id, currentHash: current.content_hash, revisionId: revisions[0]!.id };
  }

  const path = `/api/projects/${SHARED_PROJECT_ID}/maintenance/restore-requests`;

  test('curatorだけが復元requestを作成・一覧でき、記憶そのものは変えない', async () => {
    const curator = await signedIn(CURATOR);
    const ordinary = await signedIn('owner-1');
    const { memoryId, currentHash, revisionId } = await sharedMemoryWithRevision();
    const input = { memory_id: memoryId, revision_id: revisionId, expected_hash: currentHash };

    const denied = await call(path, { method: 'POST', session: ordinary, json: input });
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe('shared curator access denied');
    expect((await call(path, { session: ordinary })).status).toBe(403);

    const accepted = await call(path, { method: 'POST', session: curator, json: input });
    expect(accepted.status).toBe(202);
    expect(accepted.headers.get('cache-control')).toBe('no-store');
    expect(await accepted.json()).toMatchObject({ request: { memory_id: memoryId, revision_id: revisionId, state: 'pending', requested_by: CURATOR } });

    const listed = await call(path, { session: curator });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { requests: unknown[] }).requests)
      .toContainEqual(expect.objectContaining({ memory_id: memoryId, state: 'pending' }));
    // requestを作るだけで、復元は次のcurator実行で行う。
    const after = (await router().getMaintenanceMemory(SHARED_PROJECT_ID, memoryId))!;
    expect(after.content_hash).toBe(currentHash);
    expect(after.memory.body).toBe('更新した共有の本文');
  });

  test('古いhashは409、存在しないrevisionは404、shared以外のprojectは404、別originは403 forbidden', async () => {
    const curator = await signedIn(CURATOR);
    const { memoryId, currentHash, revisionId } = await sharedMemoryWithRevision();

    const stale = await call(path, { method: 'POST', session: curator, json: { memory_id: memoryId, revision_id: revisionId, expected_hash: 'c'.repeat(64) } });
    expect(stale.status).toBe(409);
    const missing = await call(path, { method: 'POST', session: curator, json: { memory_id: memoryId, revision_id: 'missing', expected_hash: currentHash } });
    expect(missing.status).toBe(404);
    expect((await call('/api/projects/some-project/maintenance/restore-requests', { session: curator })).status).toBe(404);
    const crossOrigin = await call(path, {
      method: 'POST', session: curator, origin: 'https://evil.example', json: { memory_id: memoryId, revision_id: revisionId, expected_hash: currentHash },
    });
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.text()).toBe('forbidden');
    const listed = await call(path, { session: curator });
    expect(((await listed.json()) as { requests: Array<{ memory_id: string }> }).requests.filter((item) => item.memory_id === memoryId)).toEqual([]);
  });
});

describe('/api/memories/:id', () => {
  async function projectWithMemory() {
    const owner = await signedIn('owner-1');
    const member = await signedIn('member-1');
    const outsider = await signedIn('outsider-1');
    const projectId = await createProject(owner);
    await authStore.addMember(projectId, 'member-1', 'member');
    const saved = await router().saveAsync(projectId, { name: unique('editable'), description: '編集前', type: 'project', body: '編集前の本文' });
    return { owner, member, outsider, projectId, name: saved.name };
  }

  test('memberはPUTで記憶を更新し、DELETEで削除できる', async () => {
    const { member, projectId, name } = await projectWithMemory();

    const updated = await call(`/api/memories/${name}?project_id=${projectId}`, {
      method: 'PUT', session: member, json: { description: '編集後', tags: ['edited'] },
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get('content-type')).toBe('application/json');
    expect(await updated.json()).toMatchObject({ name, description: '編集後', tags: ['edited'], body: '編集前の本文' });

    const deleted = await call(`/api/memories/${name}?project_id=${projectId}`, { method: 'DELETE', session: member });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true });
    const missing = await call(`/api/memories/${name}?project_id=${projectId}`, { method: 'DELETE', session: member });
    expect(missing.status).toBe(404);
  });

  test('memberでないuser・__shared__・project_idなし・未ログイン・別originを拒否する', async () => {
    const { owner, outsider, projectId, name } = await projectWithMemory();
    const path = `/api/memories/${name}?project_id=${projectId}`;

    const outsiderPut = await call(path, { method: 'PUT', session: outsider, json: { description: '侵入' } });
    expect(outsiderPut.status).toBe(403);
    expect(await outsiderPut.text()).toBe('project access denied');
    expect((await call(path, { method: 'DELETE', session: outsider })).status).toBe(403);

    const shared = await call(`/api/memories/${name}?project_id=${SHARED_PROJECT_ID}`, { method: 'PUT', session: owner, json: { description: 'x' } });
    expect(shared.status).toBe(403);
    expect(await shared.text()).toBe('shared scope is read-only');
    const sharedDelete = await call(`/api/memories/${name}?project_id=${SHARED_PROJECT_ID}`, { method: 'DELETE', session: owner });
    expect(sharedDelete.status).toBe(403);

    const noProject = await call(`/api/memories/${name}`, { method: 'PUT', session: owner, json: { description: 'x' } });
    expect(noProject.status).toBe(400);
    expect(await noProject.text()).toBe('project_id query param required');
    const strict = await call(path, { method: 'PUT', session: owner, json: { body: 'x', entities: [] } });
    expect(strict.status).toBe(400);

    expect((await call(path, { method: 'PUT', json: { description: 'x' } })).status).toBe(401);
    const crossOrigin = await call(path, { method: 'DELETE', session: owner, origin: 'https://evil.example' });
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.text()).toBe('forbidden');

    expect((await router().get(projectId, name)).description).toBe('編集前');
  });

  test('壊れたJSONと不正なproject_idは400、存在しない記憶のPUTは404', async () => {
    const { owner, projectId, name } = await projectWithMemory();
    const broken = await call(`/api/memories/${name}?project_id=${projectId}`, { method: 'PUT', session: owner, body: '{' });
    expect(broken.status).toBe(400);
    expect(await broken.text()).toBe('invalid JSON body');

    const invalid = await call(`/api/memories/${name}?project_id=../bad`, { method: 'PUT', session: owner, json: { description: 'x' } });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await invalid.text()).toContain('invalid project_id');

    const missing = await call(`/api/memories/${unique('missing')}?project_id=${projectId}`, { method: 'PUT', session: owner, json: { description: 'x' } });
    expect(missing.status).toBe(404);
  });

  test('予期しない失敗は詳細を返さない', async () => {
    const { owner, projectId, name } = await projectWithMemory();
    vi.spyOn(DoMemoryRouter.prototype, 'updateAsync').mockRejectedValueOnce(new Error('internal detail'));
    const failed = await call(`/api/memories/${name}?project_id=${projectId}`, { method: 'PUT', session: owner, json: { description: 'x' } });
    expect(failed.status).toBe(500);
    expect(await failed.text()).toBe('request failed');
  });
});
