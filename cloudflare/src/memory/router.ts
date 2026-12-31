import { AuthorizationError } from '@/lib/auth/access-core';
import type { ProjectRecord } from '@/lib/auth/sql-store';
import type { CurationStore } from '@/lib/curation/store';
import type { MaintenanceStore } from '@/lib/maintenance/store';
import type { MemoryServicePort, ProjectSummary } from '@/lib/memory/port';
import { MemoryConflictError, MemoryNotFoundError } from '@/lib/memory/types';
import { EmbeddingError, truncateText, type Embedder, type QueryVector } from '@/lib/search/embedder';
import { assertProjectId, SHARED_PROJECT_ID } from '@/lib/slug';

import type { Env } from '../env';
import type { ProjectStore } from '../project-store';
import { createEmbedder } from '../search/workers-ai-embedder';
import type { D1AuthStore } from '../storage/d1-auth-store';
import { PORT_METHOD_ACCESS, projectIdFor, type PortMethod } from './methods';
import { createCurationStoreProxy, createMaintenanceStoreProxy } from './proxies';

type Port = MemoryServicePort;
type Result<M extends PortMethod> = Awaited<ReturnType<Port[M]>>;
type ProjectStub = DurableObjectStub<ProjectStore>;

const MAX_QUERY_CHARS = 1000;
/** これを過ぎたら、語の検索だけで答える。 */
const QUERY_TIMEOUT_MS = 1500;

/** DO RPCを越えた例外はmessageとnameだけが届くため、呼び出し側が`instanceof`で見るclassをnameで戻す。 */
const RESTORABLE_ERRORS: Record<string, { type: abstract new (...args: never[]) => Error; create: (message: string) => Error }> = {
  AuthorizationError: { type: AuthorizationError, create: (message) => new AuthorizationError(message) },
  MemoryConflictError: { type: MemoryConflictError, create: (message) => Object.assign(new MemoryConflictError(''), { message }) },
  MemoryNotFoundError: { type: MemoryNotFoundError, create: (message) => Object.assign(new MemoryNotFoundError(''), { message }) },
};

export function restoreRpcError(error: unknown): unknown {
  if (!(error instanceof Error) || !Object.hasOwn(RESTORABLE_ERRORS, error.name)) return error;
  const { name, message } = error;
  const restorable = RESTORABLE_ERRORS[name]!;
  return error instanceof restorable.type ? error : restorable.create(message);
}

function isProjectNotFound(error: unknown, projectId: string): boolean {
  return error instanceof Error && error.message === `project not found: ${projectId}`;
}

