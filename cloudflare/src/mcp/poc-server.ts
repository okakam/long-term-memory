// PoC: 現行のsrc/lib/mcp/session.tsと同じく、requestごとにMcpServerとInMemoryTransportを作るstateless方式。
// 認証、17 tools、telemetryはPhase 2で組み込む。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LATEST_PROTOCOL_VERSION, type JSONRPCMessage, type RequestId } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { Env } from '../env';

const TIMEOUT_MS = 25_000;

function createServer(env: Env): McpServer {
  const server = new McpServer({ name: 'long-term-memory', version: '0.1.0' });
  server.registerTool(
    'poc_search',
    {
      description: 'PoC: projectのDurable ObjectでFTS5 trigram検索を行う',
      inputSchema: { project_id: z.string().min(1), query: z.string().min(1) },
    },
    async ({ project_id: projectId, query }) => {
      // queryEntitiesのないsearchAssociativeは全文検索(searchFulltext)と同じ結果になる。
      const results = await env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId))
        .invoke(projectId, 'searchAssociative', [projectId, query], { grantsSharedWrite: false }) as Array<{ name: string }>;
      return { content: [{ type: 'text', text: JSON.stringify({ names: results.map((result) => result.name) }) }] };
    },
  );
  return server;
}

function isJsonRpcRequest(value: unknown): value is JSONRPCMessage & { method: string } {
  return typeof value === 'object' && value !== null
    && (value as { jsonrpc?: unknown }).jsonrpc === '2.0'
    && typeof (value as { method?: unknown }).method === 'string';
}

function requestId(message: JSONRPCMessage): RequestId | undefined {
  return 'id' in message && message.id !== null ? message.id : undefined;
}

async function exchange(env: Env, message: JSONRPCMessage): Promise<JSONRPCMessage | undefined> {
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const pending = new Map<string, (response: JSONRPCMessage) => void>();
  client.onmessage = (response) => {
    const id = requestId(response);
    if (id === undefined) return;
    pending.get(`${typeof id}:${String(id)}`)?.(response);
  };
  const server = createServer(env);
  await server.connect(serverSide);
  await client.start();
  const send = async (outgoing: JSONRPCMessage): Promise<JSONRPCMessage | undefined> => {
    const id = requestId(outgoing);
    if (id === undefined) {
      await client.send(outgoing);
      return undefined;
    }
    const response = new Promise<JSONRPCMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for MCP response')), TIMEOUT_MS);
      pending.set(`${typeof id}:${String(id)}`, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
    await client.send(outgoing);
    return response;
  };
  try {
    // statelessなので、initialize以外のrequestの前にserver側を初期化する。
    if ((message as { method: string }).method !== 'initialize') {
      await send({
        jsonrpc: '2.0',
        id: '__ltm_init__',
        method: 'initialize',
        params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'ltm-stateless', version: '0' } },
      });
      await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    }
    return await send(message);
  } finally {
    await server.close();
  }
}

export async function handleMcpRequest(request: Request, env: Env): Promise<Response> {
  if (new URL(request.url).searchParams.has('project_id')) {
    return new Response('project_id query is no longer supported; pass project_id in tool arguments', { status: 400 });
  }
  let message: unknown;
  try {
    message = await request.json();
  } catch {
    return new Response('invalid JSON body', { status: 400 });
  }
  if (!isJsonRpcRequest(message)) return new Response('invalid JSON body', { status: 400 });
  if (requestId(message) === undefined) {
    // notificationはstatelessでは処理する状態がないため受理だけする。
    return new Response(null, { status: 202 });
  }
  const response = await exchange(env, message);
  return Response.json(response);
}
