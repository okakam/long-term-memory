import { MemoryDetailView } from '@/components/views/MemoryDetailView';
import { authorizeWebProject } from '@/lib/web/access';
import { getMemoryService } from '@/lib/memory/singleton';
import { isReservedProjectId, isValidSlug } from '@/lib/slug';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = Promise<{ slug: string; name: string }>;

export default async function MemoryDetailPage({ params }: { params: Params }) {
  const { slug, name } = await params;
  if ((!isValidSlug(slug) && !isReservedProjectId(slug)) || !isValidSlug(name)) {
    return <main><p>Invalid project slug.</p></main>;
  }
  await authorizeWebProject(slug);
  const service = getMemoryService();
  const memory = await service.get(slug, name);
  const replacement = (await service.supersededByMap(slug)).get(memory.name);

  return <MemoryDetailView slug={slug} memory={memory} replacement={replacement} />;
}
