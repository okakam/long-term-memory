import { afterEach, describe, expect, test, vi } from 'vitest';

import { curatorCopyEvent, curatorRunEvent } from '@/lib/telemetry/curator-runs';
import { loadDashboard, parseDays } from '@/lib/telemetry/dashboard';
import { connectFields, toolCallFields, type TelemetryRow, type ToolCallEvent } from '@/lib/telemetry/store-core';

// JSTの2026-12-20 12:00。7日間の当期間はJSTの12/14〜12/20、前期間は12/7〜12/13。
const NOW = new Date('2026-12-20T03:00:00.000Z');
const CURRENT = '2026-12-19T00:00:00.000Z';
const PREVIOUS = '2026-12-10T00:00:00.000Z';

let nextId = 1;
const call = (projectId: string, fields: Partial<ToolCallEvent> = {}): TelemetryRow => ({
  id: nextId++,
  ...toolCallFields({ projectId, tool: 'get_memory', kind: 'read', ok: true, durationMs: 1, ts: CURRENT, ...fields }),
});
const connect = (userId: string, sessionId: string): TelemetryRow => ({
  id: nextId++, ...connectFields({ projectId: '__global__', userId, sessionId, ts: CURRENT }),
});
const ownGlobal = call('__global__', { userId: 'u1', tool: 'list_projects', kind: 'meta' });
const othersGlobal = call('__global__', { userId: 'u2', tool: 'list_projects', kind: 'meta' });

afterEach(() => { vi.restoreAllMocks(); });

test.each([
  [null, 30], [undefined, 30], ['abc', 30], ['0', 1], ['-3', 1], ['7.9', 7], ['999', 365],
  // Dashboardの現行の挙動: `?days=`(空文字)は0とみなして1日にする。
  ['', 1],
])('parseDays(%s) = %i', (value, days) => {
  expect(parseDays(value)).toBe(days);
});

describe('loadDashboard', () => {
  test('対象外projectと他人のproject指定なしeventを除き、前期間と分けて集計する', async () => {
    const rows = [
      call('mine', { tool: 'remember_project_fact', kind: 'write' }),
      call('mine', { tool: 'remember_session_summary', kind: 'write', ok: false, errorCode: 'validation' }),
      call('other'), ownGlobal, othersGlobal,
      call('mine', { ts: PREVIOUS }),
    ];
    const load = vi.fn(() => rows);

    const data = await loadDashboard(load, { days: 7, projectIds: ['mine', '__shared__'], userId: 'u1' }, NOW);

    // 前期間も含めて1回で読む。
    expect(load.mock.calls).toEqual([[{ from: new Date('2026-12-06T15:00:00.000Z'), to: new Date('2026-12-20T15:00:00.000Z') }]]);
    expect(data).toMatchObject({
      days: 7, window_start: '2026-12-13T15:00:00.000Z', window_end: '2026-12-20T15:00:00.000Z', telemetry_unavailable: false,
      project_facts: 1, session_summaries: 1, curator_copy_outdated: false,
    });
    expect(data.summary).toMatchObject({ calls: 3, reads: 0, writes: 2, meta: 1, errors: 1 });
    expect(data.previous).toMatchObject({ calls: 1, reads: 1, writes: 0, errors: 0 });
    expect(data.series).toHaveLength(7);
    expect(data.series.map((item) => item.date)).toEqual([14, 15, 16, 17, 18, 19, 20].map((day) => `2026-12-${day}`));
    expect(data.series.find((item) => item.date === '2026-12-19')).toMatchObject({ reads: 0, writes: 2, meta: 1, errors: 1 });
    expect(data.projects.map((item) => item.project_id)).toEqual(['__global__', 'mine']);
    expect(data.projects.map((item) => item.calls)).toEqual([1, 2]);
    expect(data.tools.find((item) => item.tool === 'remember_project_fact')?.calls).toBe(1);
    expect(data.errors).toEqual([{ error_code: 'validation', tool: 'remember_session_summary', calls: 1 }]);
  });

  test('project絞り込みでは、そのprojectを呼んだ自分の接続だけを加える', async () => {
    const rows = [
      connect('u1', 's1'), connect('u1', 's-unrelated'), connect('u2', 's2'), ownGlobal,
      call('mine', { sessionId: 's1' }), call('mine', { sessionId: 's2' }), call('team'),
    ];
    const data = await loadDashboard(() => rows, { days: 7, projectIds: ['mine'], userId: 'u1', selectedProject: 'mine' }, NOW);
    expect(data.summary).toMatchObject({ calls: 2, connects: 1, connectionsWithRead: 1 });
    expect(data.projects).toEqual([
      { project_id: '__global__', calls: 0, connects: 1, errors: 0, maintenanceWrites: 0 },
      { project_id: 'mine', calls: 2, connects: 0, errors: 0, maintenanceWrites: 0 },
    ]);
  });

  test('projectIdsがなければ全件を集計する(認証なしのローカル開発)', async () => {
    const data = await loadDashboard(() => [call('mine'), call('other'), othersGlobal], { days: 7 }, NOW);
    expect(data.projects.map((item) => item.project_id)).toEqual(['__global__', 'mine', 'other']);
  });

  test('curatorの実行報告は件数に含めず、絞り込みに関係なく`now`時点の状態として返す', async () => {
    const at = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
    const rows: TelemetryRow[] = [
      { ...curatorRunEvent({ job: 'maintenance', dry_run: false, ok: true, changes: 3 }), ts: at(1) },
      { ...curatorRunEvent({ job: 'curation', dry_run: false, ok: true, changes: 0 }), ts: at(49) },
      { ...curatorCopyEvent(false), ts: at(1) },
    ].map((event) => ({ id: nextId++, ...toolCallFields(event) }));

    const data = await loadDashboard(() => rows, { days: 7, projectIds: ['mine'], userId: 'u1', selectedProject: 'mine' }, NOW);

    expect(data.summary.calls).toBe(0);
    expect(data.projects).toEqual([]);
    expect(data.curator_runs).toEqual([
      { job: 'maintenance', state: 'success', lastRunIso: at(1), lastSuccessIso: at(1) },
      { job: 'curation', state: 'stale', lastRunIso: at(49), lastSuccessIso: at(49) },
    ]);
    expect(data.curator_copy_outdated).toBe(true);
  });

  test.each([
    ['reject', async () => { throw new Error('down'); }],
    ['同期の例外', () => { throw new Error('down'); }],
  ])('読み取りに失敗したら、0件と「読めなかった」ことを返す(%s)', async (_label, load) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const data = await loadDashboard(load, { days: 7 }, NOW);
    expect(data).toMatchObject({
      telemetry_unavailable: true, curator_runs: null, curator_copy_outdated: false, summary: { calls: 0 }, previous: { calls: 0 },
      projects: [], errors: [], project_facts: 0, session_summaries: 0,
    });
    expect(data.series).toHaveLength(7);
    expect(log.mock.calls).toEqual([['telemetry read failed: down']]);
  });
});
