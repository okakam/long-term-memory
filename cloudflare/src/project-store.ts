import { DurableObject } from 'cloudflare:workers';

import { migrateIndexStore } from '@/lib/db/migrate-core';
import { CloudMemoryService } from '@/lib/memory/cloud-service';
import { KeyedMutex } from '@/lib/memory/mutex';
import type { Memory, MemorySearchResult, SaveInput } from '@/lib/memory/types';
import { assertProjectId } from '@/lib/slug';
import { FirestoreMetadataStore } from '@/lib/storage/firestore-metadata';
// src/lib/db/schema.sqlをText moduleとして読む(wrangler.jsoncのrules)。
import indexSchemaSql from '../../src/lib/db/schema.sql';

import type { Env } from './env';
import { DoDocumentGateway } from './storage/do-document-gateway';
import { DoSqlIndexStore } from './storage/do-sql-index';
import { R2MarkdownStore } from './storage/r2-markdown';

const PROJECT_ID_KEY = 'project_id';

/**
 * projectごとに1つのDurable Object(`idFromName(project_id)`、設計書5.3)。
 * 記憶metadataの正本は文書gateway(`ltm_documents`)、検索indexは`src/lib/db/schema.sql`のtableで、
 * どちらも同じDO SQLiteに置く。本文はR2に置く。
 * 認可はWorkerが行い、DOは呼び出し元を信頼する(設計書5.1)。ただしproject IDの取り違えは拒否する。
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

  async save(projectId: string, input: SaveInput): Promise<Memory> {
    const bound = await this.bind(projectId);
    return bound.service.save(bound.projectId, input);
  }

  async get(projectId: string, idOrName: string): Promise<Memory> {
    const bound = await this.bind(projectId);
    return bound.service.get(bound.projectId, idOrName);
  }

  async search(projectId: string, query: string): Promise<MemorySearchResult[]> {
    const bound = await this.bind(projectId);
    return bound.service.searchFulltext(bound.projectId, query);
  }

  async reindex(projectId: string): Promise<void> {
    const bound = await this.bind(projectId);
    await bound.service.reindex(bound.projectId);
  }
}
