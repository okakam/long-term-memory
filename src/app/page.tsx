import { ProjectsView } from '@/components/views/ProjectsView';
import { getMemoryService } from '@/lib/memory/singleton';
import { visibleWebProjects } from '@/lib/web/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export default async function Home() {
  const allowed = await visibleWebProjects();
  const projects = (await getMemoryService().listProjects()).filter((project) => !allowed || allowed.has(project.id));
  return <ProjectsView projects={projects} />;
}
