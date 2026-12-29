import { DashboardOverview } from '@/components/dashboard/DashboardOverview';
import { formatJst } from '@/lib/datetime';
import type { DashboardViewResponse } from '@/lib/http/view-types';

function displayDay(date: string): string {
  return formatJst(date + 'T00:00:00+09:00').slice(0, 10);
}

function displayIso(value: string | null): string {
  return value ? formatJst(value) : '—';
}

function queryLink(days: number, project: string | undefined): string {
  const params = new URLSearchParams({ days: String(days) });
  if (project) params.set('project', project);
  return '/dashboard?' + params.toString();
}

export function DashboardView({ data }: { data: DashboardViewResponse }) {
  const selectedProject = data.selected_project ?? undefined;
  return <DashboardOverview
    days={data.days}
    selectedProjectId={selectedProject}
    accessibleProjects={data.accessible_projects}
    telemetryUnavailable={data.telemetry_unavailable}
    windowLabel={displayIso(data.window_start) + ' — ' + displayIso(data.window_end)}
    summary={data.summary}
    previous={data.previous}
    series={data.series}
    tools={data.tools}
    projects={data.projects}
    errors={data.errors}
    curatorRuns={data.curator_runs}
    curatorCopyOutdated={data.curator_copy_outdated}
    projectFacts={data.project_facts}
    sessionSummaries={data.session_summaries}
    displayDay={displayDay}
    displayIso={displayIso}
    queryLink={(preset) => queryLink(preset, selectedProject)}
    projectLink={(projectId) => queryLink(data.days, projectId)}
  />;
}
