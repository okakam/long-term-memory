import { DurableObject } from 'cloudflare:workers';

import { AuthorizationError } from '@/lib/auth/access-core';
import { migrateIndexStore } from '@/lib/db/migrate-core';
import { CloudMemoryService } from '@/lib/memory/cloud-service';
import { KeyedMutex } from '@/lib/memory/mutex';
import { assertProjectId, SHARED_PROJECT_ID } from '@/lib/slug';
import { MAX_DOCUMENTS_PER_PAGE, type MigrationDocument } from '@/lib/migration/format';
import { FirestoreDataError, FirestoreMetadataStore, firestoreProjectPath } from '@/lib/storage/firestore-metadata';
// src/lib/db/schema.sqlをText moduleとして読む(wrangler.jsoncのrules)。
import indexSchemaSql from '../../src/lib/db/schema.sql';

import type { Env } from './env';
import {
  isCurationMethod,
  isMaintenanceMethod,
  isPortMethod,
  MAINTENANCE_METHOD_ACCESS,
  PORT_METHOD_ACCESS,
  projectIdFor,
  type CurationMethod,
  type MaintenanceMethod,
  type PortMethod,
} from './memory/methods';
import { DoDocumentGateway } from './storage/do-document-gateway';
import { DoSqlIndexStore } from './storage/do-sql-index';
import { R2MarkdownStore } from './storage/r2-markdown';

const PROJECT_ID_KEY = 'project_id';

/**
 * projectごとに1つのDurable Object(`idFromName(project_id)`、設計書5.3)。
 * 記憶metadataの正本は文書gateway(`ltm_documents`)、検索indexは`src/lib/db/schema.sql`のtableで、
 * どちらも同じDO SQLiteに置く。本文はR2に置く。
 * 認可はWorkerが行い、DOは呼び出し元を信頼する(設計書5.1)。ただしproject IDの取り違えは拒否し、
 * `__shared__`への書き込みはWorkerが渡した`grantsSharedWrite`がなければDOでも拒否する。
 * 呼び出しは`memory/methods.ts`の表にあるmethodだけを受ける。
 */
