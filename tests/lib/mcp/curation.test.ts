import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { handleMcpPost } from '@/lib/mcp/session-core';

import { callTool, createMcpTestDeps, mcpRequest, type McpTestDeps } from '../../support/mcp';

let env: McpTestDeps;

beforeEach(async () => {
  env = await createMcpTestDeps();
});

afterEach(() => {
  vi.unstubAllEnvs();
  env.close();
});

function listTools(mode?: string, maintenanceToken?: string) {
  return handleMcpPost(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, {
    ...(mode ? { 'x-ltm-operation-mode': mode } : {}),
    ...(maintenanceToken ? { 'x-ltm-maintenance-token': maintenanceToken } : {}),
  }), env.deps);
}

async function call(name: string, args: Record<string, unknown>) {
  const { body } = await callTool(env.deps, name, args, {
    'x-ltm-operation-mode': 'curation', 'x-ltm-maintenance-token': 'shared-maintenance-secret',
  });
  return body.result as { isError?: boolean };
}

test('curation mode requires shared maintenance gate and exposes only its dedicated tools', async () => {
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'shared-maintenance-secret');

  const denied = await listTools('curation');
  expect(denied.status).toBe(403);

  const normal = await listTools();
  expect((await normal.json()).result.tools).toHaveLength(17);

  const allowed = await listTools('curation', 'shared-maintenance-secret');
  expect(allowed.status).toBe(200);
  expect((await allowed.json()).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
    'list_projects', 'curation_snapshot', 'curation_apply', 'curation_checkpoint', 'report_run',
  ]);
});

test('automation token and operation-mode header cannot grant shared curation access', async () => {
  vi.stubEnv('AUTH_REQUIRED', '1');
  vi.stubEnv('LTM_AUTO_MAINTENANCE_TOKEN', 'ltm_auto_secret');
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'shared-maintenance-secret');
  const response = await handleMcpPost(mcpRequest({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }, {
    authorization: 'Bearer ltm_auto_secret',
    'x-ltm-operation-mode': 'curation',
    'x-ltm-maintenance-token': 'shared-maintenance-secret',
  }), env.deps);
  expect(response.status).toBe(401);
});

test('restore result checkpoint cannot mark a pending request complete', async () => {
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'shared-maintenance-secret');
  const store = env.service.curationStore;
  const request = await store.createRestoreRequest({
    memory_id: 'memory-1', revision_id: 'revision-1', expected_hash: 'a'.repeat(64),
    requested_by: 'local-user', requested_at: '2026-10-12T00:00:00.000Z',
  });
  const checkpoint = {
    project_id: '__shared__', action: 'restore_result', request_id: request.id, state: 'succeeded',
  };
  expect((await call('curation_checkpoint', checkpoint)).isError).toBe(true);
  await expect(store.getRestoreRequest(request.id)).resolves.toMatchObject({ state: 'pending' });

  await store.completeRestoreRequest(request.id, { state: 'succeeded', completed_at: '2026-10-12T01:00:00.000Z' });
  expect((await call('curation_checkpoint', checkpoint)).isError).not.toBe(true);
});

test('report_run records a dry run under the curation job', async () => {
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'shared-maintenance-secret');
  expect((await call('report_run', { dry_run: true, ok: true, changes: 0 })).isError).not.toBe(true);
  expect(env.telemetry.rows()).toContainEqual(expect.objectContaining({ project_id: '__shared__', tool: 'curation_dry_run', ok: 1 }));
});

test('report_run records whether the local copy is current only when it is known', async () => {
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'shared-maintenance-secret');
  const copies = () => env.telemetry.rows().filter((row) => row.tool === 'curator_copy').map((row) => row.ok);
  await call('report_run', { dry_run: true, ok: true, changes: 0 });
  expect(copies()).toEqual([]);
  await call('report_run', { dry_run: true, ok: true, changes: 0, up_to_date: false });
  expect(copies()).toEqual([0]);
});
