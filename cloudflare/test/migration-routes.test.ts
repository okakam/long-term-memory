import { env } from 'cloudflare:workers';
import { beforeEach, expect, it } from 'vitest';

import { computeHash } from '@/lib/markdown/hash';
import { MAX_DOCUMENTS_PER_PAGE, MAX_OBJECTS_PER_PAGE, type MigrationDocument, type MigrationObject } from '@/lib/migration/format';
import { serializeMemory } from '@/lib/markdown/frontmatter';
import { MemorySchema } from '@/lib/memory/types';
import { SHARED_PROJECT_ID } from '@/lib/slug';

import type { Env } from '../src/env';
import { createApp } from '../src/index';
import { DoMemoryRouter } from '../src/memory/router';
import { D1AuthStore } from '../src/storage/d1-auth-store';
import { freshD1 } from './d1-helpers';

const ORIGIN = 'https://example.com';
const TOKEN = 'migration-token-for-tests-0123456789';
const AT = '2026-12-01T00:00:00.000Z';
const app = createApp();

let counter = 0;
const unique = (base: string) => `mig-${base}-${counter++}`;
let authStore: D1AuthStore;
beforeEach(async () => { authStore = new D1AuthStore(await freshD1()); });

async function call(method: 'GET' | 'POST', path: string, options: { body?: unknown; token?: string | null; bindings?: Partial<Env> } = {}) {
  const { body, token = TOKEN, bindings = {} } = options;
  const headers = new Headers({ host: 'example.com', origin: ORIGIN, 'content-type': 'application/json' });
  if (token !== null) headers.set('authorization', `Bearer ${token}`);
  const response = await app.request(`${ORIGIN}${path}`, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, { ...env, LTM_MIGRATION_TOKEN: TOKEN, ...bindings });
  return { status: response.status, json: await response.json() as Record<string, unknown> };
}

const object = (key: string, text: string): MigrationObject => ({ key, text, sha256: computeHash(text) });

/** 記憶1件の本文と、それを指すmemories・namesの文書。 */
function memory(project: string, name: string, body: string): { object: MigrationObject; documents: MigrationDocument[] } {
  const id = `01MA8JKJEWKRGW58B516A6${String(counter++).padStart(4, '0')}`;
  const value = MemorySchema.parse({
    id, name, description: `${name}の説明`, type: 'project', tags: ['移行'], links: [], entities: [], triples: [], supersedes: [],
    sources: [{ kind: 'conversation', captured_at: AT }], body, created_at: AT, updated_at: AT, status: 'active',
  });
  const text = serializeMemory(value);
  const hash = computeHash(text);
  const key = `${project}/memories/${name}/${hash}.md`;
  const root = project === SHARED_PROJECT_ID ? 'projects/_shared' : `projects/${project}`;
  return {
    object: { key, text, sha256: hash },
    documents: [
      { path: `${root}/memories/${id}`, data: {
        id, project_id: project, name, type: 'project', description: value.description, body_chars: body.length, content_key: key, content_hash: hash,
        tags: ['移行'], links: [], supersedes: [], entities: [], triples: [], status: 'active', created_at: AT, updated_at: AT,
      } },
      { path: `${root}/names/${name}`, data: { memory_id: id, name, content_key: key, content_hash: hash } },
    ],
  };
}

const routes = (project: string): Array<['GET' | 'POST', string, unknown?]> => [
  ['POST', '/api/migration/objects', { objects: [object(`${project}/memories/n/x.md`, '本文')] }],
  ['GET', '/api/migration/objects'],
  ['POST', `/api/migration/projects/${project}/documents`, { documents: [{ path: `projects/${project}/names/n`, data: {} }] }],
  ['GET', `/api/migration/projects/${project}/documents`],
  ['POST', `/api/migration/projects/${project}/reindex`],
  ['GET', `/api/migration/projects/${project}/index`],
];

it('LTM_MIGRATION_TOKENがない、又は32文字未満なら、全routeが未定義のAPIと同じ404になる', async () => {
  const undefinedApi = await call('GET', '/api/no-such-api');
  for (const [method, path, body] of routes(unique('off'))) {
    for (const secret of [undefined, '', 'short-token']) {
      expect(await call(method, path, { body, token: secret ?? TOKEN, bindings: { LTM_MIGRATION_TOKEN: secret } })).toEqual(undefinedApi);
    }
  }
  expect(undefinedApi).toEqual({ status: 404, json: { error: 'not_found' } });
});

