import { expect, test } from 'vitest';

import { curatorCopyEvent, curatorCopyState, curatorRunEvent, curatorRunStatuses, isCuratorRunRow, type CuratorRunReport } from '@/lib/telemetry/curator-runs';
import { TelemetryStore } from '@/lib/telemetry/store-core';

const NOW = new Date('2026-12-24T03:00:00.000Z');

function rows(...reports: Array<[string, CuratorRunReport]>) {
  const store = TelemetryStore.open();
  for (const [ts, report] of reports) store.recordToolCall({ ...curatorRunEvent(report), ts });
  return store.rows();
}

const run = (overrides: Partial<CuratorRunReport> = {}): CuratorRunReport => ({
  job: 'maintenance', dry_run: false, ok: true, changes: 0, ...overrides,
});

test('変更が0件でも、成功した実行は最終成功として数える', () => {
  const [maintenance] = curatorRunStatuses(rows(['2026-12-24T01:00:00.000Z', run()]), NOW);
  expect(maintenance).toEqual({
    job: 'maintenance', state: 'success', lastRunIso: '2026-12-24T01:00:00.000Z', lastSuccessIso: '2026-12-24T01:00:00.000Z',
  });
});

test('最後の実行が失敗なら失敗とし、それより前の最終成功も示す', () => {
  const [maintenance] = curatorRunStatuses(rows(
    ['2026-12-23T01:00:00.000Z', run()],
    ['2026-12-24T01:00:00.000Z', run({ ok: false })],
  ), NOW);
  expect(maintenance).toMatchObject({ state: 'failed', lastRunIso: '2026-12-24T01:00:00.000Z', lastSuccessIso: '2026-12-23T01:00:00.000Z' });
});

test('試運転の成功は、書き込み実行の成功と区別する', () => {
  const [maintenance] = curatorRunStatuses(rows(['2026-12-24T01:00:00.000Z', run({ dry_run: true })]), NOW);
  expect(maintenance).toMatchObject({ state: 'dry_run', lastSuccessIso: null });
});

test('試運転の失敗は失敗とする', () => {
  const [maintenance] = curatorRunStatuses(rows(['2026-12-24T01:00:00.000Z', run({ dry_run: true, ok: false })]), NOW);
  expect(maintenance).toMatchObject({ state: 'failed', lastSuccessIso: null });
});

test('2日以上報告がなければ、最後が成功でも停止とみなす', () => {
  const at = (ts: string) => curatorRunStatuses(rows([ts, run()]), NOW)[0].state;
  expect(at('2026-12-22T03:00:00.000Z')).toBe('stale');
  expect(at('2026-12-22T03:00:01.000Z')).toBe('success');
});

test('報告が一度もなければ未報告とし、棚卸しと共有集約を別々に示す', () => {
  expect(curatorRunStatuses(rows(['2026-12-24T01:00:00.000Z', run({ job: 'curation' })]), NOW)).toEqual([
    { job: 'maintenance', state: 'never', lastRunIso: null, lastSuccessIso: null },
    { job: 'curation', state: 'success', lastRunIso: '2026-12-24T01:00:00.000Z', lastSuccessIso: '2026-12-24T01:00:00.000Z' },
  ]);
});

test('実行の報告だけを、通常の呼び出しと見分ける', () => {
  const store = TelemetryStore.open();
  store.recordToolCall({ ...curatorRunEvent(run()), ts: NOW.toISOString() });
  store.recordToolCall({ projectId: 'p', tool: 'report_run', kind: 'meta', ok: true, durationMs: 1 });
  store.recordToolCall({ projectId: 'p', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1 });
  store.recordToolCall(curatorCopyEvent(true));
  store.recordConnect({ projectId: 'p', sessionId: 's' });
  expect(store.rows().map(isCuratorRunRow)).toEqual([true, true, false, true, false]);
});

test('棚卸し用コピーの状態は最後の報告で決まり、報告がなければ不明とする', () => {
  const store = TelemetryStore.open();
  expect(curatorCopyState(store.rows())).toBe('unknown');
  store.recordToolCall({ ...curatorCopyEvent(true), ts: '2026-12-23T01:00:00.000Z' });
  expect(curatorCopyState(store.rows())).toBe('current');
  store.recordToolCall({ ...curatorCopyEvent(false), ts: '2026-12-24T01:00:00.000Z' });
  expect(curatorCopyState(store.rows())).toBe('outdated');
  expect(curatorRunStatuses(store.rows(), NOW).map((status) => status.state)).toEqual(['never', 'never']);
});
