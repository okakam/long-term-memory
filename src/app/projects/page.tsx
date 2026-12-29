import type { AccessibleProject } from '@/components/project-management/ProjectManagementPanel';
import { ProjectManagementView } from '@/components/views/ProjectManagementView';
import { assertProjectAccess } from '@/lib/auth/access';
import { authRequired } from '@/lib/auth/config';
import { getAuthStore } from '@/lib/auth/store';
import { requireWebPrincipal } from '@/lib/auth/web-principal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function ProjectsPage({ searchParams }: { searchParams: SearchParams }) {
  const { project } = await searchParams;
  const requestedProject = Array.isArray(project) ? project[0] : project;

  const principal = await requireWebPrincipal();
  let accessibleProjects: AccessibleProject[] = [];
  if (authRequired()) {
    const accessible = await (await getAuthStore()).listAccessibleProjects(principal.userId);
    accessibleProjects = accessible.map(({ project_id, role }) => ({ project_id, role }));
    if (requestedProject) await assertProjectAccess(principal, requestedProject, 'read');
  } else if (requestedProject) {
    accessibleProjects = [{ project_id: requestedProject, role: 'owner' }];
  }

  return (
    <ProjectManagementView
      projects={accessibleProjects}
      currentUserId={principal.userId}
      selectedProjectId={requestedProject}
      canManageShared={Boolean(process.env.LTM_CURATOR_USER_ID && principal.userId === process.env.LTM_CURATOR_USER_ID)}
    />
  );
}