it('tokenがない、違う、又は既存のmaintenance tokenなら401', async () => {
  for (const [method, path, body] of routes(unique('auth'))) {
    for (const token of [null, `${TOKEN}x`, TOKEN.replace('m', 'n'), 'test-maintenance-token', 'test-auto-maintenance-token']) {
      expect((await call(method, path, { body, token })).status, `${method} ${path}`).toBe(401);
    }
  }
});

it('D1にprojectが1件でもあれば書き込みは409で、R2とDOを変えない。読み取りはできる', async () => {
  const project = unique('closed');
  await authStore.createProject('any-project', 'u1');
  for (const [method, path, body] of routes(project)) {
    const response = await call(method, path, { body });
    if (method === 'POST') expect(response).toEqual({ status: 409, json: { error: 'migration_closed' } });
    else expect(response.status).toBe(200);
  }
  expect((await env.MARKDOWN.list({ prefix: `${project}/` })).objects).toEqual([]);
  expect((await call('GET', `/api/migration/projects/${project}/documents`)).json).toEqual({ documents: [], next: null });
});

it('本文をR2へ入れ、R2が保存したchecksumを一覧で返す', async () => {
  const project = unique('objects');
  const objects = [object(`${project}/memories/a/1.md`, '日本語の本文\n'), object(`${project}/memories/b/2.md`, 'b')];
  expect(await call('POST', '/api/migration/objects', { body: { objects } })).toEqual({ status: 200, json: { written: 2 } });
  const listed = new Map<string, { size: number; sha256: string }>();
  let cursor: string | null = null;
  do {
    const page = (await call('GET', `/api/migration/objects${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)).json as
      { objects: Array<{ key: string; size: number; sha256: string }>; cursor: string | null };
    for (const item of page.objects) listed.set(item.key, item);
    cursor = page.cursor;
  } while (cursor);
  for (const item of objects) {
    expect(listed.get(item.key)).toEqual({ key: item.key, size: new TextEncoder().encode(item.text).length, sha256: item.sha256 });
  }
});

it('hashが本文と違う、又はkeyが不正なら400で、同じpageの正しい本文も書かない', async () => {
  const project = unique('badhash');
  const good = object(`${project}/memories/a/1.md`, 'a');
  for (const bad of [{ ...object(`${project}/memories/b/2.md`, 'b'), sha256: 'c'.repeat(64) }, object(`${project}/other/2.md`, 'b'), object(`${project}/memories/../2.md`, 'b')]) {
    expect((await call('POST', '/api/migration/objects', { body: { objects: [good, bad] } })).status).toBe(400);
  }
  expect((await env.MARKDOWN.list({ prefix: `${project}/` })).objects).toEqual([]);
});

it('文書を取り込み、path順に全件を読み出せる。同じpageを送り直しても変わらない', async () => {
  const project = unique('docs');
  const documents = Array.from({ length: MAX_DOCUMENTS_PER_PAGE + 1 }, (_value, index) => (
    { path: `projects/${project}/maintenanceEvents/e${String(index).padStart(3, '0')}`, data: { index, label: '日本語"引用"\n', none: null, list: [1, { a: true }] } }));
  const url = `/api/migration/projects/${project}/documents`;
  for (const page of [documents.slice(0, MAX_DOCUMENTS_PER_PAGE), documents.slice(MAX_DOCUMENTS_PER_PAGE), documents.slice(0, 5)]) {
    expect(await call('POST', url, { body: { documents: page } })).toEqual({ status: 200, json: { written: page.length } });
  }
  const first = (await call('GET', url)).json as { documents: MigrationDocument[]; next: string };
  expect(first.documents).toHaveLength(MAX_DOCUMENTS_PER_PAGE);
  const second = (await call('GET', `${url}?after=${encodeURIComponent(first.next)}`)).json as { documents: MigrationDocument[]; next: null };
  expect(second.next).toBeNull();
  expect([...first.documents, ...second.documents]).toEqual(documents);
});

it('別projectのpathや不正なpathを含むpageは400で、1件も書かない', async () => {
  const project = unique('foreign');
  const url = `/api/migration/projects/${project}/documents`;
  const good = { path: `projects/${project}/names/a`, data: {} };
  for (const path of ['projects/beta/names/a', `projects/${project}x/names/a`, `projects/${project}/names`, `projects/${project}/names/__x__`, 'mcpTokens/x']) {
    expect((await call('POST', url, { body: { documents: [good, { path, data: {} }] } })).status, path).toBe(400);
  }
  expect((await call('GET', url)).json).toEqual({ documents: [], next: null });
});

it('__shared__はprojects/_shared/…だけを受け付ける', async () => {
  const url = `/api/migration/projects/${SHARED_PROJECT_ID}/documents`;
  expect((await call('POST', url, { body: { documents: [{ path: 'projects/_shared/curationRuns/r1', data: {} }] } })).status).toBe(200);
  expect((await call('POST', url, { body: { documents: [{ path: 'projects/alpha/names/a', data: {} }] } })).status).toBe(400);
  expect((await call('POST', '/api/migration/projects/_shared/documents', { body: { documents: [] } })).status).toBe(400);
});

it('上限を超えるpageと、形の違うbodyは400', async () => {
  const project = unique('limits');
  const documents = Array.from({ length: MAX_DOCUMENTS_PER_PAGE + 1 }, (_value, index) => ({ path: `projects/${project}/names/n${index}`, data: {} }));
  const objects = Array.from({ length: MAX_OBJECTS_PER_PAGE + 1 }, (_value, index) => object(`${project}/memories/a/${index}.md`, 'a'));
  expect((await call('POST', `/api/migration/projects/${project}/documents`, { body: { documents } })).status).toBe(400);
  expect((await call('POST', '/api/migration/objects', { body: { objects } })).status).toBe(400);
  for (const body of [undefined, null, {}, { documents: 'x' }, { documents: [{ path: 1, data: {} }] }, { documents: [{ path: 'x', data: [] }] }]) {
    expect((await call('POST', `/api/migration/projects/${project}/documents`, { body })).status).toBe(400);
  }
});

it('reindexのあと、取得・検索・件数で読める。同じ内容を2回取り込んでも件数は変わらない', async () => {
  const project = unique('reindex');
  const memories = [memory(project, 'deploy-steps', '長期記憶サービスの本番デプロイ'), memory(project, 'other-note', '別の内容')];
  for (let round = 0; round < 2; round += 1) {
    await call('POST', '/api/migration/objects', { body: { objects: memories.map((item) => item.object) } });
    await call('POST', `/api/migration/projects/${project}/documents`, { body: { documents: memories.flatMap((item) => item.documents) } });
    expect(await call('POST', `/api/migration/projects/${project}/reindex`)).toEqual({ status: 200, json: { documents: 2, indexed: 2 } });
  }
  await authStore.createProject(project, 'u1');
  // 索引の作り直しはD1へ入れたあとは閉じるが、件数は確かめられる。
  expect((await call('POST', `/api/migration/projects/${project}/reindex`)).status).toBe(409);
  expect(await call('GET', `/api/migration/projects/${project}/index`)).toEqual({ status: 200, json: { documents: 2, indexed: 2 } });
  const router = new DoMemoryRouter(env, authStore, { grantsSharedWrite: false });
  expect((await router.get(project, 'deploy-steps')).body).toContain('本番デプロイ');
  expect((await router.searchAssociative(project, '長期記憶')).map((item) => item.name)).toEqual(['deploy-steps']);
  expect((await router.listProjects()).find((item) => item.id === project)?.count).toBe(2);
});

it('本文が欠けた記憶があると、indexedがdocumentsより小さくなる', async () => {
  const project = unique('partial');
  const memories = [memory(project, 'present', 'a'), memory(project, 'absent', 'b')];
  await call('POST', '/api/migration/objects', { body: { objects: [memories[0].object] } });
  await call('POST', `/api/migration/projects/${project}/documents`, { body: { documents: memories.flatMap((item) => item.documents) } });
  expect((await call('POST', `/api/migration/projects/${project}/reindex`)).json).toEqual({ documents: 2, indexed: 1 });
});
