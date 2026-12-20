import { env, exports } from 'cloudflare:workers';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';

const post = (body: string, path = '/api/mcp') =>
  exports.default.fetch(new Request(`https://example.com${path}`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function rpc(message: object): Promise<any> {
  const res = await post(JSON.stringify(message));
  expect(res.status).toBe(200);
  return res.json();
}

describe('POST /api/mcp (PoC)', () => {
  it('initialize → tools/list で poc_search が返る', async () => {
    const init = await rpc({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 't', version: '0' } },
    });
    expect(init.result.serverInfo.name).toBe('long-term-memory');
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['poc_search']);
  });

  it('tools/call で DO の検索結果を返す', async () => {
    const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName('demo'));
    await stub.ensureProject('demo', 'owner-uid');
    await stub.invoke('demo', 'saveAsync', [
      'demo', { name: 'deploy', description: 'デプロイ手順', type: 'project', body: '長期記憶サービスの本番デプロイ' },
    ], { grantsSharedWrite: false });
    const res = await rpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'poc_search', arguments: { project_id: 'demo', query: '長期記憶' } },
    });
    expect(res.result.isError).toBeFalsy();
    expect(JSON.parse(res.result.content[0].text)).toEqual({ names: ['deploy'] });
  });

  it('project_id queryは400', async () => {
    expect((await post('{}', '/api/mcp?project_id=x')).status).toBe(400);
  });

  // 現行のsrc/lib/mcp/transport.tsと同じく、500ではなくHTTP 400で拒否する。
  it('壊れたJSONは400', async () => {
    const res = await post('{');
    expect(res.status).toBe(400);
  });

  it('jsonrpcのないmessageは400', async () => {
    const res = await post(JSON.stringify({ id: 1, method: 'tools/list' }));
    expect(res.status).toBe(400);
  });

  it('notificationには202で空の応答を返す', async () => {
    const res = await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(res.status).toBe(202);
  });
});
