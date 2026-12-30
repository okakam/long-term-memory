import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { DEFAULT_MAINTENANCE_SETTINGS } from '@/lib/maintenance/policy';
import { handleMcpPost } from '@/lib/mcp/session-core';

import { hashOf } from '../../contracts/memory-fixture';
import { callTool, createMcpTestDeps, mcpRequest, type McpTestDeps } from '../../support/mcp';

let env: McpTestDeps;

beforeEach(async () => {
  vi.stubEnv('AUTH_REQUIRED', '1');
  vi.stubEnv('LTM_AUTO_MAINTENANCE_TOKEN', 'ltm_auto_test');
  env = await createMcpTestDeps();
});

afterEach(() => {
  vi.unstubAllEnvs();
  env.close();
});

function listTools(headers: Record<string, string>) {
  return handleMcpPost(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, headers), env.deps);
}

async function call(name: string, args: Record<string, unknown>) {
  return (await callTool(env.deps, name, args, {
    authorization: 'Bearer ltm_auto_test', 'x-ltm-operation-mode': 'maintenance',
  })).body;
}

test('automation bearer exposes only its dedicated maintenance tools', async () => {
  const response = await listTools({ authorization: 'Bearer ltm_auto_test', 'x-ltm-operation-mode': 'maintenance' });

  expect(response.status).toBe(200);
  const names = (await response.json()).result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toEqual(['maintenance_list_projects', 'maintenance_snapshot', 'maintenance_apply', 'report_run']);

  const forbidden = await call('remember_user_fact', {
    project_id: 'alpha', name: 'must-not-save', description: 'x', body: 'x', entities: [{ name: 'x' }],
  });
  expect(forbidden.error || forbidden.result?.isError).toBeTruthy();
  expect(await env.service.listProjects()).toEqual([]);
});

test('automation credentials require their own mode and exact token', async () => {
  await expect(listTools({ authorization: 'Bearer ltm_auto_test' })).resolves.toMatchObject({ status: 401 });
  await expect(listTools({ authorization: 'Bearer wrong', 'x-ltm-operation-mode': 'maintenance' })).resolves.toMatchObject({ status: 401 });
  await expect(listTools({ authorization: 'Bearer ltm_auto_test', 'x-ltm-operation-mode': 'maintenance' })).resolves.toMatchObject({ status: 200 });
});

test('maintenance_list_projects returns only enabled ordinary projects', async () => {
  const { service, metadata } = env;
  for (const project of ['alpha', 'beta', '__shared__']) {
    await metadata.createProject(project, 'owner');
    await service.saveAsync(project, { name: 'note', description: 'note', type: 'project', body: 'Note.' });
  }
  await service.maintenanceStore.saveSettings('alpha', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);
  await service.maintenanceStore.saveSettings('beta', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: false }, 0);

  const response = await call('maintenance_list_projects', {});
  const result = JSON.parse(response.result.content[0].text);
  expect(result).toEqual([{ project_id: 'alpha', settings_version: 1 }]);
});

test('opt_out_revokes_inflight_apply', async () => {
  const { service, metadata } = env;
  await metadata.createProject('alpha', 'owner');
  const memory = await service.saveAsync('alpha', {
    name: 'review-candidate', description: 'review', type: 'project', body: 'A claim to review.',
  });
  const settings = await service.maintenanceStore.saveSettings('alpha', {
    ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true,
  }, 0);
  const hash = await hashOf(service, memory, 'alpha');
  const originalApply = service.applyMutationAsync.bind(service);
  service.applyMutationAsync = async (request) => {
    const current = await service.maintenanceStore.getSettings('alpha');
    await service.maintenanceStore.saveSettings('alpha', { ...current, enabled: false }, current.version);
    return originalApply(request);
  };

  const response = await call('maintenance_apply', {
    project_id: 'alpha',
    proposal: {
      operation_id: 'inflight-opt-out',
      settings_version: settings.version,
      expected_hashes: { [memory.id]: hash },
      action: { type: 'review', memory_id: memory.id, review_state: 'ambiguous' },
      reason_code: 'ambiguous',
      evidence: [{ memory_id: memory.id, content_hash: hash, start: 0, end: memory.body.length }],
    },
  });
  expect(response.result).toMatchObject({ isError: true });
  expect(await service.get('alpha', memory.id)).toMatchObject({ status: 'active', body: memory.body });
  expect(await service.listRevisionsAsync('alpha', memory.id)).toHaveLength(0);
});

test('report_run records only aggregate run status under the maintenance job', async () => {
  const response = await call('report_run', { dry_run: false, ok: false, changes: 2 });
  expect(response.result.isError).not.toBe(true);
  expect(env.telemetry.rows()).toContainEqual(expect.objectContaining({
    project_id: '__shared__', tool: 'maintenance_run', ok: 0, result_count: 2, maintenance: 1, user_id: null,
  }));
  expect(await env.service.listProjects()).toEqual([]);

  const invalid = await call('report_run', { dry_run: false, ok: true, changes: 0, note: 'free text' });
  expect(invalid.error || invalid.result?.isError).toBeTruthy();
  expect(env.telemetry.rows().filter((row) => row.tool === 'maintenance_run')).toHaveLength(1);
});
