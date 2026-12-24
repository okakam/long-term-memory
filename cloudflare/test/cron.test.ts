import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { computeHash } from '@/lib/markdown/hash';

import {
  cleanupExpiredRows,
  EXPIRING_TABLES,
  MAX_ORPHAN_DELETES_PER_RUN,
  ORPHAN_GRACE_MS,
  runScheduled,
} from '../src/cron';
import type { Env } from '../src/env';
import worker from '../src/index';
import { freshD1 } from './d1-helpers';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-20T03:17:00.000Z');
const PAST = '2026-12-20T03:16:59.999Z';
const FUTURE = '2026-12-20T03:17:00.001Z';

let counter = 0;
const unique = (label: string) => `cron-${label}-${counter++}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 期限切れ(PAST)と期限内(FUTURE)の行を、Cronが掃除する全表へ1行ずつ入れる。 */
async function seedExpiringRows(): Promise<void> {
  const statements: Array<[string, unknown[]]> = [
    ['INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['client-1', 'Test client', '[]', '[]', '[]', 'none', PAST]],
    ['INSERT INTO oauth_grants (id, user_id, client_id, client_name, scope, resource, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['grant-1', 'user-1', 'client-1', 'Test client', 'mcp:access', 'https://ltm.example.test/api/mcp', PAST]],
  ];
  for (const [label, expiresAt] of [['expired', PAST], ['live', FUTURE]] as const) {
    statements.push(
      ['INSERT INTO telemetry_events (ts, event, project_id, ok, duration_ms, maintenance, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [PAST, 'tool_call', `telemetry-${label}`, 1, 1, 0, expiresAt]],
      ['INSERT INTO oauth_authorization_transactions (id, transaction_hash, transaction_prefix, client_id, redirect_uri, response_type, scope, resource, code_challenge, code_challenge_method, csrf_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [`transaction-${label}`, `transaction-hash-${label}`, 'p', 'client-1', 'http://127.0.0.1/cb', 'code', 'mcp:access', 'r', 'c', 'S256', `csrf-${label}`, PAST, expiresAt]],
      ['INSERT INTO oauth_authorization_codes (id, code_hash, code_prefix, user_id, client_id, grant_id, redirect_uri, code_challenge, code_challenge_method, scope, resource, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [`code-${label}`, `code-hash-${label}`, 'p', 'user-1', 'client-1', 'grant-1', 'http://127.0.0.1/cb', 'c', 'S256', 'mcp:access', 'r', PAST, expiresAt]],
      ['INSERT INTO oauth_access_tokens (id, token_hash, token_prefix, user_id, client_id, grant_id, scope, resource, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [`access-${label}`, `access-hash-${label}`, 'p', 'user-1', 'client-1', 'grant-1', 'mcp:access', 'r', PAST, expiresAt]],
      ['INSERT INTO oauth_refresh_tokens (id, token_hash, token_prefix, family_id, user_id, client_id, grant_id, scope, resource, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [`refresh-${label}`, `refresh-hash-${label}`, 'p', `family-${label}`, 'user-1', 'client-1', 'grant-1', 'mcp:access', 'r', PAST, expiresAt]],
      ['INSERT INTO oauth_rate_limits (bucket, key_hash, window_start, count, expires_at) VALUES (?, ?, ?, ?, ?)',
        ['token', `key-${label}`, 0, 1, expiresAt]],
      ['INSERT INTO web_sessions (id_hash, uid, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
        [`session-${label}`, 'user-1', PAST, expiresAt]],
    );
  }
  await env.DB.batch(statements.map(([sql, args]) => env.DB.prepare(sql).bind(...args)));
}

/** 表ごとに残った行の識別値。期限内の行だけが残っていればよい。 */
async function remainingRows(): Promise<Record<string, string[]>> {
  const columns: Record<string, string> = {
    telemetry_events: 'project_id',
    oauth_authorization_transactions: 'id',
    oauth_authorization_codes: 'id',
    oauth_access_tokens: 'id',
    oauth_refresh_tokens: 'id',
    oauth_rate_limits: 'key_hash',
    web_sessions: 'id_hash',
  };
  const result: Record<string, string[]> = {};
  for (const [table, column] of Object.entries(columns)) {
    const rows = await env.DB.prepare(`SELECT ${column} AS value FROM ${table} ORDER BY value`).all<{ value: string }>();
    result[table] = rows.results.map((row) => row.value);
  }
  return result;
}

const ONLY_LIVE_ROWS = {
  telemetry_events: ['telemetry-live'],
  oauth_authorization_transactions: ['transaction-live'],
  oauth_authorization_codes: ['code-live'],
  oauth_access_tokens: ['access-live'],
  oauth_refresh_tokens: ['refresh-live'],
  oauth_rate_limits: ['key-live'],
  web_sessions: ['session-live'],
};

describe('cleanupExpiredRows', () => {
  beforeEach(async () => {
    await freshD1();
    await seedExpiringRows();
  });

  test('期限切れの行だけを表ごとに削除し、件数を返す', async () => {
    expect([...EXPIRING_TABLES].sort()).toEqual(Object.keys(ONLY_LIVE_ROWS).sort());

    const deleted = await cleanupExpiredRows(env.DB, NOW);

    expect(deleted).toEqual(Object.fromEntries(EXPIRING_TABLES.map((table) => [table, 1])));
    expect(await remainingRows()).toEqual(ONLY_LIVE_ROWS);
  });

  test('期限ちょうど(expires_at == now)の行は残す', async () => {
    await env.DB.prepare('UPDATE web_sessions SET expires_at = ? WHERE id_hash = ?').bind(NOW.toISOString(), 'session-expired').run();
    await cleanupExpiredRows(env.DB, NOW);
    expect((await remainingRows()).web_sessions).toEqual(['session-expired', 'session-live']);
  });

  test('1つの表で失敗しても他の表は削除し、失敗した表はnullにする', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing = {
      prepare(sql: string) {
        if (sql.includes('oauth_access_tokens')) {
          return { bind: () => ({ run: () => Promise.reject(new Error('D1_ERROR: database is locked')) }) };
        }
        return env.DB.prepare(sql);
      },
    } as unknown as D1Database;

    const deleted = await cleanupExpiredRows(failing, NOW);

    expect(deleted.oauth_access_tokens).toBeNull();
    for (const table of EXPIRING_TABLES.filter((name) => name !== 'oauth_access_tokens')) expect(deleted[table], table).toBe(1);
    expect(await remainingRows()).toEqual({ ...ONLY_LIVE_ROWS, oauth_access_tokens: ['access-expired', 'access-live'] });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errors.mock.calls)).not.toContain('database is locked');
    errors.mockRestore();
  });
});

type Namespace = Env['PROJECT_STORE'];

/** `referencedContentKeys`だけを、指定したprojectで失敗させるDO namespace。 */
function envWithFailingReferences(failingProjectId: string): Env {
  const namespace = {
    idFromName: (name: string) => env.PROJECT_STORE.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = env.PROJECT_STORE.get(id);
      return {
        referencedContentKeys: async (projectId: string) => {
          if (projectId === failingProjectId) throw new Error('durable object reset');
          return stub.referencedContentKeys(projectId);
        },
      };
    },
  } as unknown as Namespace;
  return { ...env, PROJECT_STORE: namespace };
}

const stubFor = (projectId: string) => env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId));

/** D1とDOの両方にprojectを作り、記憶を1件保存する(参照中のobjectが1つできる)。 */
async function projectWithMemory(label: string): Promise<{ projectId: string; referencedKey: string }> {
  const projectId = unique(label);
  await env.DB.prepare('INSERT INTO projects (project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .bind(projectId, 'owner-1', PAST, PAST).run();
  const stub = stubFor(projectId);
  await stub.ensureProject(projectId, 'owner-1');
  await stub.invoke(projectId, 'saveAsync', [projectId, { name: 'kept', description: '参照中', type: 'project', body: '参照中の本文' }], { grantsSharedWrite: false });
  const listed = await env.MARKDOWN.list({ prefix: `${projectId}/memories/kept/` });
  expect(listed.objects).toHaveLength(1);
  return { projectId, referencedKey: listed.objects[0]!.key };
}

/** R2へ直接置いた孤立object(どのmetadataからも参照されない)。keyとupload時刻を返す。 */
async function orphan(key: string): Promise<{ key: string; uploaded: number }> {
  const object = await env.MARKDOWN.put(key, `orphan ${key}`);
  return { key, uploaded: object!.uploaded.getTime() };
}

const orphanKey = (projectId: string, name: string) => `${projectId}/memories/${name}/${computeHash(name)}.md`;

async function exists(key: string): Promise<boolean> {
  return (await env.MARKDOWN.head(key)) !== null;
}

describe('runScheduled: R2の孤立object', () => {
  beforeEach(async () => {
    await freshD1();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('作成から24時間以上経った参照されないobjectだけを削除し、参照中と24時間以内のobjectを残す', async () => {
    const { projectId, referencedKey } = await projectWithMemory('main');
    const notMarkdown = await orphan(`${projectId}/memories/old-orphan/notes.txt`);
    const old = await orphan(orphanKey(projectId, 'old-orphan'));
    await sleep(20);
    const fresh = await orphan(orphanKey(projectId, 'fresh-orphan'));
    // 参照中のobjectとnotes.txtはoldより前に作ったので、oldと同じく24時間を超える。freshは24時間に満たない。
    const now = new Date(old.uploaded + ORPHAN_GRACE_MS + 5);
    expect(fresh.uploaded).toBeGreaterThan(now.getTime() - ORPHAN_GRACE_MS);

    const report = await runScheduled(env, now);

    expect(report.orphans).toEqual({ deleted: 1, skipped_projects: 0, failed: false });
    expect(await exists(old.key)).toBe(false);
    expect(await exists(referencedKey)).toBe(true);
    expect(await exists(fresh.key)).toBe(true);
    expect(await exists(notMarkdown.key)).toBe(true);
  });

  test('referencedContentKeysが失敗したprojectのobjectは1つも消さず、他のprojectは処理する', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = await projectWithMemory('broken');
    const healthy = await projectWithMemory('healthy');
    const brokenOrphan = await orphan(orphanKey(broken.projectId, 'orphan'));
    const healthyOrphan = await orphan(orphanKey(healthy.projectId, 'orphan'));
    const now = new Date(Math.max(brokenOrphan.uploaded, healthyOrphan.uploaded) + DAY_MS);

    const report = await runScheduled(envWithFailingReferences(broken.projectId), now);

    expect(report.orphans).toEqual({ deleted: 1, skipped_projects: 1, failed: false });
    expect(await exists(brokenOrphan.key)).toBe(true);
    expect(await exists(broken.referencedKey)).toBe(true);
    expect(await exists(healthyOrphan.key)).toBe(false);
    expect(await exists(healthy.referencedKey)).toBe(true);
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).not.toContain(broken.projectId);
    expect(logged).not.toContain('durable object reset');
  });

  test('D1にないprefixと、DOが未初期化のprojectのobjectは消さない', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stray = await orphan(orphanKey(unique('stray'), 'orphan'));
    const uninitialized = unique('uninitialized');
    await env.DB.prepare('INSERT INTO projects (project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .bind(uninitialized, 'owner-1', PAST, PAST).run();
    const imported = await orphan(orphanKey(uninitialized, 'imported'));
    const rootObject = await orphan('cron-root-object.md');
    const now = new Date(Math.max(stray.uploaded, imported.uploaded, rootObject.uploaded) + DAY_MS);

    const report = await runScheduled(env, now);

    expect(report.orphans).toEqual({ deleted: 0, skipped_projects: 1, failed: false });
    expect(await exists(stray.key)).toBe(true);
    expect(await exists(imported.key)).toBe(true);
    expect(await exists(rootObject.key)).toBe(true);
  });

  test('1回の実行で消すobject数は上限(既定1,000)までにする', async () => {
    expect(MAX_ORPHAN_DELETES_PER_RUN).toBe(1000);
    const first = await projectWithMemory('cap-a');
    const second = await projectWithMemory('cap-b');
    const orphans = [
      await orphan(orphanKey(first.projectId, 'one')),
      await orphan(orphanKey(first.projectId, 'two')),
      await orphan(orphanKey(second.projectId, 'one')),
      await orphan(orphanKey(second.projectId, 'two')),
    ];
    const now = new Date(Math.max(...orphans.map((item) => item.uploaded)) + DAY_MS);

    const report = await runScheduled(env, now, { maxDeletes: 3 });

    expect(report.orphans.deleted).toBe(3);
    const remaining = (await Promise.all(orphans.map((item) => exists(item.key)))).filter(Boolean);
    expect(remaining).toHaveLength(1);
    expect(await exists(first.referencedKey)).toBe(true);
    expect(await exists(second.referencedKey)).toBe(true);
  });
});

describe('scheduled handler', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('cron triggerから期限切れの行を削除する', async () => {
    await freshD1();
    await seedExpiringRows();
    const controller = createScheduledController({ scheduledTime: NOW, cron: '17 3 * * *' });

    await worker.scheduled!(controller, env);

    expect(await remainingRows()).toEqual(ONLY_LIVE_ROWS);
  });

  test('D1とR2が両方とも失敗しても例外を外へ出さず、error名だけをlogに出す', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const brokenEnv = {
      ...env,
      DB: { prepare: () => { throw new Error('d1 credential=secret-value'); } },
      MARKDOWN: { list: () => Promise.reject(new Error('r2 credential=secret-value')) },
    } as unknown as Env;
    const controller = createScheduledController({ scheduledTime: NOW, cron: '17 3 * * *' });

    await expect(worker.scheduled!(controller, brokenEnv)).resolves.toBeUndefined();

    expect(errors).toHaveBeenCalled();
    expect(JSON.stringify(errors.mock.calls)).not.toContain('secret-value');
    expect(JSON.stringify(errors.mock.calls)).toContain('Error');
  });

  test('runScheduledは全段の失敗を報告に残す', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const brokenEnv = {
      ...env,
      DB: { prepare: () => { throw new Error('d1 down'); } },
      MARKDOWN: { list: () => Promise.reject(new Error('r2 down')) },
    } as unknown as Env;

    const report = await runScheduled(brokenEnv, NOW);

    expect(report.expired_rows).toEqual(Object.fromEntries(EXPIRING_TABLES.map((table) => [table, null])));
    expect(report.orphans).toEqual({ deleted: 0, skipped_projects: 0, failed: true });
  });
});
