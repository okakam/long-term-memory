import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { createPat } from '@/lib/auth/pat-core';
import { handleMcpPost } from '@/lib/mcp/session-core';

import { callTool, createMcpTestDeps, mcpRequest, type McpTestDeps } from '../../support/mcp';

let env: McpTestDeps;

async function patFor(userId: string): Promise<string> {
  return (await createPat(userId, userId, undefined, env.authStore)).token;
}

/** `token`がなければ、Authorization headerを付けない。 */
function listTools(token?: string, headers: Record<string, string> = {}) {
  return handleMcpPost(mcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  ), env.deps);
}

async function listProjects(userId: string) {
  const { status, body } = await callTool(env.deps, 'list_projects', {}, { authorization: `Bearer ${await patFor(userId)}` });
  expect(status).toBe(200);
  return JSON.parse(body.result.content[0].text) as Array<{ project_id: string }>;
}

beforeEach(async () => {
  vi.stubEnv('AUTH_REQUIRED', '1');
  env = await createMcpTestDeps();
  await env.authStore.createProject('secure-project', 'user-1');
  await env.authStore.addMember('secure-project', 'member-1', 'member');
});

afterEach(() => {
  vi.unstubAllEnvs();
  env.close();
});

test('AUTH_REQUIRED=1 の MCP は project なし tools/list に PAT を要求する', async () => {
  expect((await listTools()).status).toBe(401);
  expect((await listTools(await patFor('user-1'))).status).toBe(200);
});

test('maintenance header の有無は protocol request の先行認可に使わない', async () => {
  vi.stubEnv('LTM_CURATOR_USER_ID', 'curator');
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'maintenance');
  const pat = await patFor('curator');
  expect((await listTools(pat, { 'x-ltm-maintenance-token': 'wrong' })).status).toBe(200);
  expect((await listTools(pat, { 'x-ltm-maintenance-token': 'maintenance' })).status).toBe(200);
});

test('shared curation requires the curator PAT and maintenance token together', async () => {
  vi.stubEnv('LTM_CURATOR_USER_ID', 'curator');
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'shared-maintenance');
  const ordinary = await patFor('user-1');
  const curator = await patFor('curator');
  const invoke = (token?: string, maintenance = 'shared-maintenance') =>
    listTools(token, { 'x-ltm-operation-mode': 'curation', 'x-ltm-maintenance-token': maintenance });

  expect((await invoke()).status).toBe(401);
  expect((await invoke(ordinary)).status).toBe(403);
  expect((await invoke(curator, 'wrong-token')).status).toBe(403);
  const allowed = await invoke(curator);
  expect(allowed.status).toBe(200);
  expect((await allowed.json()).result.tools.map((tool: { name: string }) => tool.name)).toContain('curation_apply');
});

test('member PAT も project 指定なしで tools/list できる', async () => {
  expect((await listTools(await patFor('member-1'))).status).toBe(200);
});

test('membership のない利用者の read と write は tool error になり、記憶を返さず保存もしない', async () => {
  await env.metadata.createProject('secure-project', 'user-1');
  await env.service.saveAsync('secure-project', { name: 'existing-note', description: 'desc', type: 'project', body: 'private body' });
  const call = async (userId: string, name: string, args: object) => {
    const { status, body } = await callTool(env.deps, name, { project_id: 'secure-project', ...args }, { authorization: `Bearer ${await patFor(userId)}` });
    expect(status).toBe(200);
    return body.result as { isError?: boolean; content: Array<{ text: string }> };
  };
  const note = { name: 'new-note', description: 'desc', body: 'body' };

  const read = await call('outsider', 'get_memory', { id_or_name: 'existing-note' });
  expect(read.isError).toBe(true);
  expect(JSON.stringify(read)).not.toContain('private body');
  expect((await call('outsider', 'remember_session_summary', note)).isError).toBe(true);
  expect((await env.service.listSummaries('secure-project')).map((item) => item.name)).toEqual(['existing-note']);

  expect((await call('member-1', 'get_memory', { id_or_name: 'existing-note' })).isError).not.toBe(true);
  expect((await call('member-1', 'remember_session_summary', note)).isError).not.toBe(true);
});

test('list_projects は memory のない owner/member project だけを内部 UID なしで返す', async () => {
  await env.authStore.createProject('member-project', 'other-user', '2026-09-26T01:00:00.000Z');
  await env.authStore.addMember('member-project', 'user-1', 'member');
  await env.authStore.createProject('unrelated-project', 'other-user', '2026-09-26T02:00:00.000Z');

  expect(await listProjects('user-1')).toEqual([
    { project_id: 'secure-project', role: 'owner', created_at: expect.any(String), updated_at: expect.any(String) },
    { project_id: 'member-project', role: 'member', created_at: '2026-09-26T01:00:00.000Z', updated_at: '2026-09-26T01:00:00.000Z' },
  ]);
  expect(await listProjects('member-1')).toEqual([
    { project_id: 'secure-project', role: 'member', created_at: expect.any(String), updated_at: expect.any(String) },
  ]);
});

test('同じ依存を使う続けての呼び出しでも、ユーザー間で認証コンテキストを共有しない', async () => {
  for (const project of ['secure-project', 'owner-only-project']) await env.metadata.createProject(project, 'user-1');
  await env.authStore.createProject('owner-only-project', 'user-1');
  await env.authStore.addMember('secure-project', 'user-2', 'member');

  expect((await listProjects('user-1')).map((item) => item.project_id)).toContain('owner-only-project');
  expect((await listProjects('user-2')).map((item) => item.project_id)).toEqual(['secure-project']);
});
