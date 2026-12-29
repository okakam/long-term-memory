import { env } from 'cloudflare:workers';
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createPat } from '@/lib/auth/pat-core';
import type { DashboardDeps } from '@/lib/http/view-handlers';
import type { DashboardViewResponse } from '@/lib/http/view-types';
import { SHARED_PROJECT_ID } from '@/lib/slug';
import type { AuthorizedDashboardScope } from '@/lib/telemetry/dashboard';
import type { ToolCallEvent } from '@/lib/telemetry/store-core';

import type { DashboardAggregator } from '../src/dashboard-aggregator';
import type { Env } from '../src/env';
import { createApp } from '../src/index';
import { D1AuthStore } from '../src/storage/d1-auth-store';
import type { D1Sql } from '../src/storage/d1-sql';
import { D1TelemetryStore } from '../src/storage/d1-telemetry-store';
import { D1UserDirectory } from '../src/storage/d1-user-directory';
import { D1WebSessionStore } from '../src/storage/d1-web-session-store';
import { freshD1 } from './d1-helpers';

const ORIGIN = 'https://example.com';
const PATH = '/api/views/dashboard';
const DAY_MS = 86_400_000;

let sql: D1Sql;
let authStore: D1AuthStore;
let telemetry: D1TelemetryStore;
let app: ReturnType<typeof createApp>;
/** `user-1`(`mine`のowner、`team`のmember)のsession cookieの値とPAT。 */
let session: string;
let pat: string;

beforeEach(async () => {
  sql = await freshD1();
  authStore = new D1AuthStore(sql);
  telemetry = new D1TelemetryStore(sql);
  app = createApp();
  await new D1UserDirectory(sql).upsert({ uid: 'user-1', email: 'user-1@okakam.net' }, new Date().toISOString());
  session = (await new D1WebSessionStore(sql).create('user-1', new Date().toISOString())).id;
  pat = (await createPat('user-1', 'mcp', undefined, authStore)).token;
  await authStore.createProject('mine', 'user-1');
  await authStore.createProject('team', 'other-1');
  await authStore.addMember('team', 'user-1', 'member');
  await authStore.createProject('others', 'other-1');
});

afterEach(() => { vi.restoreAllMocks(); });

