import type { PortMethod } from '../src/memory/methods';

/**
 * `PortMethod`ごとの引数の例。`satisfies Record<PortMethod, …>`で、methodの追加・削除をtest側でも型で検出する。
 * 読み取り系は実際のDOで実行できる値にする。書き込み系はgateの検査にだけ使い、実行させない。
 */
export const PORT_METHOD_SAMPLES = {
  saveAsync: (projectId: string) => [projectId, { name: 'sample', description: '例', type: 'project', body: '例の本文' }],
  updateAsync: (projectId: string) => [projectId, 'sample', { body: '更新した本文' }],
  forgetAsync: (projectId: string) => [projectId, 'sample', 'test'],
  linkMemoriesAsync: (projectId: string) => [projectId, 'sample', 'other'],
  get: (projectId: string) => [projectId, 'missing-memory'],
  listSummaries: (projectId: string) => [projectId, { limit: 5 }],
  searchAssociative: (projectId: string) => [projectId, '長期記憶', { limit: 5 }],
  searchByTagSummaries: (projectId: string) => [projectId, ['sample'], 'any'],
  searchSummaries: (projectId: string) => [projectId, '長期記憶', { limit: 5 }],
  countByType: (projectId: string) => [projectId],
  readKgGraph: (projectId: string) => [projectId],
  findRelated: (projectId: string) => [projectId, 'missing-memory', 1],
  supersededByMap: (projectId: string) => [projectId],
  reindex: (projectId: string) => [projectId],
  applyMutationAsync: (projectId: string) => [{
    operation_id: 'sample-operation',
    project_id: projectId,
    expected_hashes: {},
    action: { type: 'create', input: { name: 'sample', description: '例', type: 'project', body: '例の本文' } },
    reason_code: 'confirmed',
    now: '2026-12-20T00:00:00.000Z',
  }],
  listMaintenanceMemories: (projectId: string) => [projectId, undefined, 5],
  listCurationMemories: (projectId: string) => [projectId, { from: null, to: '2026-12-20T00:00:00.000Z' }, null, 5],
  listArchivedMaintenanceMemories: (projectId: string) => [projectId, undefined, 5],
  getMaintenanceMemory: (projectId: string) => [projectId, 'missing-memory-id'],
  maintenanceNameExists: (projectId: string) => [projectId, 'missing-memory'],
  listRevisionsAsync: (projectId: string) => [projectId, 'missing-memory-id'],
} satisfies Record<PortMethod, (projectId: string) => unknown[]>;

export const PORT_METHODS = Object.keys(PORT_METHOD_SAMPLES).sort() as PortMethod[];

/** 表にないため、routerもDOも拒否しなければならない名前。prototype上の名前や内部methodを含める。 */
export const UNKNOWN_METHOD_NAMES = [
  'searchFulltext', 'listProjects', 'maintenanceStore', 'curationStore', 'rename', 'renameAsync', 'close',
  'reindexUnlocked', 'constructor', 'toString', 'hasOwnProperty', '__proto__',
];

// DO RPCのpromiseを`expect().rejects`へ渡すと未処理rejectionとして報告されるため、then(ok, err)で受ける。
export const rejection = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as Error);
