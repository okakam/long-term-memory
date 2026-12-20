import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, test } from 'vitest';
import { z } from 'zod';

import type { ToolContext } from '@/lib/mcp/context';
import { createMcpServer } from '@/lib/mcp/server';
import { cacheToolList } from '@/lib/mcp/tool-list-cache';
import { registerCurationTools } from '@/lib/mcp/tools/curation';
import { registerMaintenanceTools } from '@/lib/mcp/tools/maintenance';
import { registerMetaTools } from '@/lib/mcp/tools/meta';
import { registerReadTools } from '@/lib/mcp/tools/read';
import { registerWriteTools } from '@/lib/mcp/tools/write';

type ListedTool = { name: string; inputSchema: Record<string, unknown> };

const base = {
  svc: {} as never, authStore: {} as never, fetchSource: {} as never, telemetry: {} as never,
  requireProjectAccess: async () => undefined,
} satisfies ToolContext;

const modes: Array<[string, ToolContext, (server: McpServer, ctx: ToolContext) => void]> = [
  ['ordinary', base, (server, ctx) => { registerWriteTools(server, ctx); registerReadTools(server, ctx); registerMetaTools(server, ctx); }],
  ['maintenance', { ...base, automationCredential: { kind: 'maintenance' } }, registerMaintenanceTools],
  ['curation', { ...base, operationMode: 'curation', canWriteShared: true }, registerCurationTools],
];

async function listTools(server: McpServer): Promise<ListedTool[]> {
  const handler = server.server['_requestHandlers'].get('tools/list');
  const result = await handler?.({ method: 'tools/list', params: {} }, {} as never) as { tools: ListedTool[] } | undefined;
  return result?.tools ?? [];
}

test.each(modes)('%s modeのtools/listはSDK既定のhandlerと同じ定義を返す', async (_mode, ctx, register) => {
  const uncached = new McpServer({ name: 'long-term-memory', version: '0.1.0' });
  register(uncached, ctx);

  const expected = await listTools(uncached);
  expect(expected.length).toBeGreaterThan(0);
  expect(await listTools(createMcpServer(ctx))).toEqual(expected);
});

test('JSON Schemaへの変換はinput schemaごとに1回で、requestごとのserverで同じ結果を使う', async () => {
  const first = await listTools(createMcpServer(base));
  const second = await listTools(createMcpServer(base));

  expect(second).toHaveLength(17);
  for (const [index, tool] of second.entries()) expect(tool.inputSchema).toBe(first[index]!.inputSchema);
});

test('raw shapeやschemaなしのtoolもSDKと同じ形で返す', async () => {
  const register = (server: McpServer) => {
    server.registerTool('shape', { description: 'raw shape', inputSchema: { value: z.string().describe('v') } }, async () => ({ content: [] }));
    server.registerTool('none', { title: 'No input', description: 'no schema', annotations: { readOnlyHint: true } }, async () => ({ content: [] }));
    server.registerTool('output', {
      description: 'with output',
      inputSchema: z.object({ id: z.number() }),
      outputSchema: z.object({ ok: z.boolean() }),
    }, async () => ({ content: [], structuredContent: { ok: true } }));
  };
  const uncached = new McpServer({ name: 'x', version: '0' });
  register(uncached);
  const cached = new McpServer({ name: 'x', version: '0' });
  cacheToolList(cached);
  register(cached);

  expect(await listTools(cached)).toEqual(await listTools(uncached));
});

test('無効にしたtoolは一覧から外す', async () => {
  const server = new McpServer({ name: 'x', version: '0' });
  cacheToolList(server);
  server.registerTool('kept', { description: 'kept' }, async () => ({ content: [] }));
  server.registerTool('hidden', { description: 'hidden' }, async () => ({ content: [] })).disable();

  expect((await listTools(server)).map((tool) => tool.name)).toEqual(['kept']);
});
