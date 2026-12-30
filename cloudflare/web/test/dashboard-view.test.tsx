import { cleanup, render as renderElement } from '@testing-library/react';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { afterEach, expect, test, vi } from 'vitest';

import { DashboardView } from '../src/components/views/DashboardView';
import type { DashboardViewResponse } from '@/lib/http/view-types';
import { curatorCopyEvent, curatorRunEvent } from '@/lib/telemetry/curator-runs';
import { loadDashboard, parseDays } from '@/lib/telemetry/dashboard';
import { connectFields, toolCallFields, type TelemetryRow, type ToolCallEvent } from '@/lib/telemetry/store-core';

// 集計(`loadDashboard`)から表示までを通して確かめる。URLと期間リンクは`manage-pages.test.tsx`で確かめる。

const NOW = new Date('2026-12-20T03:00:00.000Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

let nextId = 1;
const call = (event: Partial<ToolCallEvent> = {}): TelemetryRow => ({
  id: nextId++,
  ...toolCallFields({ projectId: 'alpha', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1, ts: hoursAgo(1), ...event }),
});

async function render(rows: () => TelemetryRow[], days = 7): Promise<HTMLElement> {
  const data: DashboardViewResponse = {
    ...await loadDashboard(rows, { days }, NOW),
    selected_project: null,
    accessible_projects: [{ project_id: 'alpha', role: 'owner' }],
  };
  const router = createMemoryRouter([{ path: '/', element: <DashboardView data={data} /> }]);
  return renderElement(<RouterProvider router={router} />).container;
}

/** 見出しが`label`のmetricの値。 */
function metric(container: HTMLElement, label: string): string | null | undefined {
  const heading = [...container.querySelectorAll('strong')].find((element) => element.textContent === label);
  return heading?.parentElement?.querySelector('.metric-value')?.textContent;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('期間を365日に丸め、日次の行を365個表示する', async () => {
  const connect: TelemetryRow = { id: nextId++, ...connectFields({ projectId: 'alpha', sessionId: 'session', ts: hoursAgo(1) }) };
  const container = await render(() => [connect, call({ sessionId: 'session' })], parseDays('999'));
  expect(container.textContent).toContain('（JST・365日）');
  expect(container.textContent).toContain('readless connection');
  expect(container.textContent).toContain('get_memory');
  expect(container.querySelectorAll('time')).toHaveLength(365);
});

test('日次推移を3本の折れ線と表で表示する', async () => {
  const container = await render(() => []);
  expect(container.innerHTML).toContain('日次推移の折れ線グラフ');
  expect(container.textContent).toContain('表で表示');
  expect(container.querySelectorAll('polyline')).toHaveLength(3);
  expect(container.querySelectorAll('time')).toHaveLength(7);
});

test('昨日までの利用を期間内に集計する', async () => {
  expect(metric(await render(() => [call({ ts: hoursAgo(48) })]), 'read')).toBe('1');
});

test('棚卸しの報告がないことを示す', async () => {
  expect((await render(() => [])).textContent).toContain('R6 通常棚卸し: 実行の報告がありません');
});

test('棚卸しの試運転と失敗を区別し、利用件数に含めない', async () => {
  const container = await render(() => [
    call(curatorRunEvent({ job: 'maintenance', dry_run: true, ok: true, changes: 0 })),
    call(curatorRunEvent({ job: 'curation', dry_run: false, ok: false, changes: 0 })),
  ]);
  expect(container.textContent).toContain('R6 通常棚卸し: 試運転中（書き込みなし');
  expect(container.textContent).toContain('R6 共有集約: 最後の実行が失敗');
  expect(container.textContent).toContain('エラーなし');
  expect(metric(container, '呼び出し')).toBe('0');
});

test('棚卸し用コピーが古いときだけ知らせる', async () => {
  const current = call({ ...curatorCopyEvent(true), ts: hoursAgo(2) });
  const outdated = call({ ...curatorCopyEvent(false), ts: hoursAgo(1) });
  expect((await render(() => [current])).textContent).not.toContain('R6 棚卸し用コピー');
  cleanup();
  expect((await render(() => [current, outdated])).textContent).toContain('R6 棚卸し用コピー: 古いため更新が必要');
});

test('履歴を読めないときは、未報告と断定しない', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const container = await render(() => { throw new Error('unavailable'); });
  expect(container.textContent).toContain('利用履歴を読み込めませんでした');
  expect(container.textContent).not.toContain('実行の報告がありません');
});
