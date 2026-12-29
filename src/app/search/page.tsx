import { SearchView } from '@/components/views/SearchView';
import { getMemoryService } from '@/lib/memory/singleton';
import { bodyChars } from '@/lib/memory/types';
import { visibleWebProjects } from '@/lib/web/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function first(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export default async function SearchPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const query = first(params.q);
  const allowed = await visibleWebProjects();
  const service = getMemoryService();
  const projects = (await service.listProjects()).filter((project) => !allowed || allowed.has(project.id));
  const results = query
    ? (await Promise.all(projects.map(async (project) => (await service.searchFulltext(project.id, query, { limit: 50 }))
      .map((memory) => ({ project_id: project.id, memory: { ...memory, body_chars: bodyChars(memory.body) } }))))) .flat()
    : [];

  return <SearchView query={query} results={results} />;
}
