import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { instrumentRegistrar, measure } from '@/lib/telemetry/instrument';

import { callTool, createMcpTestDeps, stubService, type McpTestDeps } from '../../support/mcp';

let env: McpTestDeps;

beforeEach(async () => {
  env = await createMcpTestDeps();
});

afterEach(() => {
  vi.unstubAllEnvs();
  env.close();
});

test('measure は response text の code point 数と配列件数だけを返す', () => {
  expect(measure({ content: [{ type: 'text', text: JSON.stringify([{ name: '😀' }]) }] })).toEqual({
    resultCount: 1,
    resultChars: 14,
  });
});

test('MCP initialize と tools/call は aggregate telemetry を記録する', async () => {
  vi.stubEnv('LTM_TELEMETRY', '1');

  const memory = {
    id: 'memory-id',
    name: 'private-memory',
    description: 'private description',
    type: 'project' as const,
    tags: [],
    links: [],
    entities: [],
    triples: [],
    supersedes: [],
    body: 'PRIVATE BODY MUST NOT BE STORED',
    created_at: '2026-09-05T00:00:00.000Z',
    updated_at: '2026-09-05T00:00:00.000Z',
  };
  const service = stubService({
    get: vi.fn(async () => memory),
    supersededByMap: vi.fn(async () => new Map()),
  });

  const { status } = await callTool({ ...env.deps, svc: service }, 'get_memory', {
    project_id: 'project', id_or_name: 'private-memory', secret: 'TOKEN_VALUE',
  });
  expect(status).toBe(200);

  const rows = env.telemetry.rows();
  expect(rows.map((row) => row.event)).toEqual(['tool_call']);
  expect(rows[0]).toMatchObject({ project_id: 'project', tool: 'get_memory', kind: 'read', ok: 1 });
  expect(JSON.stringify(rows)).not.toContain('TOKEN_VALUE');
  expect(JSON.stringify(rows)).not.toContain('PRIVATE BODY');
});

test('失敗 tool と reindex は入力 project を、list_projects は global/meta を記録する', async () => {
  vi.stubEnv('LTM_TELEMETRY', '1');
  const service = stubService({
    get: vi.fn(async () => { throw new Error('memory not found'); }),
    listProjects: vi.fn(async () => []),
    reindex: vi.fn(async () => undefined),
  });
  const request = async (name: string, args: object) => {
    const { status, body } = await callTool({ ...env.deps, svc: service }, name, args);
    expect(status).toBe(200);
    return body as { result: { isError?: boolean } };
  };
  expect((await request('get_memory', { project_id: 'beta', id_or_name: 'missing', include_shared: false })).result.isError).toBe(true);
  expect((await request('reindex', { project_id: 'alpha' })).result.isError).not.toBe(true);
  expect((await request('list_projects', {})).result.isError).not.toBe(true);
  const calls = env.telemetry.rows().filter((row) => row.event === 'tool_call');
  expect(calls.map((row) => [row.tool, row.project_id, row.ok, row.kind])).toEqual([
    ['get_memory', 'beta', 0, 'read'],
    ['reindex', 'alpha', 1, 'meta'],
    ['list_projects', '__global__', 1, 'meta'],
  ]);
});

test('tool失敗は入力を含めずtool名とerror codeをログに出し、internalだけmessageを含める', async () => {
  const handlers = new Map<string, (input: unknown, extra: unknown) => Promise<unknown>>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: (input: unknown, extra: unknown) => Promise<unknown>) => {
      handlers.set(name, handler);
    },
  };
  const record = vi.fn(async () => undefined);
  instrumentRegistrar(server as never, 'write', record);
  server.registerTool('remember_reference', {}, async () => { throw new Error('index store unavailable'); });
  server.registerTool('get_memory', {}, async () => { throw new Error('memory not found: private-memory'); });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await expect(handlers.get('remember_reference')!({ body: 'private body' }, {})).rejects.toThrow();
    await expect(handlers.get('get_memory')!({ id_or_name: 'private-memory' }, {})).rejects.toThrow();
    expect(errors.mock.calls.map(([line]) => line)).toEqual([
      'mcp tool error remember_reference [internal] Error: index store unavailable',
      'mcp tool error get_memory [not_found] Error',
    ]);
  } finally {
    errors.mockRestore();
  }
});
