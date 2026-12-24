import { SHARED_PROJECT_ID } from '@/lib/slug';

import type { TelemetryRow, ToolCallEvent } from './store-core';

// Workers-safe: ローカルcuratorの実行の成否を、利用履歴の1行として記録・集計する。
// 専用の保存先を持たず、`tool`の名前でjobと試運転かを表す。project名や本文は含めない。

const CURATOR_JOBS = ['maintenance', 'curation'] as const;
export type CuratorJob = (typeof CURATOR_JOBS)[number];

const STALE_MS = 2 * 86_400_000;
/** runnerが実行の終わりに呼ぶMCP tool。呼び出し自体の行も利用件数から除く。 */
export const REPORT_RUN_TOOL = 'report_run';
const runTool = (job: CuratorJob, dryRun: boolean) => `${job}_${dryRun ? 'dry_run' : 'run'}`;
const COPY_TOOL = 'curator_copy';
const CURATOR_TOOLS = new Set([REPORT_RUN_TOOL, COPY_TOOL, ...CURATOR_JOBS.flatMap((job) => [runTool(job, true), runTool(job, false)])]);

export interface CuratorRunReport {
  job: CuratorJob;
  dry_run: boolean;
  ok: boolean;
  /** 反映した変更の数。 */
  changes: number;
}

export function curatorRunEvent({ job, dry_run, ok, changes }: CuratorRunReport): ToolCallEvent {
  return {
    projectId: SHARED_PROJECT_ID, tool: runTool(job, dry_run), kind: 'meta', ok, errorCode: ok ? null : 'internal',
    durationMs: 0, resultCount: changes, maintenance: true,
  };
}

export function isCuratorRunRow(row: TelemetryRow): boolean {
  return row.event === 'tool_call' && row.tool !== null && CURATOR_TOOLS.has(row.tool);
}

/** `stale`は2日以上報告なし、`never`は渡した期間に報告が一度もないこと。 */
export type CuratorRunState = 'success' | 'dry_run' | 'failed' | 'stale' | 'never';

export interface CuratorRunStatus {
  job: CuratorJob;
  state: CuratorRunState;
  lastRunIso: string | null;
  /** 書き込みありで成功した最後の実行。試運転は含めない。 */
  lastSuccessIso: string | null;
}

const latest = (rows: TelemetryRow[]) => rows.reduce<TelemetryRow | null>((last, row) => (last === null || row.ts >= last.ts ? row : last), null);

export function curatorRunStatuses(rows: TelemetryRow[], now = new Date()): CuratorRunStatus[] {
  return CURATOR_JOBS.map((job) => {
    const writes = rows.filter((row) => row.event === 'tool_call' && row.tool === runTool(job, false));
    const dryRuns = rows.filter((row) => row.event === 'tool_call' && row.tool === runTool(job, true));
    const last = latest([...writes, ...dryRuns]);
    const lastSuccessIso = latest(writes.filter((row) => row.ok === 1))?.ts ?? null;
    if (!last) return { job, state: 'never', lastRunIso: null, lastSuccessIso };
    let state: CuratorRunState = last.tool === runTool(job, true) ? 'dry_run' : 'success';
    if (last.ok !== 1) state = 'failed';
    if (now.getTime() - Date.parse(last.ts) >= STALE_MS) state = 'stale';
    return { job, state, lastRunIso: last.ts, lastSuccessIso };
  });
}

/** ローカルにinstallしたコピーとcheckoutが、mainのcodeと一致するかの報告。 */
export function curatorCopyEvent(upToDate: boolean): ToolCallEvent {
  return {
    projectId: SHARED_PROJECT_ID, tool: COPY_TOOL, kind: 'meta', ok: upToDate, errorCode: upToDate ? null : 'conflict',
    durationMs: 0, maintenance: true,
  };
}

/** `unknown`は、渡した期間に確認できた報告がないこと。 */
export type CuratorCopyState = 'current' | 'outdated' | 'unknown';

export function curatorCopyState(rows: TelemetryRow[]): CuratorCopyState {
  const last = latest(rows.filter((row) => row.event === 'tool_call' && row.tool === COPY_TOOL));
  if (!last) return 'unknown';
  return last.ok === 1 ? 'current' : 'outdated';
}
