import { afterEach, expect, test, vi } from 'vitest';

import { callTool, createMcpTestDeps, stubService } from '../../support/mcp';

async function call(service: Record<string, unknown>, token?: string) {
  const env = await createMcpTestDeps({ svc: stubService(service) });
  try {
    const { body } = await callTool(env.deps, 'remember_user_fact', {
      project_id: '__shared__', name: 'shared-fact', description: 'desc', body: 'body', entities: [{ name: 'Entity' }],
    }, token ? { 'x-ltm-maintenance-token': token } : {});
    return body as { result: { content: Array<{ text: string }>; isError?: boolean } };
  } finally {
    env.close();
  }
}

function service() {
  return {
    saveAsync: vi.fn(async () => ({
      id: 'memory-id',
      name: 'shared-fact',
      description: 'desc',
      type: 'user',
      tags: [],
      links: [],
      entities: [{ name: 'Entity', aliases: [] }],
      triples: [],
      supersedes: [],
      body: 'body',
      created_at: '2026-09-05T00:00:00.000Z',
      updated_at: '2026-09-05T00:00:00.000Z',
    })),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

test('shared write は無効 token を拒否し、token 値を MCP 応答へ出さない', async () => {
  vi.stubEnv('LTM_TELEMETRY', '0');
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'correct-token');
  const svc = service();
  const result = await call(svc, 'wrong-token');
  expect(result.result.isError).toBe(true);
  expect(result.result.content[0].text).toContain('shared scope is read-only');
  expect(result.result.content[0].text).not.toContain('wrong-token');
  expect(svc.saveAsync).not.toHaveBeenCalled();
});

test('shared write は timing-safe な完全一致 token のときだけ許可する', async () => {
  vi.stubEnv('LTM_TELEMETRY', 'correct-token');
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'correct-token');
  const svc = service();
  const result = await call(svc, 'correct-token');
  expect(result.result.isError).not.toBe(true);
  expect(result.result.content[0].text).toContain('saved user memory shared-fact');
  expect(svc.saveAsync).toHaveBeenCalledTimes(1);
});
