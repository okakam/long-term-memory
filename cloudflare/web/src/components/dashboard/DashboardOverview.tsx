import { Delta } from './Delta';
import { DailyLineChart } from './DailyLineChart';
import { ReelNumber } from '../../cinema/ReelNumber';
import type { AccessibleProject } from '../project-management/ProjectManagementPanel';
import type { CuratorRunStatus } from '@/lib/telemetry/curator-runs';
import type {
  DailyMetric,
  ErrorMetric,
  ProjectMetric,
  TelemetrySummary,
  ToolMetric,
} from '@/lib/telemetry/query';

interface DashboardOverviewProps {
  days: number;
  selectedProjectId?: string;
  accessibleProjects: AccessibleProject[];
  telemetryUnavailable?: boolean;
  windowLabel: string;
  summary: TelemetrySummary;
  previous: TelemetrySummary;
  series: DailyMetric[];
  tools: ToolMetric[];
  projects: ProjectMetric[];
  errors: ErrorMetric[];
  /** nullは利用履歴を読めず、状態が分からないこと。 */
  curatorRuns: CuratorRunStatus[] | null;
  curatorCopyOutdated: boolean;
  projectFacts: number;
  sessionSummaries: number;
  displayDay(date: string): string;
  displayIso(value: string | null): string;
  queryLink(days: number): string;
  projectLink(projectId?: string): string;
}

function curatorRunText(run: CuratorRunStatus, displayIso: (value: string | null) => string): string {
  const label = run.job === 'maintenance' ? '通常棚卸し: ' : '共有集約: ';
  const times = '最終実行: ' + displayIso(run.lastRunIso) + ' / 最終成功: ' + displayIso(run.lastSuccessIso) + '）';
  switch (run.state) {
    case 'never': return label + '実行の報告がありません';
    case 'stale': return label + '2日以上実行の報告がありません（' + times;
    case 'failed': return label + '最後の実行が失敗（' + times;
    case 'dry_run': return label + '試運転中（書き込みなし。' + times;
    case 'success': return label + '正常（' + times;
  }
}

