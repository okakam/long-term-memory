import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { AuthStoreLike } from '@/lib/auth/sql-store';
import type { MemoryServicePort } from '@/lib/memory/port';
import { handleMcpPost, type McpDeps } from '@/lib/mcp/session-core';
import { resetRecorderState, TelemetryStore, type TelemetryStoreLike } from '@/lib/telemetry/store-core';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const initialize = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'client', version: '1' } },
};
const listProjects = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } };

// workerdでは`cloudflare/wrangler.jsonc`のvars(`AUTH_REQUIRED=1`)がprocess.envに入るので、既定を認証なしにそろえる。
beforeEach(() => {
  vi.stubEnv('AUTH_REQUIRED', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRecorderState();
});

function deps(overrides: Partial<McpDeps> = {}) {
  const svc = { listProjects: vi.fn(async () => [{ id: 'alpha', count: 1, updated_at: null, shared: false }]) };
  const authStore = { findTokenByHash: vi.fn(async () => null), touchToken: vi.fn(), getMembership: vi.fn(async () => null) };
  const injected: McpDeps = {
    svc: svc as unknown as MemoryServicePort,
    authStore: authStore as unknown as AuthStoreLike,
    oauth: null,
    telemetry: new TelemetryStore(),
    fetchSource: async () => { throw new Error('fetchSource must not be called'); },
    ...overrides,
  };
  return { svc, authStore, deps: injected };
}

function post(message: object, url = 'https://example.test/api/mcp', headers: Record<string, string> = {}): Request {
  return new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(message) });
}

async function body(response: Response): Promise<unknown> {
  return JSON.parse(await response.text());
}

test('project_id queryは400で拒否し、serviceへ到達しない', async () => {
  const { svc, deps: injected } = deps();
  const response = await handleMcpPost(post(listProjects, 'https://example.test/api/mcp?project_id=alpha'), injected);
  expect(response.status).toBe(400);
  expect(svc.listProjects).not.toHaveBeenCalled();
});

test('認証必須でcredentialがなければ401で、serviceへ到達しない', async () => {
  vi.stubEnv('AUTH_REQUIRED', '1');
  const { svc, authStore, deps: injected } = deps();
  const response = await handleMcpPost(post(listProjects), injected);
  expect(response.status).toBe(401);
  expect(authStore.findTokenByHash).not.toHaveBeenCalled();
  expect(svc.listProjects).not.toHaveBeenCalled();
});

test('initializeはUUIDのMcp-Session-Idを返し、注入したtelemetryへconnectを記録する', async () => {
  const telemetry = new TelemetryStore();
  const response = await handleMcpPost(post(initialize), deps({ telemetry }).deps);
  expect(response.status).toBe(200);
  const sessionId = response.headers.get('mcp-session-id');
  expect(sessionId).toMatch(UUID);
  expect(telemetry.rows()).toMatchObject([{ event: 'connect', project_id: '__global__', session_id: sessionId }]);
});

test('tool callは注入したserviceで処理し、注入したtelemetryへ記録する', async () => {
  const telemetry = new TelemetryStore();
  const { svc, deps: injected } = deps({ telemetry });
  const response = await handleMcpPost(post(listProjects), injected);
  expect(await body(response)).toMatchObject({ id: 2, result: { content: [{ type: 'text' }] } });
  expect(svc.listProjects).toHaveBeenCalledTimes(1);
  expect(telemetry.rows()).toMatchObject([{ event: 'tool_call', tool: 'list_projects', ok: 1 }]);
});

test('telemetry storeが例外を投げても応答は変わらない', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const broken: TelemetryStoreLike = {
    recordToolCall: () => { throw new Error('telemetry down'); },
    recordConnect: () => { throw new Error('telemetry down'); },
    rows: () => [],
    close: () => undefined,
  };
  const expected = await handleMcpPost(post(listProjects), deps().deps);
  const actual = await handleMcpPost(post(listProjects), deps({ telemetry: broken }).deps);
  expect(actual.status).toBe(expected.status);
  expect(await body(actual)).toEqual(await body(expected));

  resetRecorderState();
  const initialized = await handleMcpPost(post(initialize), deps({ telemetry: broken }).deps);
  expect(initialized.status).toBe(200);
  expect(initialized.headers.get('mcp-session-id')).toMatch(UUID);
  expect(await body(initialized)).toMatchObject({ id: 1, result: { serverInfo: { name: 'long-term-memory' } } });
});

test('waitUntilを渡すと、終わらないtelemetry書き込みを待たずに同じ応答を返す', async () => {
  const never = new Promise<void>(() => undefined);
  const slow: TelemetryStoreLike = {
    recordToolCall: () => never,
    recordConnect: () => never,
    rows: () => [],
    close: () => undefined,
  };
  const waitUntil = vi.fn();
  const expected = await handleMcpPost(post(listProjects), deps().deps);
  const actual = await handleMcpPost(post(listProjects), deps({ telemetry: slow, waitUntil }).deps);
  expect(await body(actual)).toEqual(await body(expected));
  const initialized = await handleMcpPost(post(initialize), deps({ telemetry: slow, waitUntil }).deps);
  expect(initialized.headers.get('mcp-session-id')).toMatch(UUID);
  expect(waitUntil).toHaveBeenCalledTimes(2);
  expect(waitUntil.mock.calls.every(([promise]) => promise instanceof Promise)).toBe(true);
});

test('svcが関数なら、認証とcanWriteSharedの判定の後に1回だけ呼ぶ', async () => {
  vi.stubEnv('AUTH_REQUIRED', '');
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'shared-secret');
  const { svc } = deps();
  const factory = vi.fn(() => svc as unknown as MemoryServicePort);

  await handleMcpPost(post(listProjects), deps({ svc: factory }).deps);
  await handleMcpPost(post(listProjects, undefined, { 'x-ltm-maintenance-token': 'shared-secret' }), deps({ svc: factory }).deps);
  expect(factory.mock.calls).toEqual([[{ canWriteShared: false }], [{ canWriteShared: true }]]);
  expect(svc.listProjects).toHaveBeenCalledTimes(2);

  vi.stubEnv('AUTH_REQUIRED', '1');
  factory.mockClear();
  expect((await handleMcpPost(post(listProjects), deps({ svc: factory }).deps)).status).toBe(401);
  expect(factory).not.toHaveBeenCalled();
});
