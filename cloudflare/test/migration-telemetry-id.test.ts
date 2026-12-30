import { expect, it } from 'vitest';

import { D1TelemetryStore } from '../src/storage/d1-telemetry-store';
import { freshD1 } from './d1-helpers';

it('負のIDで移行した利用履歴のあとに記録しても、移行した行を壊さず時刻順に並ぶ', async () => {
  const sql = await freshD1();
  for (const [id, ts] of [[-2, '2026-12-01T00:00:00.000Z'], [-1, '2026-12-02T00:00:00.000Z']] as const) {
    await sql.exec(
      'INSERT INTO telemetry_events (id, ts, event, project_id, ok, duration_ms, maintenance, expires_at) VALUES (?, ?, ?, ?, 1, 0, 0, ?)',
      [id, ts, 'connect', 'alpha', '2028-01-01T00:00:00.000Z'],
    );
  }
  const store = new D1TelemetryStore(sql);
  for (const day of ['03', '04']) await store.recordConnect({ ts: `2026-12-${day}T00:00:00.000Z`, projectId: 'alpha', sessionId: day });
  const rows = await store.rows();
  expect(rows.map((row) => row.ts.slice(8, 10))).toEqual(['01', '02', '03', '04']);
  expect(rows.slice(0, 2).map((row) => row.id)).toEqual([-2, -1]);
  expect(new Set(rows.map((row) => row.id)).size).toBe(4);
});
