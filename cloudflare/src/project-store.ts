import { DurableObject } from 'cloudflare:workers';

import { AuthorizationError } from '@/lib/auth/access-core';
import { migrateIndexStore } from '@/lib/db/migrate-core';
import { CloudMemoryService } from '@/lib/memory/cloud-service';
import { KeyedMutex } from '@/lib/memory/mutex';
import type { Embedder } from '@/lib/search/embedder';
import { EmbeddingIndexer, type EmbeddingState } from '@/lib/search/embedding-indexer';
import { assertProjectId, SHARED_PROJECT_ID } from '@/lib/slug';
import { FirestoreMetadataStore } from '@/lib/storage/firestore-metadata';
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
import { createEmbedder } from './search/workers-ai-embedder';
import { DoDocumentGateway } from './storage/do-document-gateway';
import { DoSqlIndexStore } from './storage/do-sql-index';
import { R2MarkdownStore } from './storage/r2-markdown';

const PROJECT_ID_KEY = 'project_id';
/** 削除の印。値は、消したprojectのD1の`created_at`。同じ名前で作り直すまで書き込みを拒否する。 */
const DELETED_PROJECT_KEY = 'deleted_project';
/** 作り直したprojectのD1の`created_at`。これより前のprojectへの、遅れた削除を無視するために使う。 */
const RECREATED_PROJECT_KEY = 'recreated_project';
const EMBEDDING_STATE_KEY = 'embedding_state';
/** 書き込みからベクトルを作り始めるまでの時間。続けて届いた書き込みを1回にまとめる。 */
const EMBEDDING_DELAY_MS = 5_000;
const EMBEDDING_ERROR_RETRY_MS = 60 * 60_000;
/** ベクトルのない既存の記憶を見つけるきっかけにする読み取り。 */
const SEARCH_METHODS: ReadonlySet<PortMethod> = new Set<PortMethod>(['searchAssociative', 'searchSummaries']);

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown error');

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
  private gateway: DoDocumentGateway;
  private metadata: FirestoreMetadataStore;
  private readonly mutex = new KeyedMutex();
  private service: CloudMemoryService | null = null;
  /** 実行中の呼び出し。`destroy`は、これがなくなってから保存内容を消す。 */
  private readonly active = new Set<Promise<unknown>>();
  /** 意味検索のembedder。nullなら新しいベクトルを作らず、不要になった行を消すだけにする。 */
  embedder: Embedder | null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.index = new DoSqlIndexStore(ctx.storage);
    this.gateway = new DoDocumentGateway(ctx.storage);
    this.metadata = new FirestoreMetadataStore(this.gateway);
    this.embedder = createEmbedder(env);
    void ctx.blockConcurrencyWhile(() => migrateIndexStore(this.index, indexSchemaSql));
  }

  /** `destroy`が終了を待てるよう、最初の`await`より前に登録してから実行する。 */
  private track<T>(run: () => Promise<T>): Promise<T> {
    const call = run();
    const settled = call.then(() => undefined, () => undefined).finally(() => this.active.delete(settled));
    this.active.add(settled);
    return call;
  }

  private async assertNotDeleted(projectId: string): Promise<void> {
    // `DoMemoryRouter`はこのmessageで`ensureProject`を呼び、作り直したprojectかを`created_at`で確かめる。
    if (await this.ctx.storage.get(DELETED_PROJECT_KEY) !== undefined) throw new Error(`project not found: ${projectId}`);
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
      this.markdown(projectId),
      this.metadata,
      this.mutex,
      '',
      false,
    );
    return { projectId, service: this.service };
  }

  private markdown(projectId: string): R2MarkdownStore {
    return new R2MarkdownStore(this.env.MARKDOWN, { projectId });
  }

  private indexer(projectId: string): EmbeddingIndexer {
    const markdown = this.markdown(projectId);
    return new EmbeddingIndexer({
      store: this.index,
      read: (key) => markdown.readIfExists(key),
      loadState: () => this.ctx.storage.get<EmbeddingState>(EMBEDDING_STATE_KEY),
      saveState: (state) => this.ctx.storage.put(EMBEDDING_STATE_KEY, state),
      embedder: this.embedder,
      now: () => Date.now(),
      log: (entry) => console.error('embedding: failed', entry),
    });
  }

  /** `at`(ms)までにalarmを動かす。既にもっと早い予約があれば変えない。 */
  private async schedule(at: number): Promise<void> {
    const planned = await this.ctx.storage.getAlarm();
    if (planned === null || planned > at) await this.ctx.storage.setAlarm(at);
  }

  /** 呼び出しの後に、必要ならベクトル作成を予約する。失敗しても、済んだ呼び出しの結果は変えない。 */
  private async scheduleEmbedding(projectId: string, method: PortMethod): Promise<void> {
    try {
      if (PORT_METHOD_ACCESS[method] === 'write'
        || (SEARCH_METHODS.has(method) && await this.indexer(projectId).hasWork(projectId))) {
        await this.schedule(Date.now() + EMBEDDING_DELAY_MS);
      }
    } catch (error) {
      console.error('embedding: schedule failed', { error: errorName(error) });
    }
  }

  /** ベクトルを1回分作る。例外を投げるとCloudflareが短い間隔でやり直すので、自分で1時間後に予約する。 */
  override alarm(): Promise<void> {
    return this.track(() => this.runAlarm());
  }

  private async runAlarm(): Promise<void> {
    try {
      const projectId = await this.ctx.storage.get<string>(PROJECT_ID_KEY);
      if (projectId === undefined) return;
      const next = await this.indexer(projectId).run(projectId);
      if (next !== null) await this.schedule(next);
    } catch (error) {
      console.error('embedding: alarm failed', { error: errorName(error) });
      await this.schedule(Date.now() + EMBEDDING_ERROR_RETRY_MS);
    }
  }

  /**
   * projectのmetadata文書を作る(既にあれば何もしない)。D1のproject作成と同時に呼ぶ。
   * `createdAt`はD1の`created_at`。削除の印より新しくないか、印があるのに渡されなければ、削除前の要求とみなして拒否する。
   */
  ensureProject(projectId: string, ownerUserId: string, createdAt?: string): Promise<void> {
    return this.track(() => this.createMetadata(projectId, ownerUserId, createdAt));
  }

  private async createMetadata(projectIdInput: string, ownerUserId: string, createdAt?: string): Promise<void> {
    const { projectId } = await this.bind(projectIdInput);
    // CloudMemoryServiceと同じproject単位のlockで、確認と作成の間に別の要求が入らないようにする。
    await this.mutex.run(projectId, async () => {
      const deleted = await this.ctx.storage.get<string>(DELETED_PROJECT_KEY);
      if (deleted !== undefined) {
        if (createdAt === undefined || createdAt <= deleted) throw new AuthorizationError();
        // 2つの書き込みは、間に`await`がないので一緒に確定する。
        void this.ctx.storage.delete(DELETED_PROJECT_KEY);
        await this.ctx.storage.put(RECREATED_PROJECT_KEY, createdAt);
      }
      if (await this.metadata.getProject(projectId)) return;
      await this.metadata.createProject(projectId, ownerUserId);
    });
  }

  /**
   * projectの保存内容(このDOのstorageとR2の本文)をすべて消す。D1の行は、成功したあとで呼び出し側が消す。
   * 何度呼んでもよい。削除の印を残し、認可済みの遅れた書き込みがprojectを作り直すのを防ぐ。
   * 削除が重なり、先に終わった削除のあとで同じ名前のprojectが作り直されたら、残りの処理をやめる。
   */
  async destroy(projectIdInput: string, createdAt: string): Promise<void> {
    if (projectIdInput === SHARED_PROJECT_ID) throw new AuthorizationError('shared scope cannot be deleted');
    const { projectId } = await this.bind(projectIdInput);
    const recreated = await this.ctx.storage.get<string>(RECREATED_PROJECT_KEY);
    if (recreated !== undefined && recreated > createdAt) return;
    await this.ctx.storage.put(DELETED_PROJECT_KEY, createdAt);
    const superseded = async () => await this.ctx.storage.get(DELETED_PROJECT_KEY) !== createdAt;
    while (this.active.size > 0) await Promise.all(this.active);
    await this.ctx.blockConcurrencyWhile(async () => {
      if (await superseded()) return;
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.put({ [PROJECT_ID_KEY]: projectId, [DELETED_PROJECT_KEY]: createdAt });
      // `deleteAll`は表も消すので、constructorと同じ手順で作り直す。
      this.gateway = new DoDocumentGateway(this.ctx.storage);
      this.metadata = new FirestoreMetadataStore(this.gateway);
      this.service = null;
      await migrateIndexStore(this.index, indexSchemaSql);
    });
    // 消したkeyは次の一覧に出ないので、cursorを使わず毎回先頭から読む。
    for (;;) {
      const { objects } = await this.env.MARKDOWN.list({ prefix: `${projectId}/` });
      if (objects.length === 0 || await superseded()) return;
      await this.env.MARKDOWN.delete(objects.map((object) => object.key));
    }
  }

  /** `MemoryServicePort`のproject単位methodを、このDOの`CloudMemoryService`で実行する。 */
  invoke(projectId: string, method: PortMethod, args: unknown[], options: { grantsSharedWrite: boolean }): Promise<unknown> {
    return this.track(() => this.runPortMethod(projectId, method, args, options));
  }

  private async runPortMethod(projectIdInput: string, method: PortMethod, args: unknown[], options: { grantsSharedWrite: boolean }): Promise<unknown> {
    if (!isPortMethod(method)) throw new Error(`unsupported memory method: ${String(method)}`);
    if (!Array.isArray(args)) throw new Error('memory method arguments must be an array');
    const projectId = assertProjectId(projectIdInput);
    if (projectIdFor(method, args) !== projectId) throw new Error('project store id mismatch');
    if (projectId === SHARED_PROJECT_ID && PORT_METHOD_ACCESS[method] === 'write' && options?.grantsSharedWrite !== true) {
      throw new AuthorizationError('shared scope is read-only');
    }
    const { service } = await this.bind(projectId);
    if (PORT_METHOD_ACCESS[method] === 'write') await this.assertNotDeleted(projectId);
    const result = await (service[method] as (...input: unknown[]) => unknown).apply(service, args);
    await this.scheduleEmbedding(projectId, method);
    return result;
  }

  /** `MaintenanceStore`のmethodを実行する。`__shared__`の設定・観測は読み取りだけを許す。 */
  maintenance(projectId: string, method: MaintenanceMethod, args: unknown[]): Promise<unknown> {
    return this.track(() => this.runMaintenanceMethod(projectId, method, args));
  }

  private async runMaintenanceMethod(projectIdInput: string, method: MaintenanceMethod, args: unknown[]): Promise<unknown> {
    if (!isMaintenanceMethod(method)) throw new Error(`unsupported maintenance method: ${String(method)}`);
    if (!Array.isArray(args)) throw new Error('maintenance method arguments must be an array');
    const projectId = assertProjectId(projectIdInput);
    if (assertProjectId(args[0]) !== projectId) throw new Error('project store id mismatch');
    if (projectId === SHARED_PROJECT_ID && MAINTENANCE_METHOD_ACCESS[method] === 'write') {
      throw new AuthorizationError('shared scope is read-only');
    }
    const store = (await this.bind(projectId)).service.maintenanceStore;
    if (MAINTENANCE_METHOD_ACCESS[method] === 'write') await this.assertNotDeleted(projectId);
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
   * どちらか一方だけが参照するkeyも残す。一度もprojectに結び付いていないDOは、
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
}
