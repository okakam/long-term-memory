import Database from 'better-sqlite3';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import DashboardPage from '@/app/dashboard/page';
import { curatorCopyEvent, curatorRunEvent } from '@/lib/telemetry/curator-runs';
import { resetTelemetryStore, setTelemetryStoreForTests, TelemetryStore } from '@/lib/telemetry/store';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

let db: Database.Database | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  resetTelemetryStore();
  db = undefined;
});

test('dashboard は JST 窓、7/30/90 プリセット、日次系列、全 tool catalog を表示する', async () => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  vi.stubEnv('VERCEL', '0');
  db = new Database(':memory:');
  const telemetry = TelemetryStore.open(db);
  setTelemetryStoreForTests(telemetry);
  const now = new Date().toISOString();
  telemetry.recordConnect({ projectId: 'project', sessionId: 'session', ts: now });
  telemetry.recordToolCall({
    projectId: 'project',
    sessionId: 'session',
    tool: 'get_memory',
    kind: 'read',
    ok: true,
    durationMs: 4,
    resultCount: 1,
    resultChars: 12,
    ts: now,
  });

  const html = renderToStaticMarkup(await DashboardPage({
    searchParams: Promise.resolve({ days: '999', project: 'project' }),
  }));
  expect(html).toContain('（JST・365日）');
  expect(html).not.toContain('project-management-panel');
  expect(html).toContain('利用状況');
  expect(html).toContain('/dashboard?days=7&amp;project=project');
  expect(html).toContain('/dashboard?days=30&amp;project=project');
  expect(html).toContain('/dashboard?days=90&amp;project=project');
  expect(html).toContain('get_memory');
  expect(html).toContain('readless connection');
  expect((html.match(/<time /g) ?? []).length).toBe(365);
});

test('dashboard のproject絞り込みは選択中の期間を保持して全体へ戻せる', async () => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  setTelemetryStoreForTests(TelemetryStore.open());

  const html = renderToStaticMarkup(await DashboardPage({
    searchParams: Promise.resolve({ days: '7', project: 'project' }),
  }));
  expect(html).toContain('aria-label="プロジェクト"');
  expect(html).toContain('href="/dashboard?days=7">全体</a>');
  expect(html).toContain('class="is-active" href="/dashboard?days=7&amp;project=project">project</a>');
});

test('dashboard は昨日までの利用を期間内に集計する', async () => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  const telemetry = TelemetryStore.open();
  setTelemetryStoreForTests(telemetry);
  telemetry.recordToolCall({
    projectId: 'project', sessionId: 'session', tool: 'get_memory', kind: 'read', ok: true, durationMs: 1,
    ts: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  });

  const html = renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({ days: '7' }) }));
  expect(html).toMatch(/<strong>read<\/strong><div class="metric-value">1<\/div>/);
});

test('dashboard は履歴の読み込み失敗を0件と区別して表示する', async () => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const telemetry = TelemetryStore.open();
  vi.spyOn(telemetry, 'rows').mockImplementation(() => { throw new Error('unavailable'); });
  setTelemetryStoreForTests(telemetry);

  const html = renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({}) }));
  expect(html).toContain('利用履歴を読み込めませんでした');
  expect(error).toHaveBeenCalled();
});

test('dashboard の日次推移は read・write・meta の折れ線グラフで表示する', async () => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  setTelemetryStoreForTests(TelemetryStore.open());

  const html = renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({ days: '7' }) }));
  expect(html).toContain('日次推移の折れ線グラフ');
  expect((html.match(/<polyline /g) ?? []).length).toBe(3);
  expect(html).toContain('表で表示');
  expect((html.match(/<time /g) ?? []).length).toBe(7);
});

test('dashboard は棚卸しの試運転・失敗・未報告を区別し、利用件数には含めない', async () => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  const telemetry = TelemetryStore.open();
  setTelemetryStoreForTests(telemetry);
  const render = async (project?: string) => renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({ days: '7', project }) }));
  expect(await render()).toContain('R6 通常棚卸し: 実行の報告がありません');

  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  telemetry.recordToolCall({ ...curatorRunEvent({ job: 'maintenance', dry_run: true, ok: true, changes: 0 }), ts: hoursAgo(1) });
  telemetry.recordToolCall({ ...curatorRunEvent({ job: 'curation', dry_run: false, ok: false, changes: 0 }), ts: hoursAgo(1) });
  for (const html of [await render(), await render('project')]) {
    expect(html).toContain('R6 通常棚卸し: 試運転中（書き込みなし');
    expect(html).toContain('R6 共有集約: 最後の実行が失敗');
    expect(html).toMatch(/<strong>呼び出し<\/strong><div class="metric-value">0<\/div>/);
    expect(html).toContain('エラーなし');
  }
});

test('dashboard は棚卸し用コピーが古いことを知らせ、最新なら何も出さない', async () => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  const telemetry = TelemetryStore.open();
  setTelemetryStoreForTests(telemetry);
  const render = async () => renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({ days: '7' }) }));
  telemetry.recordToolCall({ ...curatorCopyEvent(true), ts: new Date(Date.now() - 7_200_000).toISOString() });
  expect(await render()).not.toContain('R6 棚卸し用コピー');
  telemetry.recordToolCall({ ...curatorCopyEvent(false), ts: new Date(Date.now() - 3_600_000).toISOString() });
  expect(await render()).toContain('R6 棚卸し用コピー: 古いため更新が必要');
});

test('dashboard は履歴を読めないとき、棚卸しを未報告と断定しない', async () => {
  vi.stubEnv('AUTH_REQUIRED', '0');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const telemetry = TelemetryStore.open();
  vi.spyOn(telemetry, 'rows').mockImplementation(() => { throw new Error('unavailable'); });
  setTelemetryStoreForTests(telemetry);
  const html = renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({}) }));
  expect(html).not.toContain('実行の報告がありません');
});
