import { assertProjectAccess } from '@/lib/auth/access-core';
import type { KgGraphData } from '@/lib/graph/builder';
import type { MemoryServicePort, ProjectSummary } from '@/lib/memory/port';
import { MEMORY_TYPES, type MemorySummary, type MemoryType } from '@/lib/memory/types';
import { assertMemoryName, SHARED_PROJECT_ID } from '@/lib/slug';
import { parseDays, type AuthorizedDashboardScope, type DashboardData } from '@/lib/telemetry/dashboard';

import type { HttpDeps, WebPrincipal } from './deps';
import type {
  DashboardViewResponse,
  MemoriesViewResponse,
  MemoryViewResponse,
  MeResponse,
  ProjectsViewResponse,
  ProjectViewResponse,
  SearchViewResponse,
} from './view-types';
import { requirePrincipal } from './web-auth';

// Workers-safe: SPAが画面を表示するための読み取りAPI(`/api/auth/me`と`/api/views/*`)のhandler。Workerだけが配線する。
// - 認証は`ltm_session` cookieだけ。project単位の読み取りは、requestごとにmembershipを読み直してから記憶serviceを呼ぶ。
// - memberでないprojectと存在しないprojectは、同じ403と本文を返す(projectの有無を漏らさない)。
// - 一覧と検索は本文を読まないmethodだけを使う。本文を返すのは`viewMemory`だけ。

const MEMORIES_PER_TYPE = 500;
const MEMORIES_LIMIT = MEMORIES_PER_TYPE * MEMORY_TYPES.length;
const SEARCH_LIMIT = 50;

/** 読み取りAPIの依存。`dashboard`は認可済みの`scope`を、利用者ごとの集計先で集計する。 */
export interface DashboardDeps extends HttpDeps {
  dashboard(userId: string, scope: AuthorizedDashboardScope): Promise<DashboardData>;
}

// 権限やsessionは変わるので、エラーを含む全応答をcacheさせない。
const NO_STORE = { 'cache-control': 'no-store' };

function textError(status: number, message: string): Response {
  return new Response(message, { status, headers: { 'content-type': 'text/plain', ...NO_STORE } });
}

/** DO RPCを越えた例外はclassと`status`を失うので、nameで判定する。 */
function viewError(error: unknown): Response {
  const name = error instanceof Error ? error.name : 'unknown error';
  switch (name) {
    case 'UnauthorizedWebError': return textError(401, 'authentication required');
    case 'AuthorizationError': return textError(403, 'project access denied');
    case 'MemoryNotFoundError': return textError(404, 'memory not found');
    case 'SlugError': return textError(400, (error as Error).message);
    default:
      // messageはproject IDや記憶の内容を含み得るので、logに出さない。
      console.error('view request failed', name);
      return textError(500, 'request failed');
  }
}

/** cookieの認証主体を確かめてから`read`を呼び、結果をJSONで返す。 */
async function respond<T>(request: Request, deps: HttpDeps, read: (principal: WebPrincipal) => T | Promise<T>): Promise<Response> {
  try {
    return Response.json(await read(await requirePrincipal(request, deps)), { headers: NO_STORE });
  } catch (error) {
    return viewError(error);
  }
}

/** `respond`に、projectの読み取り権限の確認を加える。`projectId`の形式も`assertProjectAccess`が検査する。 */
function respondForProject<T>(
  request: Request,
  projectId: string,
  deps: HttpDeps,
  read: (memory: MemoryServicePort) => Promise<T>,
): Promise<Response> {
  return respond(request, deps, async (principal) => {
    await assertProjectAccess(principal, projectId, 'read', deps.authStore);
    return read(deps.memory(principal));
  });
}

/** 本人がmemberのprojectと`__shared__`。 */
async function visibleProjects(principal: WebPrincipal, memory: MemoryServicePort, deps: HttpDeps): Promise<ProjectSummary[]> {
  const accessible = await deps.authStore.listAccessibleProjects(principal.userId);
  return memory.listProjects({ only: [...accessible.map((project) => project.project_id), SHARED_PROJECT_ID] });
}

function memoryType(value: string | null): MemoryType | undefined {
  return MEMORY_TYPES.find((type) => type === value);
}

/** `GET /api/auth/me`: 本人のUIDと、`__shared__`の管理(履歴・復元request)を表示してよいか。 */
export function getMe(request: Request, deps: HttpDeps): Promise<Response> {
  return respond<MeResponse>(request, deps, ({ userId }) => {
    const curator = process.env.LTM_CURATOR_USER_ID;
    return { user_id: userId, can_manage_shared: Boolean(curator) && userId === curator };
  });
}

