import type { CurationStore } from '@/lib/curation/store';
import type { CurationMemoryCursor, CurationSourcePage, CurationWindow } from '@/lib/curation/types';
import type { KgGraphData } from '@/lib/graph/builder';
import type {
  MaintenanceMemoryPage,
  MaintenanceMemoryRecord,
  MaintenanceStore,
  MemoryRevision,
  MutationRequest,
  MutationResult,
} from '@/lib/maintenance/store';
import type {
  Memory,
  MemorySearchResult,
  MemorySummary,
  MemoryType,
  SaveInput,
  UpdateInput,
} from '@/lib/memory/types';
import type { QueryVector } from '@/lib/search/embedder';

/** 同期の実装(testのstub等)も非同期の実装も満たせるよう、呼び出し側は常に`await`する。 */
type Awaitable<T> = T | Promise<T>;

export interface MemorySearchOptions {
  type?: Memory['type'];
  tags?: string[];
  limit?: number;
  queryEntities?: string[];
  /** 質問のベクトル。`DoMemoryRouter`だけが入れる(MCPやweb APIの入力からは渡さない)。 */
  queryVector?: QueryVector;
}

export type ProjectSummary = { id: string; count: number; updated_at: string | null; shared: boolean };

/**
 * Workers-safe: MCP tools・`MaintenanceServiceCore`・`CurationService`・shared復元・
 * maintenance系route handler・画面の読み取りが使う記憶serviceのmethodだけを列挙する。
 * 引数型は`CloudMemoryService`の現行signatureを写す。`MemoryService`(local)と
 * `CloudMemoryService`は構造的にこれを満たし、Workerでは`DoMemoryRouter`が実装する。
 */
export interface MemoryServicePort {
  readonly maintenanceStore: MaintenanceStore;
  readonly curationStore: CurationStore;

  // MCP tools
  saveAsync(projectId: string, input: SaveInput): Promise<Memory>;
  updateAsync(projectId: string, idOrName: string, patch: UpdateInput): Promise<Memory>;
  forgetAsync(projectId: string, idOrName: string, reason?: string): Promise<void>;
  linkMemoriesAsync(projectId: string, src: string, dstName: string): Promise<Memory>;
  get(projectId: string, idOrName: string): Awaitable<Memory>;
  listSummaries(projectId: string, options?: { type?: Memory['type']; limit?: number }): Awaitable<MemorySummary[]>;
  searchAssociative(projectId: string, query: string, options?: MemorySearchOptions): Awaitable<MemorySearchResult[]>;
  searchByTagSummaries(projectId: string, tags: string[], match?: 'any' | 'all'): Awaitable<MemorySummary[]>;
  findRelated(projectId: string, idOrName: string, depth?: number): Awaitable<{ nodes: Memory[]; truncated: boolean }>;
  supersededByMap(projectId: string): Awaitable<Map<string, string>>;
  /** `only`があれば、そのIDのprojectだけを返す。 */
  listProjects(options?: { only?: readonly string[] }): Awaitable<ProjectSummary[]>;
  reindex(projectId?: string): Awaitable<void>;

  // 画面の読み取り。件数や一覧の表示で本文(WorkerではR2)を読まないように、indexだけで返す。
  searchSummaries(projectId: string, query: string, options?: Pick<MemorySearchOptions, 'limit' | 'queryVector'>): Awaitable<MemorySummary[]>;
  countByType(projectId: string): Awaitable<Record<MemoryType, number>>;
  readKgGraph(projectId: string): Awaitable<KgGraphData>;

  // maintenance・curation・shared復元・maintenance履歴
  applyMutationAsync(request: MutationRequest): Promise<MutationResult>;
  listMaintenanceMemories(projectId: string, after?: string, limit?: number): Promise<MaintenanceMemoryPage>;
  listCurationMemories(
    projectId: string,
    window: Pick<CurationWindow, 'from' | 'to'>,
    after: CurationMemoryCursor | null,
    limit?: number,
  ): Promise<CurationSourcePage>;
  listArchivedMaintenanceMemories(projectId: string, after?: string, limit?: number): Promise<MaintenanceMemoryPage>;
  getMaintenanceMemory(projectId: string, memoryId: string): Promise<MaintenanceMemoryRecord | null>;
  maintenanceNameExists(projectId: string, name: string): Promise<boolean>;
  listRevisionsAsync(projectId: string, memoryId: string): Promise<MemoryRevision[]>;
}
