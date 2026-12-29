import type { CurationStore } from '@/lib/curation/store';
import type { MaintenanceStore } from '@/lib/maintenance/store';
import type { MemoryServicePort } from '@/lib/memory/port';
import { assertProjectId } from '@/lib/slug';

// DO RPCの両側(`DoMemoryRouter`と`ProjectStore`)が同じ表で転送先と書き込みgateを決める。
// 表にない名前はどちらの側でも拒否する。prototype上の名前(`constructor`等)を通さないよう`Object.hasOwn`で引く。

type Access = 'read' | 'write';

/** `MemoryServicePort`のうち、1つのprojectのDOへ転送するmethod。`listProjects`はrouterがD1とDOの`stats`から組み立てる。 */
export type PortMethod = Exclude<keyof MemoryServicePort, 'maintenanceStore' | 'curationStore' | 'listProjects'>;

/**
 * 各methodの引数のうちproject IDの位置。ほとんどは`args[0]`で、`applyMutationAsync`だけが`args[0].project_id`。
 * `reindex`は引数ありのときだけ転送する(引数なしはrouterがprojectごとに分けて呼ぶ)。
 */
export const PROJECT_ARG: Record<PortMethod, (args: readonly unknown[]) => unknown> = {
  saveAsync: (args) => args[0],
  updateAsync: (args) => args[0],
  forgetAsync: (args) => args[0],
  linkMemoriesAsync: (args) => args[0],
  get: (args) => args[0],
  listSummaries: (args) => args[0],
  searchAssociative: (args) => args[0],
  searchByTagSummaries: (args) => args[0],
  searchSummaries: (args) => args[0],
  countByType: (args) => args[0],
  readKgGraph: (args) => args[0],
  findRelated: (args) => args[0],
  supersededByMap: (args) => args[0],
  reindex: (args) => args[0],
  applyMutationAsync: (args) => {
    const request = args[0];
    return typeof request === 'object' && request !== null ? (request as { project_id?: unknown }).project_id : undefined;
  },
  listMaintenanceMemories: (args) => args[0],
  listCurationMemories: (args) => args[0],
  listArchivedMaintenanceMemories: (args) => args[0],
  getMaintenanceMemory: (args) => args[0],
  maintenanceNameExists: (args) => args[0],
  listRevisionsAsync: (args) => args[0],
};

/**
 * `__shared__`で`grantsSharedWrite`を要するmethod(write)。MCPのtool別権限で`write`/`maintain`に当たるものと、
 * 共有昇格・shared復元が使う`applyMutationAsync`を含める。`reindex`は`maintain`なのでwriteとする。
 */
export const PORT_METHOD_ACCESS: Record<PortMethod, Access> = {
  saveAsync: 'write',
  updateAsync: 'write',
  forgetAsync: 'write',
  linkMemoriesAsync: 'write',
  reindex: 'write',
  applyMutationAsync: 'write',
  get: 'read',
  listSummaries: 'read',
  searchAssociative: 'read',
  searchByTagSummaries: 'read',
  searchSummaries: 'read',
  countByType: 'read',
  readKgGraph: 'read',
  findRelated: 'read',
  supersededByMap: 'read',
  listMaintenanceMemories: 'read',
  listCurationMemories: 'read',
  listArchivedMaintenanceMemories: 'read',
  getMaintenanceMemory: 'read',
  maintenanceNameExists: 'read',
  listRevisionsAsync: 'read',
};

export function isPortMethod(method: unknown): method is PortMethod {
  return typeof method === 'string' && Object.hasOwn(PROJECT_ARG, method);
}

/** methodの引数から転送先のproject IDを取り出して検証する。表にないmethodは拒否する。 */
export function projectIdFor(method: PortMethod, args: readonly unknown[]): string {
  if (!isPortMethod(method)) throw new Error(`unsupported memory method: ${String(method)}`);
  return assertProjectId(PROJECT_ARG[method](args));
}

export type MaintenanceMethod = Exclude<keyof MaintenanceStore, 'commitMutation' | 'writeRevisionBody' | 'deleteRevisions'>;

/**
 * routerの`maintenanceStore`からproject DOへ転送するmethod。どれもproject IDは`args[0]`。
 * `commitMutation`(関数引数を取る)・`writeRevisionBody`・`deleteRevisions`は`applyMutationAsync`の内部手順なので、
 * DO RPCでは受けない。
 */
export const MAINTENANCE_METHOD_ACCESS: Record<MaintenanceMethod, Access> = {
  getSettings: 'read',
  saveSettings: 'write',
  listEvents: 'read',
  listRevisions: 'read',
  getLinkObservation: 'read',
  observeLinkIfAbsent: 'write',
  clearLinkObservation: 'write',
  readRevision: 'read',
  checkOperation: 'read',
};

export function isMaintenanceMethod(method: unknown): method is MaintenanceMethod {
  return typeof method === 'string' && Object.hasOwn(MAINTENANCE_METHOD_ACCESS, method);
}

export type CurationMethod = keyof CurationStore;

/**
 * routerの`curationStore`から`__shared__` DOへ転送するmethod。curationの実行状態(run・page・deferred・復元要求)は
 * `__shared__` DOに置く。`curation_snapshot`はsource projectのreadだけで実行状態を書くため、ここには
 * `grantsSharedWrite`のgateを掛けない(呼び出し側のtoolがproject権限を確認する)。
 */
export const CURATION_METHODS: Record<CurationMethod, true> = {
  begin: true,
  getRun: true,
  getCursor: true,
  listDeferred: true,
  saveDeferred: true,
  deleteDeferred: true,
  createRestoreRequest: true,
  getRestoreRequest: true,
  listRestoreRequests: true,
  completeRestoreRequest: true,
  getPage: true,
  savePage: true,
  recordOutcomes: true,
  complete: true,
};

export function isCurationMethod(method: unknown): method is CurationMethod {
  return typeof method === 'string' && Object.hasOwn(CURATION_METHODS, method);
}
