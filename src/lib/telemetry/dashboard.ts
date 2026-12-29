import { curatorCopyState, curatorRunStatuses, isCuratorRunRow, type CuratorRunStatus } from './curator-runs';
import {
  dailySeries,
  errorBreakdown,
  perProject,
  perTool,
  summarize,
  visibleRows,
  type DailyMetric,
  type ErrorMetric,
  type ProjectMetric,
  type TelemetrySummary,
  type ToolMetric,
} from './query';
import type { TelemetryRow } from './store-core';
import { resolveTelemetryWindow } from './window';

// Workers-safe: 利用履歴の行からDashboardの表示用データを作る。Cloud Runの`/dashboard`とWorkerの集計DOが共有する。

const DEFAULT_DAYS = 30;

/** URLの`days`を1〜365の整数へ丸める。指定なし・数値でなければ30。 */
export function parseDays(value: string | null | undefined): number {
  const parsed = Number(value ?? DEFAULT_DAYS);
  return Number.isFinite(parsed) ? Math.min(365, Math.max(1, Math.floor(parsed))) : DEFAULT_DAYS;
}

/** 集計の範囲。呼び出し側が認可を済ませて渡す。 */
export interface DashboardScope {
  days: number;
  /** 読めるproject。省略すると全件を集計する(認証なしのローカル開発だけ)。 */
  projectIds?: string[];
  /** 本人のUID。project指定のないeventは本人の分だけを数える。 */
  userId?: string;
  selectedProject?: string;
}

/** 認証のある環境で使う集計の範囲。省略すると全利用者のeventを数える項目を、型で必須にする。 */
export type AuthorizedDashboardScope = DashboardScope & Required<Pick<DashboardScope, 'projectIds' | 'userId'>>;

export interface DashboardData {
  days: number;
  window_start: string;
  window_end: string;
  telemetry_unavailable: boolean;
  summary: TelemetrySummary;
  previous: TelemetrySummary;
  series: DailyMetric[];
  tools: ToolMetric[];
  projects: ProjectMetric[];
  errors: ErrorMetric[];
  /** nullは利用履歴を読めず、状態が分からないこと。 */
  curator_runs: CuratorRunStatus[] | null;
  curator_copy_outdated: boolean;
  project_facts: number;
  session_summaries: number;
}

function inRange(row: TelemetryRow, from: Date, to: Date): boolean {
  const timestamp = Date.parse(row.ts);
  return timestamp >= from.getTime() && timestamp < to.getTime();
}

/** `load`が失敗したら0件で集計し、`telemetry_unavailable: true`・`curator_runs: null`にする。 */
export async function loadDashboard(
  load: (range: { from: Date; to: Date }) => TelemetryRow[] | Promise<TelemetryRow[]>,
  scope: DashboardScope,
  now = new Date(),
): Promise<DashboardData> {
  const window = resolveTelemetryWindow(scope.days, now);
  let unavailable = false;
  let storedRows: TelemetryRow[] = [];
  try {
    storedRows = await load({ from: window.previousStart, to: window.end });
  } catch (error) {
    unavailable = true;
    console.error(`telemetry read failed: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown'}`);
  }
  const rows = visibleRows(storedRows.filter((row) => !isCuratorRunRow(row)), {
    projectIds: scope.projectIds && new Set(scope.projectIds),
    userId: scope.userId,
    selectedProject: scope.selectedProject,
  });
  const currentRows = rows.filter((row) => inRange(row, window.start, window.end));
  const previousRows = rows.filter((row) => inRange(row, window.previousStart, window.previousEnd));
  const tools = perTool(currentRows);
  const callsOf = (name: string) => tools.find((tool) => tool.tool === name)?.calls ?? 0;
  return {
    days: window.days,
    window_start: window.start.toISOString(),
    window_end: window.end.toISOString(),
    telemetry_unavailable: unavailable,
    summary: summarize(currentRows, rows),
    previous: summarize(previousRows, rows),
    series: dailySeries(currentRows, window),
    tools,
    projects: perProject(currentRows),
    errors: errorBreakdown(currentRows),
    // project名を含まない集計なので、project絞り込みに関係なく全員に同じ状態を返す。
    curator_runs: unavailable ? null : curatorRunStatuses(storedRows, now),
    curator_copy_outdated: curatorCopyState(storedRows) === 'outdated',
    project_facts: callsOf('remember_project_fact'),
    session_summaries: callsOf('remember_session_summary'),
  };
}
