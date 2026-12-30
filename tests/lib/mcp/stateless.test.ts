import { afterEach, beforeEach, expect, test } from 'vitest';

import { handleMcpPost } from '@/lib/mcp/session-core';

import { callTool, createMcpTestDeps, mcpRequest, stubService, type McpTestDeps } from '../../support/mcp';

let env: McpTestDeps;

function call(message: object) {
  return handleMcpPost(mcpRequest(message), env.deps);
}

beforeEach(async () => {
  env = await createMcpTestDeps();
});

afterEach(() => {
  env.close();
});

test('stateless invocation は initialize/list/call を別々に処理する', async () => {
  const initialized = await call({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.1.0' },
    },
  });
  expect(initialized.status).toBe(200);
  expect((await initialized.json()).result.serverInfo.name).toBe('long-term-memory');

  const listed = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  expect(listed.status).toBe(200);
  expect((await listed.json()).result.tools).toHaveLength(17);

  const called = await call({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'list_projects', arguments: {} },
  });
  expect(called.status).toBe(200);
  expect((await called.json()).result.content).toEqual([{ type: 'text', text: '[]' }]);
});

test('認証なしの list_projects は service の summary を維持する', async () => {
  const summary = { id: 'local-project', count: 2, updated_at: '2026-09-26T03:00:00.000Z', shared: false };
  const { status, body } = await callTool({ ...env.deps, svc: stubService({ listProjects: async () => [summary] }) }, 'list_projects', {});
  expect(status).toBe(200);
  expect(JSON.parse(body.result.content[0].text)).toEqual([summary]);
});

test('notification は 202 で本文を返さない', async () => {
  const response = await call({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  expect(response.status).toBe(202);
  expect(await response.text()).toBe('');
});

test('tool response timeout は HTTP 200 の JSON-RPC -32000 を返す', async () => {
  const hanging = stubService({ saveAsync: () => new Promise<never>(() => undefined) });
  const response = await handleMcpPost(mcpRequest({
    jsonrpc: '2.0', id: 99, method: 'tools/call',
    params: { name: 'remember_user_fact', arguments: {
      project_id: 'timeout', name: 'timeout-memory', description: 'desc', body: 'body', entities: [{ name: 'Entity' }],
    } },
  }), { ...env.deps, svc: hanging }, { timeoutMs: 10 });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: 99, error: { code: -32000, message: 'timeout waiting for MCP response' } });
});

test('method guard と legacy project_id query guard は HTTP error を返す', async () => {
  const get = await handleMcpPost(new Request('https://example.test/api/mcp'), env.deps);
  expect(get.status).toBe(405);
  const legacy = await handleMcpPost(new Request('https://example.test/api/mcp?project_id=legacy', {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/list', params: {} }),
  }), env.deps);
  expect(legacy.status).toBe(400);
  expect(await legacy.text()).toContain('project_id');
});
