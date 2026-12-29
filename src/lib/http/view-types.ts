import type { ProjectSummary } from '@/lib/memory/port';
import type { Memory, MemorySummary, MemoryType } from '@/lib/memory/types';
import type { DashboardData } from '@/lib/telemetry/dashboard';

// 読み取りAPI(`view-handlers.ts`)の応答型。SPAとhandlerが共有するので、型だけを置く。
// `GET /api/views/projects/:id/graph`は`KgGraphData`(`@/lib/graph/builder`)をそのまま返す。

/** `GET /api/auth/me` */
export interface MeResponse { user_id: string; can_manage_shared: boolean }
/** `GET /api/views/projects` */
export interface ProjectsViewResponse { projects: ProjectSummary[] }
/** `GET /api/views/projects/:id`。`counts`はactiveな記憶だけを数える。 */
export interface ProjectViewResponse { project_id: string; counts: Record<MemoryType, number> }
/**
 * `GET /api/views/projects/:id/memories`。`superseded_by`は、置き換え済みの記憶の名前から置き換え先の名前を引く。
 * `constructor`も有効な記憶名なので、引く前に`Object.hasOwn`でkeyの有無を確かめる。
 */
export interface MemoriesViewResponse { memories: MemorySummary[]; superseded_by: Record<string, string> }
/** `GET /api/views/projects/:id/memories/:name` */
export interface MemoryViewResponse { memory: Memory; superseded_by: string | null }
/** `GET /api/views/search` */
export interface SearchViewResponse { results: Array<{ project_id: string; memory: MemorySummary }> }
/** 本人がmemberのprojectと、そのrole。 */
export interface AccessibleProject { project_id: string; role: 'owner' | 'member' }
/** `GET /api/views/dashboard`。`selected_project`は絞り込み中のproject(なければnull)。 */
export type DashboardViewResponse = DashboardData & { selected_project: string | null; accessible_projects: AccessibleProject[] };
