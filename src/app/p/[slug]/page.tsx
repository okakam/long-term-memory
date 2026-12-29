import { ProjectView } from '@/components/views/ProjectView';
import { authorizeWebProject } from '@/lib/web/access';
import { getMemoryService } from '@/lib/memory/singleton';
import { MEMORY_TYPES, type MemoryType } from '@/lib/memory/types';
import { isReservedProjectId, isValidSlug } from '@/lib/slug';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = Promise<{ slug: string }>;

export default async function ProjectPage({ params }: { params: Params }) {
  const { slug } = await params;
  if (!isValidSlug(slug) && !isReservedProjectId(slug)) return <main><p>Invalid project slug.</p></main>;
  await authorizeWebProject(slug);
  const service = getMemoryService();
  const counts = Object.fromEntries(await Promise.all(MEMORY_TYPES.map(async (type) => [type, (await service.listByType(slug, type, 500)).length]))) as Record<MemoryType, number>;
  return <ProjectView slug={slug} counts={counts} />;
}
