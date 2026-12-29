import { DashboardOverview } from '@/components/dashboard/DashboardOverview';
import type { AccessibleProject } from '@/components/project-management/ProjectManagementPanel';
import { assertProjectAccess } from '@/lib/auth/access';
import { authRequired } from '@/lib/auth/config';
import { requireWebPrincipal } from '@/lib/auth/web-principal';
import { getAuthStore } from '@/lib/auth/store';
import { formatJst } from '@/lib/datetime';
import { loadDashboard, parseDays } from '@/lib/telemetry/dashboard';
import { getTelemetryStore } from '@/lib/telemetry/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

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

export default async function DashboardPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const requestedProject = first(params.project);
  const days = parseDays(first(params.days));

  const principal = await requireWebPrincipal();
  let accessibleProjects: AccessibleProject[] = [];
  let projectIds: string[] | undefined;
  if (authRequired()) {
    const accessible = await (await getAuthStore()).listAccessibleProjects(principal.userId);
    accessibleProjects = accessible.map(({ project_id, role }) => ({ project_id, role }));
    if (requestedProject) {
      await assertProjectAccess(principal, requestedProject, 'read');
      projectIds = [requestedProject];
    } else {
      projectIds = [...accessible.map((project) => project.project_id), '__shared__'];
    }
  } else if (requestedProject) {
    projectIds = [requestedProject];
    accessibleProjects = [{ project_id: requestedProject, role: 'owner' }];
  }

  const store = getTelemetryStore();
  const data = await loadDashboard((range) => store.rows(range), {
    days,
    projectIds,
    userId: authRequired() ? principal.userId : undefined,
    selectedProject: requestedProject,
  });

  return <DashboardOverview
    days={days}
    selectedProjectId={requestedProject}
    accessibleProjects={accessibleProjects}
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
    queryLink={(preset) => queryLink(preset, requestedProject)}
    projectLink={(projectId) => queryLink(days, projectId)}
  />;
}
