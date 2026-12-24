import { afterEach, expect, test, vi } from 'vitest';

import {
  recordConnectTo,
  recordToolCallTo,
  resetRecorderState,
  TelemetryStore,
  type TelemetryStoreLike,
} from '@/lib/telemetry/store-core';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRecorderState();
});

test('in-memory storeは受け取ったprojectIdとuserIdをそのまま保存する', () => {
  const store = new TelemetryStore();
  store.recordToolCall({ projectId: 'alpha', userId: 'user-1', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 });
  store.recordToolCall({ projectId: '__global__', userId: null, tool: 'list_projects', kind: 'meta', ok: true, durationMs: 1 });
  store.recordConnect({ projectId: '__global__', sessionId: 'session-1', userId: 'user-2' });
  store.recordConnect({ projectId: 'beta', sessionId: 'session-2' });
  expect(store.rows().map((row) => [row.event, row.project_id, row.user_id])).toEqual([
    ['tool_call', 'alpha', 'user-1'],
    ['tool_call', '__global__', null],
    ['connect', '__global__', 'user-2'],
    ['connect', 'beta', null],
  ]);
});

test('記録関数は注入したstoreへ書き、errorはcodeだけにする', async () => {
  const store = new TelemetryStore();
  await recordToolCallTo(store, {
    projectId: 'alpha', userId: 'user-1', tool: 'get_memory', kind: 'read', ok: false, durationMs: 2,
    error: new Error('memory not found: secret-name'),
  });
  await recordConnectTo(store, { projectId: '__global__', sessionId: 'session-1', userId: 'user-1' });
  const rows = store.rows();
  expect(rows).toMatchObject([
    { event: 'tool_call', project_id: 'alpha', user_id: 'user-1', session_id: null, error_code: 'not_found' },
    { event: 'connect', project_id: '__global__', user_id: 'user-1', session_id: 'session-1' },
  ]);
  expect(JSON.stringify(rows)).not.toContain('secret-name');
});

test('opt-outではstoreを呼ばない', async () => {
  vi.stubEnv('LTM_TELEMETRY', '0');
  const store = { recordToolCall: vi.fn(), recordConnect: vi.fn() } as unknown as TelemetryStoreLike;
  await recordToolCallTo(store, { projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 });
  await recordConnectTo(store, { projectId: '__global__', sessionId: 'session-1' });
  expect(store.recordToolCall).not.toHaveBeenCalled();
  expect(store.recordConnect).not.toHaveBeenCalled();
});

test('storeの失敗は呼び出し側へ伝えず、以後の記録を止める', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const store = {
    recordToolCall: vi.fn(async () => { throw new Error('storage down'); }),
    recordConnect: vi.fn(),
  } as unknown as TelemetryStoreLike;
  await expect(recordToolCallTo(store, { projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 }))
    .resolves.toBeUndefined();
  await recordConnectTo(store, { projectId: '__global__', sessionId: 'session-1' });
  expect(store.recordConnect).not.toHaveBeenCalled();
});

test('記録の停止は失敗したstoreだけに効き、別のstoreへは記録を続ける', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const broken = {
    recordToolCall: vi.fn(async () => { throw new Error('storage down'); }),
    recordConnect: vi.fn(),
  } as unknown as TelemetryStoreLike;
  const healthy = new TelemetryStore();
  await recordToolCallTo(broken, { projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 });

  await recordToolCallTo(healthy, { projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 });
  await recordConnectTo(healthy, { projectId: '__global__', sessionId: 'session-1' });
  expect(healthy.rows().map((row) => row.event)).toEqual(['tool_call', 'connect']);

  await recordToolCallTo(broken, { projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 });
  await recordConnectTo(broken, { projectId: '__global__', sessionId: 'session-1' });
  expect(broken.recordToolCall).toHaveBeenCalledTimes(1);
  expect(broken.recordConnect).not.toHaveBeenCalled();
});

test('resetRecorderStateは停止したstoreを再び有効にする', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const store = {
    recordToolCall: vi.fn(async () => { throw new Error('storage down'); }),
    recordConnect: vi.fn(),
  } as unknown as TelemetryStoreLike;
  await recordToolCallTo(store, { projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 });
  resetRecorderState();
  await recordConnectTo(store, { projectId: '__global__', sessionId: 'session-1' });
  expect(store.recordConnect).toHaveBeenCalledTimes(1);
});
