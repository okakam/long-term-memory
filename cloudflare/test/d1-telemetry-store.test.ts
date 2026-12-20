import { afterEach, describe, expect, test, vi } from 'vitest';

import { recordConnectTo, recordToolCallTo, resetRecorderState } from '@/lib/telemetry/store-core';

import { defineTelemetryStoreContract } from '../../tests/contracts/telemetry-store.contract';
import type { D1Sql } from '../src/storage/d1-sql';
import { D1TelemetryStore } from '../src/storage/d1-telemetry-store';
import { freshD1 } from './d1-helpers';

defineTelemetryStoreContract('D1', async () => new D1TelemetryStore(await freshD1()));

const DAY_MS = 86_400_000;

afterEach(() => {
  vi.restoreAllMocks();
  resetRecorderState();
});

describe('D1TelemetryStore', () => {
  test('expires_atをtsの400日後として保存し、表には集計fieldとexpires_atだけを持つ', async () => {
    const sql = await freshD1();
    const store = new D1TelemetryStore(sql);
    await store.recordToolCall({ ts: '2026-12-20T00:00:00.000Z', projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 });
    await store.recordConnect({ ts: '2026-12-21T00:00:00.000Z', projectId: '__global__', sessionId: 'session-1' });

    const stored = await sql.query<Record<string, unknown>>('SELECT * FROM telemetry_events ORDER BY ts');
    expect(stored.map((row) => [row.ts, row.expires_at])).toEqual([
      ['2026-12-20T00:00:00.000Z', new Date(Date.parse('2026-12-20T00:00:00.000Z') + 400 * DAY_MS).toISOString()],
      ['2026-12-21T00:00:00.000Z', new Date(Date.parse('2026-12-21T00:00:00.000Z') + 400 * DAY_MS).toISOString()],
    ]);
    expect(Object.keys(stored[0]).sort()).toEqual([
      'duration_ms', 'error_code', 'event', 'expires_at', 'id', 'kind', 'maintenance', 'ok',
      'project_id', 'result_chars', 'result_count', 'session_id', 'tool', 'ts', 'user_id',
    ]);
    expect((await store.rows())[0]).not.toHaveProperty('expires_at');
  });

  test('recordToolCallとrecordConnectはそれぞれ1文のINSERTで書く', async () => {
    const sql = await freshD1();
    const exec = vi.spyOn(sql, 'exec');
    const query = vi.spyOn(sql, 'query');
    const batch = vi.spyOn(sql, 'batch');
    const store = new D1TelemetryStore(sql);
    await store.recordToolCall({ projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 });
    await store.recordConnect({ projectId: '__global__', sessionId: 'session-1' });

    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls.every(([statement]) => /^INSERT INTO telemetry_events\b/.test(statement))).toBe(true);
    expect(query).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  test('終わらない書き込みは打ち切って失敗にする', async () => {
    const hanging = { exec: () => new Promise<void>(() => undefined) } as unknown as D1Sql;
    const store = new D1TelemetryStore(hanging, { writeTimeoutMs: 10 });
    const outcome = await store.recordConnect({ projectId: '__global__', sessionId: 'session-1' }).then(() => null, (error: unknown) => error);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/timed out/);
  });

  test('D1の失敗は記録関数が吸収し、そのstoreだけを止める(別requestのstoreは記録を続ける)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sql = await freshD1();
    const failing = { exec: vi.fn(async () => { throw new Error('D1_ERROR: database unavailable'); }) } as unknown as D1Sql;
    const broken = new D1TelemetryStore(failing);
    await expect(recordToolCallTo(broken, { projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 }))
      .resolves.toBeUndefined();
    await recordConnectTo(broken, { projectId: '__global__', sessionId: 'session-1' });
    expect(failing.exec).toHaveBeenCalledTimes(1);

    const next = new D1TelemetryStore(sql);
    await recordConnectTo(next, { projectId: '__global__', sessionId: 'session-2' });
    expect((await next.rows()).map((row) => row.session_id)).toEqual(['session-2']);
  });
});
