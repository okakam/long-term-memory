import { expect, test } from 'vitest';

import { defineAuthStoreContract } from '../../tests/contracts/auth-store.contract';
import { D1AuthStore } from '../src/storage/d1-auth-store';
import { freshD1 } from './d1-helpers';

defineAuthStoreContract('D1', async () => new D1AuthStore(await freshD1()));

test('deleteProjectは利用履歴も対象のprojectの分だけ消す', async () => {
  const sql = await freshD1();
  const store = new D1AuthStore(sql);
  const created = '2026-12-20T00:00:00.000Z';
  for (const project of ['alpha', 'beta']) {
    await store.createProject(project, 'user-1', created);
    await sql.exec(
      "INSERT INTO telemetry_events (ts, event, project_id, ok, duration_ms, maintenance, expires_at) VALUES (?, 'tool_call', ?, 1, 5, 0, ?)",
      [created, project, '2028-01-01T00:00:00.000Z'],
    );
  }
  const remaining = async () => (await sql.query<{ project_id: string }>('SELECT project_id FROM telemetry_events ORDER BY project_id'))
    .map((row) => row.project_id);

  await store.deleteProject('alpha', '2026-12-19T00:00:00.000Z');
  expect(await remaining()).toEqual(['alpha', 'beta']);
  await store.deleteProject('alpha', created);
  expect(await remaining()).toEqual(['beta']);
});