export function DashboardOverview({
  days, selectedProjectId, accessibleProjects, telemetryUnavailable, windowLabel, summary, previous,
  series, tools, projects, errors, curatorRuns, curatorCopyOutdated, projectFacts, sessionSummaries,
  displayDay, displayIso, queryLink, projectLink,
}: DashboardOverviewProps) {
  const cards = [
    ['呼び出し', summary.calls, previous.calls],
    ['read', summary.reads, previous.reads],
    ['write', summary.writes, previous.writes],
    ['meta', summary.meta, previous.meta],
    ['connect', summary.connects, previous.connects],
    ['エラー', summary.errors, previous.errors],
  ] as const;

  return (
    <main className="dashboard-shell">
      <header className="dashboard-heading">
        <div>
          <p className="eyebrow">OPERATIONS</p>
          <h1>利用状況</h1>
          <p className="muted">{windowLabel}（JST・{days}日）{selectedProjectId ? ' / project: ' + selectedProjectId : ''}</p>
          {telemetryUnavailable ? <p className="error-message" role="alert">利用履歴を読み込めませんでした。表示中の件数は実際の利用状況を反映していません。</p> : null}
        </div>
        <nav className="period-filter" aria-label="期間">
          {[7, 30, 90].map((preset) => (
            <a key={preset} className={days === preset ? 'is-active' : undefined} href={queryLink(preset)}>{preset}日</a>
          ))}
        </nav>
      </header>

      {accessibleProjects.length > 0 ? (
        <nav className="period-filter project-filter" aria-label="プロジェクト">
          <a className={selectedProjectId ? undefined : 'is-active'} href={projectLink()}>全体</a>
          {accessibleProjects.map(({ project_id: projectId }) => (
            <a key={projectId} className={selectedProjectId === projectId ? 'is-active' : undefined} href={projectLink(projectId)}>{projectId}</a>
          ))}
        </nav>
      ) : null}

      <section className="analytics-panel" aria-labelledby="summary-heading">
        <div className="section-heading"><p className="eyebrow">TELEMETRY</p><h2 id="summary-heading">概要</h2></div>
        <div className="metric-grid">
          {cards.map(([label, value, oldValue]) => (
            <article key={label} className="metric-card">
              <strong>{label}</strong><div className="metric-value"><ReelNumber value={value} /></div>
              <Delta current={value} previous={oldValue} />
            </article>
          ))}
        </div>
        <div className="metric-footnotes">
          <span>エラー率: {(summary.errorRate * 100).toFixed(1)}% / calls per connect: {summary.callsPerConnect.toFixed(2)}</span>
          <span>readless connection: {(summary.readlessRate * 100).toFixed(1)}%（{summary.connectionsWithRead}/{summary.connectionsTracked}）</span>
        </div>
      </section>

      <section className="analytics-panel" aria-labelledby="daily-heading">
        <div className="section-heading"><p className="eyebrow">ACTIVITY</p><h2 id="daily-heading">日次推移</h2></div>
        <DailyLineChart points={series.map((day) => ({
          date: day.date, label: displayDay(day.date), reads: day.reads, writes: day.writes, meta: day.meta,
        }))} />
      </section>

      <section className="analytics-panel" aria-labelledby="alerts-heading">
        <div className="section-heading"><p className="eyebrow">CHECKS</p><h2 id="alerts-heading">アラート</h2></div>
        <ul className="status-list">
          {summary.r1Suppressed
            ? <li>R1: 未帰属呼び出しが多いため readless 判定を抑制中</li>
            : <li>R1: {summary.readlessRate > 0.5 ? 'readless connection が 50% 超' : '正常'}</li>}
          <li>R4: {projectFacts > sessionSummaries ? 'remember_project_fact が session summary を上回っています' : '正常'}</li>
          {curatorRuns === null
            ? <li>R6: 棚卸しの実行状況を読み込めませんでした</li>
            : curatorRuns.map((run) => <li key={run.job}>{'R6 ' + curatorRunText(run, displayIso)}</li>)}
          {curatorCopyOutdated ? <li>R6 棚卸し用コピー: 古いため更新が必要（checkoutを更新し、install.shを再実行）</li> : null}
        </ul>
      </section>

      <section className="data-panel" aria-labelledby="tools-heading">
        <div className="section-heading"><p className="eyebrow">CATALOG</p><h2 id="tools-heading">ツール別</h2></div>
        <div className="table-scroll"><table>
          <thead><tr><th>tool</th><th>kind</th><th>calls</th><th>error rate</th><th>zero results</th><th>result chars p95</th><th>last used</th></tr></thead>
          <tbody>{tools.map((tool) => (
            <tr key={tool.tool}>
              <td>{tool.tool}</td><td>{tool.kind}</td><td>{tool.calls}</td>
              <td>{(tool.errorRate * 100).toFixed(1)}%</td><td>{(tool.zeroResultsRate * 100).toFixed(1)}%</td>
              <td>{tool.result_chars_p95}</td><td>{displayIso(tool.lastUsedAt)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      </section>

      <section className="data-panel" aria-labelledby="projects-heading">
        <div className="section-heading"><p className="eyebrow">SCOPE</p><h2 id="projects-heading">プロジェクト別</h2></div>
        <div className="table-scroll"><table>
          <thead><tr><th>project</th><th>calls</th><th>connects</th><th>errors</th><th>maintenance writes</th></tr></thead>
          <tbody>{projects.map((project) => (
            <tr key={project.project_id}><td>{project.project_id}</td><td>{project.calls}</td><td>{project.connects}</td><td>{project.errors}</td><td>{project.maintenanceWrites}</td></tr>
          ))}</tbody>
        </table></div>
      </section>

      <section className="analytics-panel" aria-labelledby="errors-heading">
        <div className="section-heading"><p className="eyebrow">RELIABILITY</p><h2 id="errors-heading">エラー内訳</h2></div>
        {errors.length === 0 ? <p className="muted">エラーなし</p> : <ul className="status-list">{errors.map((error) => <li key={error.error_code + '-' + error.tool}>{error.error_code} / {error.tool}: {error.calls}</li>)}</ul>}
        <p className="muted">maintenance writes: {series.reduce((total, day) => total + day.maintenanceWrites, 0)}</p>
      </section>
    </main>
  );
}