async function call(path: string, init: { session?: string; headers?: Record<string, string>; env?: Env } = {}): Promise<Response> {
  const headers = new Headers({ host: 'example.com', ...init.headers });
  if (init.session) headers.set('cookie', `ltm_session=${init.session}`);
  const ctx = createExecutionContext();
  const response = await app.fetch(new Request(ORIGIN + path, { headers }), init.env ?? env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function dashboard(query: string, bindings?: Env): Promise<DashboardViewResponse> {
  const response = await call(PATH + query, { session, env: bindings });
  expect(response.status).toBe(200);
  return response.json<DashboardViewResponse>();
}

const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

/** 1日前(7日間の当期間)のtool callを1件記録する。 */
async function record(projectId: string, fields: Partial<ToolCallEvent> = {}): Promise<void> {
  await telemetry.recordToolCall({ projectId, tool: 'get_memory', kind: 'read', ok: true, durationMs: 1, ts: daysAgo(1), ...fields });
}

/** 集計DOへの呼び出しを`[DOの名前, scope]`、Workerが直接読むSQLを`statements`へ記録するenv。`fail`があればDOの代わりに投げる。 */
function recordingEnv(fail?: Error) {
  const loads: Array<[string | undefined, AuthorizedDashboardScope]> = [];
  const statements: string[] = [];
  const DASHBOARD = {
    idFromName: (name: string) => env.DASHBOARD.idFromName(name),
    get: (id: DurableObjectId) => ({
      load: async (scope: AuthorizedDashboardScope) => {
        loads.push([id.name, scope]);
        if (fail) throw fail;
        return env.DASHBOARD.get(id).load(scope);
      },
    }),
  } as unknown as Env['DASHBOARD'];
  const DB = {
    prepare: (statement: string) => { statements.push(statement); return env.DB.prepare(statement); },
  } as unknown as D1Database;
  return { bindings: { ...env, DASHBOARD, DB }, loads, statements };
}

/**
 * `pnpm --dir cloudflare typecheck`だけで検査し、実行しない。
 * `projectIds`のないscopeは全利用者のeventを集計するので、WorkerとDOの境界では省略を型で拒否する。
 */
export function scopeTypeChecks(deps: DashboardDeps, aggregator: DashboardAggregator): void {
  const complete = { days: 7, projectIds: ['mine'], userId: 'user-1' };
  void deps.dashboard('user-1', complete);
  void aggregator.load(complete);
  // @ts-expect-error projectIdsの省略
  void deps.dashboard('user-1', { days: 7, userId: 'user-1' });
  // @ts-expect-error userIdの省略
  void deps.dashboard('user-1', { days: 7, projectIds: ['mine'] });
  // @ts-expect-error projectIdsの省略
  void aggregator.load({ days: 7, userId: 'user-1' });
  // @ts-expect-error userIdの省略
  void aggregator.load({ days: 7, projectIds: ['mine'] });
  // @ts-expect-error undefinedの明示も省略と同じ
  void aggregator.load({ days: 7, projectIds: undefined, userId: 'user-1' });
}

describe('認証と認可', () => {
  test('cookieなし・Bearerだけなら401で、集計を呼ばない', async () => {
    const { bindings, loads, statements } = recordingEnv();
    for (const query of ['', '?project=mine']) {
      const anonymous = await call(PATH + query, { env: bindings });
      expect([anonymous.status, await anonymous.text()], query).toEqual([401, 'authentication required']);
      const bearer = await call(PATH + query, { headers: { authorization: `Bearer ${pat}` }, env: bindings });
      expect([bearer.status, await bearer.text()], query).toEqual([401, 'authentication required']);
      expect(bearer.headers.get('cache-control'), query).toBe('no-store');
    }
    expect(loads).toEqual([]);
    expect(statements.filter((statement) => statement.includes('telemetry_events'))).toEqual([]);
  });

  test('memberでないprojectの指定は403で、集計を呼ばない', async () => {
    await record('others');
    const { bindings, loads, statements } = recordingEnv();
    const other = await call(`${PATH}?project=others`, { session, env: bindings });
    const missing = await call(`${PATH}?project=no-such-project`, { session, env: bindings });
    expect([other.status, await other.text()]).toEqual([403, 'project access denied']);
    expect([missing.status, await missing.text()]).toEqual([403, 'project access denied']);
    expect([...other.headers]).toEqual([...missing.headers]);
    expect(loads).toEqual([]);
    // membershipは同じ`DB`で読むので、SQLの記録は効いている。
    expect(statements.some((statement) => statement.includes('project_members'))).toBe(true);
    expect(statements.filter((statement) => statement.includes('telemetry_events'))).toEqual([]);
  });

  test('不正なslugは400で、集計を呼ばない', async () => {
    const { bindings, loads } = recordingEnv();
    const response = await call(`${PATH}?project=Bad_Slug`, { session, env: bindings });
    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/^invalid project_id: Bad_Slug /);
    expect(loads).toEqual([]);
  });
});

describe('集計', () => {
  test('自分のprojectの件数だけを返す', async () => {
    await record('mine');
    await record('mine', { ts: daysAgo(10) });
    await record('team', { tool: 'remember_project_fact', kind: 'write' });
    await record(SHARED_PROJECT_ID);
    await record('others', { ok: false, errorCode: 'internal' });
    await record('__global__', { userId: 'user-1', tool: 'list_projects', kind: 'meta' });
    await record('__global__', { userId: 'other-1', tool: 'list_projects', kind: 'meta' });

    const body = await dashboard('?days=7');

    expect(body.projects.map((item) => [item.project_id, item.calls]).sort())
      .toEqual([['__global__', 1], [SHARED_PROJECT_ID, 1], ['mine', 1], ['team', 1]]);
    expect(body.summary).toMatchObject({ calls: 4, reads: 2, writes: 1, meta: 1, errors: 0 });
    expect(body.previous).toMatchObject({ calls: 1, reads: 1 });
    expect(body).toMatchObject({ days: 7, telemetry_unavailable: false, project_facts: 1, session_summaries: 0, errors: [] });
    expect(body.series).toHaveLength(7);
    expect(JSON.stringify(body)).not.toContain('others');
  });

  test('project絞り込みでは、そのprojectと、それを呼んだ自分の接続だけを数える', async () => {
    await record('mine', { sessionId: 'session-1' });
    await record('mine', { sessionId: 'session-2' });
    await record('team', { sessionId: 'session-1' });
    await telemetry.recordConnect({ projectId: '__global__', userId: 'user-1', sessionId: 'session-1', ts: daysAgo(1) });
    // 他人が同じprojectを呼んだ接続と、他人のproject指定なしの呼び出し。
    await telemetry.recordConnect({ projectId: '__global__', userId: 'other-1', sessionId: 'session-2', ts: daysAgo(1) });
    await record('__global__', { userId: 'other-1', sessionId: 'session-2', tool: 'list_projects', kind: 'meta' });

    const body = await dashboard('?days=7&project=mine');

    expect(body.selected_project).toBe('mine');
    expect(body.summary).toMatchObject({ calls: 2, reads: 2, meta: 0, connects: 1 });
    expect(body.projects.map((item) => [item.project_id, item.calls, item.connects])).toEqual([['__global__', 0, 1], ['mine', 2, 0]]);
    expect(body.accessible_projects.map((item) => item.project_id).sort()).toEqual(['mine', 'team']);
  });

  test('project指定なしなら accessible_projects にroleを付けて返す', async () => {
    for (const query of ['', '?project=']) {
      const body = await dashboard(query);
      expect(body.selected_project, query).toBeNull();
      expect(body.days, query).toBe(30);
      expect(body.accessible_projects.sort((a, b) => a.project_id.localeCompare(b.project_id)), query)
        .toEqual([{ project_id: 'mine', role: 'owner' }, { project_id: 'team', role: 'member' }]);
    }
  });

  test('利用者ごとのDOへ認可済みの範囲を渡し、Worker自身はtelemetryを読まない', async () => {
    const { bindings, loads, statements } = recordingEnv();
    await dashboard('?days=999', bindings);
    await dashboard('?days=7&project=mine', bindings);
    const [all, selected] = loads;
    expect(loads).toHaveLength(2);
    expect(all![0]).toBe('user-1');
    expect({ ...all![1], projectIds: [...all![1].projectIds!].sort() })
      .toEqual({ days: 365, projectIds: [SHARED_PROJECT_ID, 'mine', 'team'], userId: 'user-1' });
    expect(selected).toEqual(['user-1', { days: 7, projectIds: ['mine'], userId: 'user-1', selectedProject: 'mine' }]);
    expect(statements.filter((statement) => statement.includes('telemetry_events'))).toEqual([]);
  });

  test('集計DOは何も保存しない', async () => {
    await record('mine');
    expect((await dashboard('?days=7')).summary.calls).toBe(1);
    await runInDurableObject(env.DASHBOARD.get(env.DASHBOARD.idFromName('user-1')), async (_instance, state) => {
      const tables = state.storage.sql.exec<{ name: string }>('SELECT name FROM sqlite_master').toArray().map((row) => row.name);
      expect(tables.filter((name) => !name.startsWith('_cf_'))).toEqual([]);
      expect([...(await state.storage.list()).keys()]).toEqual([]);
    });
  });

  test('応答はcacheさせない', async () => {
    const response = await call(PATH, { session });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
  });
});

describe('障害', () => {
  test('telemetry_eventsが読めなくても200で telemetry_unavailable: true', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await record('mine');
    const ddl = (await sql.query<{ sql: string }>("SELECT sql FROM sqlite_master WHERE tbl_name = 'telemetry_events' AND sql IS NOT NULL ORDER BY type DESC"))
      .map((row) => row.sql);
    await sql.exec('DROP TABLE telemetry_events');
    try {
      const body = await dashboard('?days=7');
      expect(body).toMatchObject({
        telemetry_unavailable: true, curator_runs: null, curator_copy_outdated: false,
        summary: { calls: 0 }, previous: { calls: 0 }, projects: [], selected_project: null,
      });
      expect(body.series).toHaveLength(7);
      expect(body.accessible_projects.map((item) => item.project_id).sort()).toEqual(['mine', 'team']);
      expect(log.mock.calls).toEqual([[expect.stringMatching(/^telemetry read failed: .*no such table: telemetry_events/)]]);
    } finally {
      // 以後のtestのために、表とindexを同じDDLで戻す。
      for (const statement of ddl) await sql.exec(statement);
    }
    await record('mine');
    expect((await dashboard('?days=7')).summary.calls).toBe(1);
  });

  test('集計DOを呼べなければ500とし、logにはerrorの名前だけを出す', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { bindings } = recordingEnv(new TypeError('secret detail about mine'));
    const response = await call(PATH, { session, env: bindings });
    expect([response.status, await response.text()]).toEqual([500, 'request failed']);
    expect(log.mock.calls).toEqual([['view request failed', 'TypeError']]);
  });
});
