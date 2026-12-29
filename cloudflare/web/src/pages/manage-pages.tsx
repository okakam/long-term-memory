import { useLoaderData, useRouteLoaderData, type LoaderFunctionArgs } from 'react-router';

import { OAuthGrantSettings, type OAuthGrantSummary } from '@/components/OAuthGrantSettings';
import { PatTokenSettings, type PatSummary } from '@/components/PatTokenSettings';
import { DashboardView } from '@/components/views/DashboardView';
import { MemoryEditView } from '@/components/views/MemoryEditView';
import { ProjectManagementView } from '@/components/views/ProjectManagementView';
import type { AccessibleProject, DashboardViewResponse, MemoryViewResponse, MeResponse } from '@/lib/http/view-types';
import { isValidSlug, SHARED_PROJECT_ID } from '@/lib/slug';

import { ApiError, apiGet } from '../api';
import { InvalidSlug, projectPath, projectSlug } from './read-pages';

// 操作する画面(編集・project管理・設定・Dashboard)のloaderと表示。書き込みは共有componentが行う。
// componentは初期値をstateへ写すので、対象が変わったら`key`で作り直す。

export async function memoryEditLoader({ params, request }: LoaderFunctionArgs) {
  const slug = projectSlug(params.slug);
  const { name } = params;
  if (!slug || !isValidSlug(name)) return null;
  if (slug === SHARED_PROJECT_ID) return { slug, name, memory: null };
  const path = projectPath(slug) + '/memories/' + encodeURIComponent(name);
  const { memory } = await apiGet<MemoryViewResponse>(path, request.signal);
  return { slug, name, memory };
}

export function MemoryEditPage() {
  const data = useLoaderData<Awaited<ReturnType<typeof memoryEditLoader>>>();
  if (!data) return <InvalidSlug />;
  if (!data.memory) return <main><p>shared scope is read-only</p></main>;
  // 入力値を別の記憶へ持ち越すと、その記憶へ保存してしまう。
  return <MemoryEditView key={data.slug + '/' + data.name} slug={data.slug} name={data.name} memory={data.memory} />;
}

export async function projectManagementLoader({ request }: LoaderFunctionArgs) {
  const requested = new URL(request.url).searchParams.get('project') ?? undefined;
  // Cloud Runのpageと同じく、形式が不正なら403ではなく失敗にする。
  if (requested && !projectSlug(requested)) throw new ApiError(400);
  const rows = await apiGet<AccessibleProject[]>('/api/projects', request.signal);
  const projects = rows.map(({ project_id, role }) => ({ project_id, role }));
  // `__shared__`はmembershipがなくても読める。
  const readable = !requested || requested === SHARED_PROJECT_ID || projects.some((project) => project.project_id === requested);
  if (!readable) throw new ApiError(403);
  return { projects, selectedProjectId: requested };
}

export function ProjectManagementPage() {
  const { projects, selectedProjectId } = useLoaderData<Awaited<ReturnType<typeof projectManagementLoader>>>();
  const me = useRouteLoaderData<MeResponse>('session')!;
  return (
    <ProjectManagementView
      key={selectedProjectId ?? ''}
      projects={projects}
      currentUserId={me.user_id}
      selectedProjectId={selectedProjectId}
      canManageShared={me.can_manage_shared}
    />
  );
}

export async function tokenSettingsLoader({ request }: LoaderFunctionArgs) {
  const [tokens, grants] = await Promise.all([
    apiGet<PatSummary[]>('/api/auth/tokens', request.signal),
    apiGet<OAuthGrantSummary[]>('/api/auth/oauth-grants', request.signal),
  ]);
  return {
    // Next.jsのpageと同じ項目だけを画面へ渡す。
    tokens: tokens.map(({ id, token_prefix, label, created_at, expires_at, revoked_at }) => (
      { id, token_prefix, label, created_at, expires_at, revoked_at }
    )),
    grants,
  };
}

export function TokenSettingsPage() {
  const { tokens, grants } = useLoaderData<Awaited<ReturnType<typeof tokenSettingsLoader>>>();
  return <main><PatTokenSettings initialTokens={tokens} /><OAuthGrantSettings initialGrants={grants} /></main>;
}

export function dashboardLoader({ request }: LoaderFunctionArgs) {
  const search = new URL(request.url).searchParams;
  const query = new URLSearchParams();
  for (const key of ['days', 'project']) {
    // 指定のない条件は送らない(APIでは、空の`days`が1日になる)。
    const value = search.get(key);
    if (value) query.set(key, value);
  }
  const path = '/api/views/dashboard' + (query.size > 0 ? '?' + query.toString() : '');
  return apiGet<DashboardViewResponse>(path, request.signal);
}

export function DashboardPage() {
  return <DashboardView data={useLoaderData<DashboardViewResponse>()} />;
}
