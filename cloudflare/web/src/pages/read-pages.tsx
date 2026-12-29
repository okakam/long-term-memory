import { useLoaderData, type LoaderFunctionArgs } from 'react-router';

import { GraphView } from '@/components/views/GraphView';
import { MemoriesView } from '@/components/views/MemoriesView';
import { MemoryDetailView } from '@/components/views/MemoryDetailView';
import { ProjectsView } from '@/components/views/ProjectsView';
import { ProjectView } from '@/components/views/ProjectView';
import { SearchView } from '@/components/views/SearchView';
import type { KgGraphData } from '@/lib/graph/builder';
import type { MemoriesViewResponse, MemoryViewResponse, ProjectsViewResponse, ProjectViewResponse, SearchViewResponse } from '@/lib/http/view-types';
import { MEMORY_TYPES } from '@/lib/memory/types';
import { isReservedProjectId, isValidSlug } from '@/lib/slug';

import { apiGet } from '../api';

// 読むだけの画面のloaderと表示。画面のJSXはNext.jsと共有する`src/components/views`にある。
// slugかnameが不正なら、loaderは読み取りAPIを呼ばずに`null`を返す。

/** Next.jsのpageと同じ表示。 */
export function InvalidSlug() {
  return <main><p>Invalid project slug.</p></main>;
}

export function projectSlug(value: string | undefined): string | null {
  return isValidSlug(value) || isReservedProjectId(value) ? value : null;
}

export function projectPath(slug: string): string {
  return '/api/views/projects/' + encodeURIComponent(slug);
}

export function projectsLoader({ request }: LoaderFunctionArgs) {
  return apiGet<ProjectsViewResponse>('/api/views/projects', request.signal);
}

export function ProjectsPage() {
  const { projects } = useLoaderData<ProjectsViewResponse>();
  return <ProjectsView projects={projects} />;
}

export async function searchLoader({ request }: LoaderFunctionArgs) {
  const query = new URL(request.url).searchParams.get('q') ?? '';
  if (!query) return { query, results: [] };
  const path = '/api/views/search?' + new URLSearchParams({ q: query }).toString();
  const { results } = await apiGet<SearchViewResponse>(path, request.signal);
  return { query, results };
}

export function SearchPage() {
  const data = useLoaderData<Awaited<ReturnType<typeof searchLoader>>>();
  // 入力欄は非制御なので、語が変わったら作り直す。
  return <SearchView key={data.query} {...data} />;
}

export async function projectLoader({ params, request }: LoaderFunctionArgs) {
  const slug = projectSlug(params.slug);
  if (!slug) return null;
  const { counts } = await apiGet<ProjectViewResponse>(projectPath(slug), request.signal);
  return { slug, counts };
}

export function ProjectPage() {
  const data = useLoaderData<Awaited<ReturnType<typeof projectLoader>>>();
  return data ? <ProjectView {...data} /> : <InvalidSlug />;
}

export async function memoriesLoader({ params, request }: LoaderFunctionArgs) {
  const slug = projectSlug(params.slug);
  if (!slug) return null;
  const search = new URL(request.url).searchParams;
  const type = MEMORY_TYPES.find((item) => item === search.get('type'));
  const tag = search.get('tag') ?? '';
  const filters = new URLSearchParams();
  if (type) filters.set('type', type);
  if (tag) filters.set('tag', tag);
  const path = projectPath(slug) + '/memories' + (filters.size > 0 ? '?' + filters.toString() : '');
  const { memories, superseded_by: supersededBy } = await apiGet<MemoriesViewResponse>(path, request.signal);
  return { slug, type, tag, memories, supersededBy };
}

export function MemoriesPage() {
  const data = useLoaderData<Awaited<ReturnType<typeof memoriesLoader>>>();
  if (!data) return <InvalidSlug />;
  // 絞り込みの入力欄は非制御なので、projectか条件が変わったら作り直す。
  return <MemoriesView key={JSON.stringify([data.slug, data.type, data.tag])} {...data} />;
}

export async function memoryLoader({ params, request }: LoaderFunctionArgs) {
  const slug = projectSlug(params.slug);
  if (!slug || !isValidSlug(params.name)) return null;
  const path = projectPath(slug) + '/memories/' + encodeURIComponent(params.name);
  const { memory, superseded_by: replacement } = await apiGet<MemoryViewResponse>(path, request.signal);
  return { slug, memory, replacement: replacement ?? undefined };
}

export function MemoryDetailPage() {
  const data = useLoaderData<Awaited<ReturnType<typeof memoryLoader>>>();
  return data ? <MemoryDetailView {...data} /> : <InvalidSlug />;
}

export async function graphLoader({ params, request }: LoaderFunctionArgs) {
  const slug = projectSlug(params.slug);
  if (!slug) return null;
  return { slug, data: await apiGet<KgGraphData>(projectPath(slug) + '/graph', request.signal) };
}

export function GraphPage() {
  const data = useLoaderData<Awaited<ReturnType<typeof graphLoader>>>();
  // 絞り込みと選択の状態を、別のprojectへ持ち越さない。
  return data ? <GraphView key={data.slug} {...data} /> : <InvalidSlug />;
}