export class ProjectStore extends DurableObject<Env> {
  private readonly index: DoSqlIndexStore;
  private readonly gateway: DoDocumentGateway;
  private readonly metadata: FirestoreMetadataStore;
  private readonly mutex = new KeyedMutex();
  private service: CloudMemoryService | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.index = new DoSqlIndexStore(ctx.storage);
    this.gateway = new DoDocumentGateway(ctx.storage);
    this.metadata = new FirestoreMetadataStore(this.gateway);
    void ctx.blockConcurrencyWhile(() => migrateIndexStore(this.index, indexSchemaSql));
  }

  /** 最初に受け取ったproject IDを保存し、以後は別のIDでの呼び出しを拒否する。 */
  private async bind(projectIdInput: string): Promise<{ projectId: string; service: CloudMemoryService }> {
    const projectId = assertProjectId(projectIdInput);
    // 読み取りと記録を1つのtransactionにし、未初期化のDOへ別々のIDが同時に届いても片方だけを受け付ける。
    await this.ctx.storage.transaction(async (txn) => {
      const bound = await txn.get<string>(PROJECT_ID_KEY);
      if (bound === undefined) await txn.put(PROJECT_ID_KEY, projectId);
      else if (bound !== projectId) throw new Error('project store id mismatch');
    });
    this.service ??= new CloudMemoryService(
      Promise.resolve(this.index),
      new R2MarkdownStore(this.env.MARKDOWN, { projectId }),
      this.metadata,
      this.mutex,
      '',
      false,
    );
    return { projectId, service: this.service };
  }

  /** projectのmetadata文書を作る(既にあれば何もしない)。Phase 2ではD1のproject作成と同時に呼ぶ。 */
  async ensureProject(projectIdInput: string, ownerUserId: string): Promise<void> {
    const { projectId } = await this.bind(projectIdInput);
    // CloudMemoryServiceと同じproject単位のlockで、確認と作成の間に別の要求が入らないようにする。
    await this.mutex.run(projectId, async () => {
      if (await this.metadata.getProject(projectId)) return;
      await this.metadata.createProject(projectId, ownerUserId);
    });
  }

  /** `MemoryServicePort`のproject単位methodを、このDOの`CloudMemoryService`で実行する。 */
  async invoke(projectIdInput: string, method: PortMethod, args: unknown[], options: { grantsSharedWrite: boolean }): Promise<unknown> {
    if (!isPortMethod(method)) throw new Error(`unsupported memory method: ${String(method)}`);
    if (!Array.isArray(args)) throw new Error('memory method arguments must be an array');
    const projectId = assertProjectId(projectIdInput);
    if (projectIdFor(method, args) !== projectId) throw new Error('project store id mismatch');
    if (projectId === SHARED_PROJECT_ID && PORT_METHOD_ACCESS[method] === 'write' && options?.grantsSharedWrite !== true) {
      throw new AuthorizationError('shared scope is read-only');
    }
    const { service } = await this.bind(projectId);
    return (service[method] as (...input: unknown[]) => unknown).apply(service, args);
  }

  /** `MaintenanceStore`のmethodを実行する。`__shared__`の設定・観測は読み取りだけを許す。 */
  async maintenance(projectIdInput: string, method: MaintenanceMethod, args: unknown[]): Promise<unknown> {
    if (!isMaintenanceMethod(method)) throw new Error(`unsupported maintenance method: ${String(method)}`);
    if (!Array.isArray(args)) throw new Error('maintenance method arguments must be an array');
    const projectId = assertProjectId(projectIdInput);
    if (assertProjectId(args[0]) !== projectId) throw new Error('project store id mismatch');
    if (projectId === SHARED_PROJECT_ID && MAINTENANCE_METHOD_ACCESS[method] === 'write') {
      throw new AuthorizationError('shared scope is read-only');
    }
    const store = (await this.bind(projectId)).service.maintenanceStore;
    return (store[method] as (...input: unknown[]) => unknown).apply(store, args);
  }

  /** `CurationStore`のmethodを実行する。curationの実行状態は`__shared__` DOだけが持つ。 */
  async curation(method: CurationMethod, args: unknown[]): Promise<unknown> {
    if (!isCurationMethod(method)) throw new Error(`unsupported curation method: ${String(method)}`);
    if (!Array.isArray(args)) throw new Error('curation method arguments must be an array');
    const store = (await this.bind(SHARED_PROJECT_ID)).service.curationStore;
    return (store[method] as (...input: unknown[]) => unknown).apply(store, args);
  }

  /**
   * Cron(`cron.ts`)の孤立object削除用。このprojectのmetadataが参照する本文keyを返す。
   * 文書(記憶・archived済み・name・tombstone・棚卸しrevision)と検索index(記憶・tombstone・revision)の和で、
   * どちらか一方だけが参照するkeyも残す。一度もprojectに結び付いていないDO(移行の取り込み前等)は、
   * 空として扱われてR2のobjectを消されないよう例外にし、このcallでは結び付けない。
   */
  async referencedContentKeys(projectIdInput: string): Promise<string[]> {
    const projectId = assertProjectId(projectIdInput);
    const bound = await this.ctx.storage.get<string>(PROJECT_ID_KEY);
    if (bound === undefined) throw new Error('project store is not initialized');
    if (bound !== projectId) throw new Error('project store id mismatch');
    const keys = new Set(this.gateway.contentKeys());
    const indexed = await this.index.query<{ content_key: string }>(
      'SELECT file_path AS content_key FROM memories UNION SELECT file_path FROM memory_tombstones ' +
      'UNION SELECT content_key FROM memory_revisions',
    );
    for (const row of indexed) keys.add(row.content_key);
    return [...keys].sort();
  }

  /** `listProjects`用の件数と最終更新時刻。`CloudMemoryService.listProjects`と同じくarchived済みも数える。 */
  async stats(projectIdInput: string): Promise<{ count: number; updated_at: string | null }> {
    const { projectId } = await this.bind(projectIdInput);
    const rows = await this.index.query<{ count: number; updated_at: string | null }>(
      'SELECT COUNT(*) AS count, MAX(updated_at) AS updated_at FROM memories WHERE project_id = ?',
      [projectId],
    );
    return { count: Number(rows[0]?.count ?? 0), updated_at: rows[0]?.updated_at ?? null };
  }

  /**
   * データ移行の取り込み。書いた件数を返す。受け付けられない文書(自分のproject以外のpath等)が1件でもあれば、
   * page全体を書かずにnullを返す(例外にすると、messageのpathがWorkerのlogに残る)。
   */
  async importDocuments(projectIdInput: string, documents: MigrationDocument[]): Promise<number | null> {
    const { projectId } = await this.bind(projectIdInput);
    const root = firestoreProjectPath(projectId);
    if (documents.some(({ path }) => path !== root && !path.startsWith(`${root}/`))) return null;
    try {
      await this.gateway.runTransaction(async (transaction) => {
        for (const { path, data } of documents) await transaction.set(path, data);
      });
    } catch (error) {
      if (error instanceof FirestoreDataError) return null;
      throw error;
    }
    return documents.length;
  }

  /** データ移行の照合用。`{ documents, next }`のJSONを返す。読むだけなので、未初期化のDOをprojectに結び付けない。 */
  async exportDocuments(projectIdInput: string, after: string | null): Promise<string> {
    const projectId = assertProjectId(projectIdInput);
    const bound = await this.ctx.storage.get<string>(PROJECT_ID_KEY);
    if (bound !== undefined && bound !== projectId) throw new Error('project store id mismatch');
    const documents = this.gateway.page(after ?? '', MAX_DOCUMENTS_PER_PAGE + 1);
    const page = documents.slice(0, MAX_DOCUMENTS_PER_PAGE);
    return JSON.stringify({ documents: page, next: documents.length > page.length ? page.at(-1)!.path : null });
  }

  /**
   * データ移行の最後に検索indexを作り直し、`indexCounts`の値を返す。
   * `reindex`は本文や項目が合わない記憶を黙って飛ばすので、呼び出し側が2つの数を比べる。
   */
  async rebuildIndex(projectIdInput: string): Promise<{ documents: number; indexed: number }> {
    const { projectId, service } = await this.bind(projectIdInput);
    await service.reindex(projectId);
    return this.indexCounts(projectId);
  }

  /** データ移行の照合用。記憶の文書数と検索indexの件数。読むだけなので、未初期化のDOをprojectに結び付けない。 */
  async indexCounts(projectIdInput: string): Promise<{ documents: number; indexed: number }> {
    const projectId = assertProjectId(projectIdInput);
    const documents = await this.gateway.list(`${firestoreProjectPath(projectId)}/memories`);
    const rows = await this.index.query<{ count: number }>('SELECT COUNT(*) AS count FROM memories WHERE project_id = ?', [projectId]);
    return { documents: documents.length, indexed: Number(rows[0]?.count ?? 0) };
  }
}
