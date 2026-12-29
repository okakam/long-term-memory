import type { AccessibleProject } from '@/components/project-management/ProjectManagementPanel';
import { DashboardView } from '@/components/views/DashboardView';
import { assertProjectAccess } from '@/lib/auth/access';
import { authRequired } from '@/lib/auth/config';
import { requireWebPrincipal } from '@/lib/auth/web-principal';
import { getAuthStore } from '@/lib/auth/store';
import { loadDashboard, parseDays } from '@/lib/telemetry/dashboard';
import { getTelemetryStore } from '@/lib/telemetry/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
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

  return <DashboardView data={{ ...data, selected_project: requestedProject ?? null, accessible_projects: accessibleProjects }} />;
}