function byRecentUpdate(left: ProjectSummary, right: ProjectSummary): number {
  // CloudMemoryService.listProjects(`ORDER BY updated_at DESC, id ASC`)と同じく、記憶のないprojectは後ろへ置く。
  if (left.updated_at !== right.updated_at) {
    if (left.updated_at === null) return 1;
    if (right.updated_at === null) return -1;
    return left.updated_at < right.updated_at ? 1 : -1;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Workerの`MemoryServicePort`。project単位のmethodを`idFromName(project_id)`の`ProjectStore` DOへ転送する。
 * 1つのDOは自分のprojectのmetadataしか持たないため、複数projectにまたがる`listProjects`と引数なしの`reindex`は
 * ここでD1のproject一覧からprojectごとに呼び分ける。
 * requestごとに作る(`grantsSharedWrite`はrequestの認証結果で、D1のproject確認もrequestの間だけcacheする)。
 */
export class DoMemoryRouter implements MemoryServicePort {
  readonly maintenanceStore: MaintenanceStore;
  readonly curationStore: CurationStore;
  private readonly grantsSharedWrite: boolean;
  private readonly projects = new Map<string, Promise<ProjectRecord | null>>();
  private readonly embedder: Embedder | null;
  private readonly queryVectors = new Map<string, Promise<QueryVector | undefined>>();

  constructor(
    private readonly env: Env,
    private readonly authStore: D1AuthStore,
    options: { grantsSharedWrite: boolean; embedder?: Embedder | null },
  ) {
    this.grantsSharedWrite = options.grantsSharedWrite;
    this.embedder = options.embedder === undefined ? createEmbedder(env) : options.embedder;
    this.maintenanceStore = createMaintenanceStoreProxy((projectId, method, args) =>
      this.withProject(projectId, (stub, id) => stub.maintenance(id, method, args)));
    this.curationStore = createCurationStoreProxy(async (method, args) => {
      try {
        return await this.stub(SHARED_PROJECT_ID).curation(method, args);
      } catch (error) {
        throw restoreRpcError(error);
      }
    });
  }

  saveAsync(...args: Parameters<Port['saveAsync']>) { return this.forward('saveAsync', args); }
  updateAsync(...args: Parameters<Port['updateAsync']>) { return this.forward('updateAsync', args); }
  forgetAsync(...args: Parameters<Port['forgetAsync']>) { return this.forward('forgetAsync', args); }
  linkMemoriesAsync(...args: Parameters<Port['linkMemoriesAsync']>) { return this.forward('linkMemoriesAsync', args); }
  get(...args: Parameters<Port['get']>) { return this.forward('get', args); }
  listSummaries(...args: Parameters<Port['listSummaries']>) { return this.forward('listSummaries', args); }
  searchAssociative(...args: Parameters<Port['searchAssociative']>) { return this.search('searchAssociative', args); }
  searchByTagSummaries(...args: Parameters<Port['searchByTagSummaries']>) { return this.forward('searchByTagSummaries', args); }
  findRelated(...args: Parameters<Port['findRelated']>) { return this.forward('findRelated', args); }
  searchSummaries(...args: Parameters<Port['searchSummaries']>) { return this.search('searchSummaries', args); }
  countByType(...args: Parameters<Port['countByType']>) { return this.forward('countByType', args); }
  readKgGraph(...args: Parameters<Port['readKgGraph']>) { return this.forward('readKgGraph', args); }
  supersededByMap(...args: Parameters<Port['supersededByMap']>) { return this.forward('supersededByMap', args); }
  applyMutationAsync(...args: Parameters<Port['applyMutationAsync']>) { return this.forward('applyMutationAsync', args); }
  listMaintenanceMemories(...args: Parameters<Port['listMaintenanceMemories']>) { return this.forward('listMaintenanceMemories', args); }
  listCurationMemories(...args: Parameters<Port['listCurationMemories']>) { return this.forward('listCurationMemories', args); }
  listArchivedMaintenanceMemories(...args: Parameters<Port['listArchivedMaintenanceMemories']>) {
    return this.forward('listArchivedMaintenanceMemories', args);
  }
  getMaintenanceMemory(...args: Parameters<Port['getMaintenanceMemory']>) { return this.forward('getMaintenanceMemory', args); }
  maintenanceNameExists(...args: Parameters<Port['maintenanceNameExists']>) { return this.forward('maintenanceNameExists', args); }
  listRevisionsAsync(...args: Parameters<Port['listRevisionsAsync']>) { return this.forward('listRevisionsAsync', args); }

  /** 引数なしでは、D1の全projectと`__shared__`を順に作り直す。`__shared__`を含むので`grantsSharedWrite`を要する。 */
  async reindex(projectId?: string): Promise<void> {
    if (projectId !== undefined) return this.forward('reindex', [projectId]);
    this.assertSharedWrite('reindex');
    for (const id of [...(await this.listD1Projects()).map((project) => project.project_id), SHARED_PROJECT_ID]) {
      await this.forward('reindex', [id]);
    }
  }

  /**
   * D1の`projects`と各DOの`stats`から組み立て、`__shared__`を`shared: true`で加える。
   * `only`があれば、D1の一覧を読まずにそのIDだけを組み立てる(D1にないIDは他のmethodと同じく拒否する)。
   */
  async listProjects(options: { only?: readonly string[] } = {}): Promise<ProjectSummary[]> {
    const ids = options.only
      ? [...new Set(options.only)]
      : [...(await this.listD1Projects()).map((project) => project.project_id), SHARED_PROJECT_ID];
    const summaries = await Promise.all(ids.map(async (id) => {
      const stats = await this.withProject(id, (stub, projectId) => stub.stats(projectId));
      return { id, count: stats.count, updated_at: stats.updated_at, shared: id === SHARED_PROJECT_ID };
    }));
    return summaries.sort(byRecentUpdate);
  }

  /** 質問のベクトルを加えて転送する。呼び出し側が渡した`queryVector`は使わない。 */
  private async search<M extends 'searchAssociative' | 'searchSummaries'>(method: M, args: Parameters<Port[M]>): Promise<Result<M>> {
    const [projectIdInput, query, options] = args;
    const projectId = assertProjectId(projectIdInput);
    // 存在しないprojectへの検索では、質問を外へ送らない。
    if (projectId !== SHARED_PROJECT_ID) await this.d1Project(projectId);
    return this.forward(method, [projectId, query, { ...options, queryVector: await this.queryVector(query) }]);
  }

  /** 質問をベクトルにする。同じrequestで複数のprojectを検索しても1回だけ行い、失敗したらundefinedを返す。 */
  private queryVector(query: string): Promise<QueryVector | undefined> {
    const embedder = this.embedder;
    if (!embedder || !/[\p{L}\p{N}]/u.test(query)) return Promise.resolve(undefined);
    let pending = this.queryVectors.get(query);
    if (!pending) {
      pending = embedder.embed([truncateText(query, MAX_QUERY_CHARS)], { timeoutMs: QUERY_TIMEOUT_MS }).then(
        ([vector]) => (vector ? { model: embedder.model, vector } : undefined),
        (error: unknown) => {
          const name = error instanceof EmbeddingError ? error.reason : error instanceof Error ? error.name : 'unknown error';
          console.error('search: query embedding failed', { error: name });
          return undefined;
        },
      );
      this.queryVectors.set(query, pending);
    }
    return pending;
  }

  private async forward<M extends PortMethod>(method: M, args: unknown[]): Promise<Result<M>> {
    const projectId = projectIdFor(method, args);
    if (projectId === SHARED_PROJECT_ID) this.assertSharedWrite(method);
    const options = { grantsSharedWrite: this.grantsSharedWrite };
    // `invoke`は`Promise<unknown>`を返すため、RPCの型ではstub側が`never`になる。DOは同名methodの結果を返すので、その型へ戻す。
    return await this.withProject(projectId, (stub, id) => stub.invoke(id, method, args, options)) as Result<M>;
  }

  private assertSharedWrite(method: PortMethod): void {
    if (PORT_METHOD_ACCESS[method] === 'write' && !this.grantsSharedWrite) throw new AuthorizationError('shared scope is read-only');
  }

  /**
   * D1にあるproject(と`__shared__`)だけをDOへ転送する。DOにmetadataがまだなければ(作成途中の失敗・import途中)、
   * D1のownerで`ensureProject`して1回だけ再試行する。D1の`created_at`も渡し、削除済みのprojectを作り直さない。
   */
  private async withProject<T>(projectIdInput: string, run: (stub: ProjectStub, projectId: string) => Promise<T>): Promise<T> {
    const projectId = assertProjectId(projectIdInput);
    const record = projectId === SHARED_PROJECT_ID ? null : await this.d1Project(projectId);
    const stub = this.stub(projectId);
    try {
      return await run(stub, projectId);
    } catch (error) {
      if (record === null || !isProjectNotFound(error, projectId)) throw restoreRpcError(error);
    }
    try {
      await stub.ensureProject(projectId, record.owner_user_id, record.created_at);
      return await run(stub, projectId);
    } catch (error) {
      throw restoreRpcError(error);
    }
  }

  private d1Project(projectId: string): Promise<ProjectRecord> {
    let pending = this.projects.get(projectId);
    if (!pending) {
      pending = this.authStore.getProject(projectId);
      this.projects.set(projectId, pending);
      // D1の一時的な失敗はcacheせず、同じrequestの次の呼び出しで読み直す。
      pending.catch(() => this.projects.delete(projectId));
    }
    return pending.then((record) => {
      if (!record) throw new AuthorizationError();
      return record;
    });
  }

  private async listD1Projects(): Promise<ProjectRecord[]> {
    const records = await this.authStore.rawQuery<ProjectRecord>(
      'SELECT project_id, owner_user_id, created_at, updated_at FROM projects ORDER BY project_id',
    );
    for (const record of records) this.projects.set(record.project_id, Promise.resolve(record));
    return records;
  }

  private stub(projectId: string): ProjectStub {
    return this.env.PROJECT_STORE.get(this.env.PROJECT_STORE.idFromName(projectId));
  }
}