/** `GET /api/views/projects`: 読めるprojectの一覧。 */
export function viewProjects(request: Request, deps: HttpDeps): Promise<Response> {
  return respond<ProjectsViewResponse>(request, deps, async (principal) => (
    { projects: await visibleProjects(principal, deps.memory(principal), deps) }
  ));
}

/** `GET /api/views/projects/:id`: 種別ごとの記憶の件数。 */
export function viewProject(request: Request, projectId: string, deps: HttpDeps): Promise<Response> {
  return respondForProject<ProjectViewResponse>(request, projectId, deps, async (memory) => (
    { project_id: projectId, counts: await memory.countByType(projectId) }
  ));
}

/** `GET /api/views/projects/:id/memories?type=&tag=`: 記憶の一覧(更新の新しい順、同じなら名前順)。未知の`type`は無視する。 */
export function viewMemories(request: Request, projectId: string, deps: HttpDeps): Promise<Response> {
  return respondForProject<MemoriesViewResponse>(request, projectId, deps, async (memory) => {
    const params = new URL(request.url).searchParams;
    const type = memoryType(params.get('type'));
    const tag = params.get('tag');
    // どちらのmethodも、表示する順に並べて返す。
    const list = async (): Promise<MemorySummary[]> => {
      if (!tag) return memory.listSummaries(projectId, type ? { type, limit: MEMORIES_PER_TYPE } : { limit: MEMORIES_LIMIT });
      const tagged = await memory.searchByTagSummaries(projectId, [tag], 'any');
      return type ? tagged.filter((item) => item.type === type) : tagged;
    };
    const [memories, supersededBy] = await Promise.all([list(), memory.supersededByMap(projectId)]);
    return { memories, superseded_by: Object.fromEntries(supersededBy) };
  });
}

/** `GET /api/views/projects/:id/memories/:name`: 本文を含む記憶の詳細。 */
export function viewMemory(request: Request, projectId: string, nameInput: string, deps: HttpDeps): Promise<Response> {
  return respondForProject<MemoryViewResponse>(request, projectId, deps, async (service) => {
    const name = assertMemoryName(nameInput);
    const [memory, supersededBy] = await Promise.all([service.get(projectId, name), service.supersededByMap(projectId)]);
    return { memory, superseded_by: supersededBy.get(memory.name) ?? null };
  });
}

/** `GET /api/views/projects/:id/graph`: 記憶・entity・関係のgraph。 */
export function viewGraph(request: Request, projectId: string, deps: HttpDeps): Promise<Response> {
  return respondForProject<KgGraphData>(request, projectId, deps, async (memory) => memory.readKgGraph(projectId));
}

/** `GET /api/views/search?q=`: 読める全projectの検索。結果は`viewProjects`と同じproject順に並べる。 */
export function viewSearch(request: Request, deps: HttpDeps): Promise<Response> {
  return respond<SearchViewResponse>(request, deps, async (principal) => {
    const query = new URL(request.url).searchParams.get('q');
    if (!query) return { results: [] };
    const memory = deps.memory(principal);
    const projects = await visibleProjects(principal, memory, deps);
    const results = await Promise.all(projects.map(async ({ id }) => (
      (await memory.searchSummaries(id, query, { limit: SEARCH_LIMIT })).map((item) => ({ project_id: id, memory: item }))
    )));
    return { results: results.flat() };
  });
}

/**
 * `GET /api/views/dashboard?days=&project=`: 利用状況の集計。
 * 集計先は受け取った`scope`を信頼するので、project絞り込みの認可と、読めるprojectの範囲はここで決める。
 */
export function viewDashboard(request: Request, deps: DashboardDeps): Promise<Response> {
  return respond<DashboardViewResponse>(request, deps, async (principal) => {
    const params = new URL(request.url).searchParams;
    const selected = params.get('project') || null;
    if (selected) await assertProjectAccess(principal, selected, 'read', deps.authStore);
    const accessible = await deps.authStore.listAccessibleProjects(principal.userId);
    const data = await deps.dashboard(principal.userId, {
      days: parseDays(params.get('days')),
      projectIds: selected ? [selected] : [...accessible.map((project) => project.project_id), SHARED_PROJECT_ID],
      userId: principal.userId,
      selectedProject: selected ?? undefined,
    });
    return {
      ...data,
      selected_project: selected,
      accessible_projects: accessible.map(({ project_id, role }) => ({ project_id, role })),
    };
  });
}
