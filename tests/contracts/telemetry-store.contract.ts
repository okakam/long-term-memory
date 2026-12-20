import { describe, expect, test } from 'vitest';

import type { TelemetryRow, TelemetryStoreLike, ToolCallEvent } from '@/lib/telemetry/store-core';

/** telemetry storeの契約。ルート(in-memory)とworkerd(D1)で実行する。openは空のstoreを返す。 */
export type TelemetryStoreOpener = () => Promise<TelemetryStoreLike>;

/** `TelemetryRow`のkey。storeはこれ以外(本文・tool input・`expires_at`等)を行に含めない。 */
const ROW_KEYS: (keyof TelemetryRow)[] = [
  'id', 'ts', 'event', 'project_id', 'session_id', 'user_id', 'tool', 'kind',
  'ok', 'error_code', 'duration_ms', 'result_count', 'result_chars', 'maintenance',
];

function toolCall(overrides: Partial<ToolCallEvent> = {}): ToolCallEvent {
  return { ts: '2026-12-20T00:00:00.000Z', projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1, ...overrides };
}

function withoutId(row: TelemetryRow): Omit<TelemetryRow, 'id'> {
  const { id: _id, ...rest } = row;
  void _id;
  return rest;
}

export function defineTelemetryStoreContract(name: string, open: TelemetryStoreOpener): void {
  const run = async (fn: (store: TelemetryStoreLike) => Promise<void>): Promise<void> => {
    const store = await open();
    try {
      await fn(store);
    } finally {
      await store.close();
    }
  };

  describe(`TelemetryStore契約: ${name}`, () => {
    test('tool callとconnectを集計fieldの行として読み戻す', () => run(async (store) => {
      await store.recordToolCall(toolCall({
        projectId: 'alpha', sessionId: 'session-1', tool: 'search_memories', kind: 'read', ok: false,
        errorCode: 'validation', durationMs: 4.7, resultCount: 3, resultChars: 120, maintenance: true,
      }));
      await store.recordConnect({ ts: '2026-12-20T00:00:01.000Z', projectId: '__global__', sessionId: 'session-1' });
      const rows = await store.rows();
      expect(rows.map(withoutId)).toEqual([
        {
          ts: '2026-12-20T00:00:00.000Z', event: 'tool_call', project_id: 'alpha', session_id: 'session-1', user_id: null,
          tool: 'search_memories', kind: 'read', ok: 0, error_code: 'validation', duration_ms: 4,
          result_count: 3, result_chars: 120, maintenance: 1,
        },
        {
          ts: '2026-12-20T00:00:01.000Z', event: 'connect', project_id: '__global__', session_id: 'session-1', user_id: null,
          tool: null, kind: null, ok: 1, error_code: null, duration_ms: 0, result_count: null, result_chars: null, maintenance: 0,
        },
      ]);
      expect(rows.every((row) => Number.isInteger(row.id))).toBe(true);
      expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    }));

    test('省略したfieldは既定値で保存し、tsを省略すると現在時刻を入れる', () => run(async (store) => {
      const before = new Date().toISOString();
      await store.recordToolCall({ projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 0 });
      const [row] = await store.rows();
      expect(withoutId(row)).toEqual({
        ts: row.ts, event: 'tool_call', project_id: 'alpha', session_id: null, user_id: null, tool: 'get_memory', kind: 'read',
        ok: 1, error_code: null, duration_ms: 0, result_count: null, result_chars: null, maintenance: 0,
      });
      expect(row.ts >= before && row.ts <= new Date().toISOString()).toBe(true);
    }));

    test('期間(fromを含みtoを含まない)とprojectで絞って読める', () => run(async (store) => {
      await store.recordToolCall(toolCall({ ts: '2026-12-01T00:00:00.000Z', projectId: 'alpha', tool: 'old' }));
      await store.recordToolCall(toolCall({ ts: '2026-12-10T00:00:00.000Z', projectId: 'alpha', tool: 'from' }));
      await store.recordConnect({ ts: '2026-12-15T00:00:00.000Z', projectId: 'beta', sessionId: 'session-1' });
      await store.recordToolCall(toolCall({ ts: '2026-12-20T00:00:00.000Z', projectId: 'alpha', tool: 'to' }));

      const range = { from: new Date('2026-12-10T00:00:00.000Z'), to: new Date('2026-12-20T00:00:00.000Z') };
      expect((await store.rows(range)).map((row) => [row.event, row.tool])).toEqual([['tool_call', 'from'], ['connect', null]]);
      expect((await store.rows({ ...range, projectId: 'alpha' })).map((row) => row.tool)).toEqual(['from']);
      expect((await store.rows({ projectId: 'beta' })).map((row) => row.event)).toEqual(['connect']);
      expect((await store.rows({ from: new Date('2026-12-15T00:00:00.000Z') })).map((row) => row.ts))
        .toEqual(['2026-12-15T00:00:00.000Z', '2026-12-20T00:00:00.000Z']);
      expect(await store.rows({ projectId: 'missing' })).toEqual([]);
    }));

    test('受け取ったuserIdとprojectIdを変えずに保存する', () => run(async (store) => {
      await store.recordToolCall(toolCall({ projectId: 'alpha', userId: 'user-1' }));
      await store.recordToolCall(toolCall({ projectId: '__global__', userId: null, tool: 'list_projects', kind: 'meta' }));
      await store.recordConnect({ ts: '2026-12-20T00:00:00.000Z', projectId: '__global__', sessionId: 'session-1', userId: 'user-2' });
      await store.recordConnect({ ts: '2026-12-20T00:00:00.000Z', projectId: 'beta', sessionId: 'session-2' });
      expect((await store.rows()).map((row) => [row.event, row.project_id, row.user_id])).toEqual([
        ['tool_call', 'alpha', 'user-1'],
        ['tool_call', '__global__', null],
        ['connect', '__global__', 'user-2'],
        ['connect', 'beta', null],
      ]);
    }));

    test('行のkeyはTelemetryRowのkeyと一致し、eventに紛れた本文・inputを保存しない', () => run(async (store) => {
      const leaked = { body: 'SECRET BODY', input: { query: 'SECRET INPUT' }, content: 'SECRET CONTENT' };
      await store.recordToolCall({ ...toolCall(), ...leaked } as ToolCallEvent);
      await store.recordConnect({ ts: '2026-12-20T00:00:00.000Z', projectId: 'alpha', sessionId: 'session-1', ...leaked } as never);
      const rows = await store.rows();
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(Object.keys(row).sort()).toEqual([...ROW_KEYS].sort());
      expect(JSON.stringify(rows)).not.toContain('SECRET');
    }));
  });
}
