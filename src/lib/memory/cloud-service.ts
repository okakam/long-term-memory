import { ulid } from 'ulid';

import { KeyedMutex } from '@/lib/memory/mutex';
import { computeHash } from '@/lib/markdown/hash';
import { parseMemoryString, serializeMemory, sourcesFromBody } from '@/lib/markdown/frontmatter';
import { rankMemoriesByRemotePpr } from '@/lib/graph/remote-assoc';
import {
  MEMORY_TYPES,
  MemoryConflictError,
  MemoryNotFoundError,
  MemorySchema,
  bodyChars,
  type Memory,
  type MemorySearchResult,
  type MemorySummary,
  type MemoryType,
  type SaveInput,
  type UpdateInput,
} from '@/lib/memory/types';
import {
  SUMMARY_LINKS_SQL, SUMMARY_TAGS_SQL, summaryIds, toSummaries, type SummaryLinkRow, type SummaryTagRow,
} from '@/lib/memory/summary-rows';
import { assertMemoryName, assertProjectId, SHARED_PROJECT_ID } from '@/lib/slug';
import { memoryObjectKey } from '@/lib/storage/object-key';
import type { IndexStore, MarkdownStore } from '@/lib/storage/contracts';
import type { FirestoreMetadataStore, MemoryIndexRecord, TombstoneRecord } from '@/lib/storage/firestore-metadata';
import { rerank } from '@/lib/memory/rerank';
import { DEFAULT_MAINTENANCE_SETTINGS, reviewSchedule } from '@/lib/maintenance/policy';
import { FirestoreMaintenanceStore } from '@/lib/maintenance/firestore-store';
import { FirestoreCurationStore } from '@/lib/curation/firestore-store';
import type { CurationStore } from '@/lib/curation/store';
import { mutationMemoryIds, mutationPayloadHash, prepareMutation } from '@/lib/maintenance/mutations';
import type { MaintenanceMemoryPage, MaintenanceMemorySource, MaintenanceStore, MutationCommitData, MutationRequest, MutationResult } from '@/lib/maintenance/store';
import { rrfMerge } from '@/lib/memory/rrf';
import type { QueryVector } from '@/lib/search/embedder';
import { hasUsableEmbedding } from '@/lib/search/embedding-store';
import { trigramMatch } from '@/lib/search/trigram';
import { decodeVector, dot } from '@/lib/search/vector';
import type { CurationMemoryCursor, CurationSourcePage, CurationWindow } from '@/lib/curation/types';

interface MemoryRow {
  id: string;
  project_id: string;
  name: string;
  type: Memory['type'];
  description: string;
  body_chars: number;
  file_path: string;
  content_hash: string;
  status?: Memory['status'];
  last_reviewed_at?: string;
  next_review_at?: string;
  archived_at?: string;
  archive_reason?: string;
  archived_by?: string;
  created_at: string;
  updated_at: string;
}

interface SearchRow extends MemoryRow {
  relevance: number;
}

/** 3文字検索で返す件数の上限。 */
const TRIGRAM_LIMIT = 20;
// 意味検索の設定。値は比較の結果から選んだ(docs/superpowers/specs/2026-12-31-semantic-search-design.md 2.2節)。
/** これより似ていない記憶は返さない。 */
export const SEMANTIC_THRESHOLD = 0.45;
export const SEMANTIC_LIMIT = 20;
/** 呼び出し側の指定がないとき、語の検索と合わせて返す件数。語の検索は、英語の文の`to`などにも当たり、何十件も返すことがある。 */
const MERGED_LIMIT = 20;
/** 語の検索の順位と合わせるRRFの`k`と、意味検索の重み(語の検索は1)。 */
export const SEMANTIC_RRF_K = 10;
export const SEMANTIC_WEIGHT = 1.5;

export interface RemoteSearchOptions {
  type?: Memory['type'];
  tags?: string[];
  limit?: number;
  queryEntities?: string[];
  queryVector?: QueryVector;
}

function nowIso(): string {
  return new Date().toISOString();
}

function toMemoryIndexRecord(projectId: string, key: string, contentHash: string, memory: Memory): MemoryIndexRecord {
  return {
    id: memory.id,
    project_id: projectId,
    name: memory.name,
    type: memory.type,
    description: memory.description,
    body_chars: bodyChars(memory.body),
    content_key: key,
    content_hash: contentHash,
    tags: memory.tags,
    links: memory.links,
    supersedes: memory.supersedes,
    entities: memory.entities,
    triples: memory.triples,
    status: memory.status ?? 'active',
    last_reviewed_at: memory.last_reviewed_at,
    next_review_at: memory.next_review_at,
    archived_at: memory.archived_at,
    archive_reason: memory.archive_reason,
    archived_by: memory.archived_by,
    created_at: memory.created_at,
    updated_at: memory.updated_at,
  };
}

function safeLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  return Math.max(0, Math.floor(limit));
}

function uniqueStrings(values: string[] = []): string[] {
  return [...new Set(values)];
}

function ftsTokens(raw: string): string[] {
  return raw.split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 0);
}

function ftsPhrases(tokens: string[], operator: 'AND' | 'OR'): string {
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(operator === 'AND' ? ' ' : ' OR ');
}

/** 有効な記憶だけを、`type`と`tags`(どれか1つ)で絞る条件。 */
function activeFilter(projectId: string, options: Pick<RemoteSearchOptions, 'type' | 'tags'>): { where: string; params: Array<string | number> } {
  const params: Array<string | number> = [projectId];
  let where = "m.project_id = ? AND m.status = 'active'";
  if (options.type) { where += ' AND m.type = ?'; params.push(options.type); }
  const tags = uniqueStrings(options.tags);
  if (tags.length > 0) {
    const placeholders = tags.map(() => '?').join(', ');
    where += ` AND EXISTS (SELECT 1 FROM tags filtered_tags WHERE filtered_tags.memory_id = m.id AND filtered_tags.tag IN (${placeholders}))`;
    params.push(...tags);
  }
  return { where, params };
}

async function selectRow(store: IndexStore, projectId: string, idOrName: string): Promise<MemoryRow | undefined> {
  const rows = await store.query<MemoryRow>(`SELECT id, project_id, name, type, description, body_chars, file_path,
    content_hash, created_at, updated_at FROM memories
    WHERE project_id = ? AND (id = ? OR name = ?) LIMIT 1`, [projectId, idOrName, idOrName]);
  return rows[0];
}

async function insertCollections(store: IndexStore, memory: Memory): Promise<void> {
  for (const tag of memory.tags) await store.exec('INSERT INTO tags (memory_id, tag) VALUES (?, ?)', [memory.id, tag]);
  for (const link of memory.links) await store.exec('INSERT INTO links (src_id, dst_name) VALUES (?, ?)', [memory.id, link]);
  for (const name of memory.supersedes) await store.exec('INSERT INTO supersedes (src_id, dst_name) VALUES (?, ?)', [memory.id, name]);
}

async function insertFts(store: IndexStore, memory: Memory): Promise<void> {
  await store.exec(`INSERT INTO memories_fts (rowid, name, description, body)
    VALUES ((SELECT rowid FROM memories WHERE id = ?), ?, ?, ?)`,
  [memory.id, memory.name, memory.description, memory.body]);
}

async function entityId(store: IndexStore, projectId: string, name: string): Promise<string> {
  const rows = await store.query<{ id: string }>('SELECT id FROM entities WHERE project_id = ? AND name = ?', [projectId, name]);
  if (rows[0]) return rows[0].id;
  const id = ulid();
  await store.exec('INSERT INTO entities (id, project_id, name) VALUES (?, ?, ?)', [id, projectId, name]);
  return id;
}

async function pruneOrphanEntities(store: IndexStore, projectId: string): Promise<void> {
  await store.exec('DELETE FROM entities WHERE project_id = ? AND id NOT IN (SELECT entity_id FROM memory_entities)', [projectId]);
}

async function applyMemoryKg(store: IndexStore, projectId: string, memoryId: string, memory: Memory): Promise<void> {
  await store.exec('DELETE FROM entity_edges WHERE asserted_by = ?', [memoryId]);
  await store.exec('DELETE FROM entity_aliases WHERE asserted_by = ?', [memoryId]);
  await store.exec('DELETE FROM memory_entities WHERE memory_id = ?', [memoryId]);

  if (memory.status === 'archived') {
    await pruneOrphanEntities(store, projectId);
    return;
  }

  const declaredNames = new Set(memory.entities.map((entity) => entity.name));
  for (const [subject, , object] of memory.triples) {
    if (!declaredNames.has(subject)) throw new Error(`triple references unknown entity (not in entities list): ${subject}`);
    if (!declaredNames.has(object)) throw new Error(`triple references unknown entity (not in entities list): ${object}`);
  }

  const ids = new Map<string, string>();
  for (const entity of memory.entities) {
    const id = ids.get(entity.name) ?? await entityId(store, projectId, entity.name);
    ids.set(entity.name, id);
    await store.exec('INSERT OR IGNORE INTO memory_entities (memory_id, entity_id) VALUES (?, ?)', [memoryId, id]);
    for (const alias of entity.aliases) {
      await store.exec('INSERT OR IGNORE INTO entity_aliases (entity_id, alias, asserted_by) VALUES (?, ?, ?)', [id, alias, memoryId]);
    }
  }
  for (const [subject, relation, object] of memory.triples) {
    await store.exec('INSERT OR IGNORE INTO entity_edges (src_entity_id, dst_entity_id, relation, asserted_by) VALUES (?, ?, ?, ?)', [
      ids.get(subject)!, ids.get(object)!, relation, memoryId,
    ]);
  }
  await pruneOrphanEntities(store, projectId);
}

async function insertMemoryIndex(store: IndexStore, projectId: string, key: string, raw: string, memory: Memory): Promise<void> {
  const contentHash = computeHash(raw);
  await store.exec(`INSERT INTO memories
    (id, project_id, name, type, description, body_chars, file_path, content_hash, status, last_reviewed_at,
      next_review_at, archived_at, archive_reason, archived_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [memory.id, projectId, memory.name, memory.type, memory.description,
    bodyChars(memory.body), key, contentHash, memory.status ?? 'active', memory.last_reviewed_at ?? null,
    memory.next_review_at ?? null, memory.archived_at ?? null, memory.archive_reason ?? null, memory.archived_by ?? null,
    memory.created_at, memory.updated_at]);
  if ((memory.status ?? 'active') === 'active') {
    await insertCollections(store, memory);
    await insertFts(store, memory);
  }
  await applyMemoryKg(store, projectId, memory.id, memory);
}

async function deleteIndex(store: IndexStore, projectId: string, memoryId: string): Promise<void> {
  const rows = await store.query<{ rowid: number }>('SELECT rowid FROM memories WHERE id = ?', [memoryId]);
  if (rows[0]) await store.exec('DELETE FROM memories_fts WHERE rowid = ?', [rows[0].rowid]);
  await store.exec('DELETE FROM entity_edges WHERE asserted_by = ?', [memoryId]);
  await store.exec('DELETE FROM entity_aliases WHERE asserted_by = ?', [memoryId]);
  await store.exec('DELETE FROM memory_entities WHERE memory_id = ?', [memoryId]);
  await pruneOrphanEntities(store, projectId);
  await store.exec('DELETE FROM tags WHERE memory_id = ?', [memoryId]);
  await store.exec('DELETE FROM links WHERE src_id = ?', [memoryId]);
  await store.exec('DELETE FROM supersedes WHERE src_id = ?', [memoryId]);
  await store.exec('DELETE FROM memories WHERE id = ?', [memoryId]);
}

export class CloudMemoryService implements MaintenanceMemorySource {
  private closed = false;
  private readonly readyPromise: Promise<void>;
  readonly maintenanceStore: MaintenanceStore;
  readonly curationStore: CurationStore;

  constructor(
    private readonly indexPromise: Promise<IndexStore>,
    private readonly markdown: MarkdownStore,
    private readonly metadata: FirestoreMetadataStore,
    private readonly mutex: KeyedMutex,
    private readonly gcsPrefix: string,
    autoReindex = false,
    curationStore: CurationStore = new FirestoreCurationStore(metadata.gateway),
  ) {
    this.maintenanceStore = new FirestoreMaintenanceStore(metadata, markdown, gcsPrefix);
    this.curationStore = curationStore;
    this.readyPromise = autoReindex
      ? this.indexPromise.then((store) => this.mutex.run(SHARED_PROJECT_ID, () => this.reindexUnlocked(undefined, store)))
      : Promise.resolve();
  }

  private async index(): Promise<IndexStore> {
    if (this.closed) throw new Error('memory service is closed');
    await this.readyPromise;
    return this.indexPromise;
  }

  private withRemoteLock<T>(projectId: string, fn: () => Promise<T> | T): Promise<T> {
    return this.mutex.run(projectId, fn);
  }

  private objectKey(projectId: string, name: string, contentHash: string): string {
    return memoryObjectKey(this.gcsPrefix, projectId, name, contentHash);
  }

  private requireProject(projectId: string): string {
    return assertProjectId(projectId);
  }

  private requireName(name: string): string {
    return assertMemoryName(name);
  }

  private async hydrate(row: MemoryRow): Promise<Memory> {
    return parseMemoryString(await this.markdown.read(row.file_path));
  }

  private async summaries(store: IndexStore, rows: MemoryRow[]): Promise<MemorySummary[]> {
    if (rows.length === 0) return [];
    const ids = summaryIds(rows);
    const [tags, links] = await Promise.all([
      store.query<SummaryTagRow>(SUMMARY_TAGS_SQL, [ids]),
      store.query<SummaryLinkRow>(SUMMARY_LINKS_SQL, [ids]),
    ]);
    return toSummaries(rows, tags, links);
  }

  async save(projectId: string, input: SaveInput): Promise<Memory> {
    const project = this.requireProject(projectId);
    const name = this.requireName(input.name);
    const store = await this.index();
    if (await selectRow(store, project, name)) throw new MemoryConflictError(name);
    const timestamp = nowIso();
    const urls = sourcesFromBody(input.body, timestamp);
    const memory = MemorySchema.parse({
      id: ulid(),
      name,
      description: input.description,
      type: input.type,
      tags: input.tags ?? [],
      links: input.links ?? [],
      entities: input.entities ?? [],
      triples: input.triples ?? [],
      source_refs: input.source_refs,
      sources: urls.length > 0 ? urls : [{ kind: 'conversation', captured_at: timestamp }],
      supersedes: input.supersedes ?? [],
      body: input.body,
      created_at: timestamp,
      updated_at: timestamp,
      ...reviewSchedule(input.type, timestamp, DEFAULT_MAINTENANCE_SETTINGS),
      status: 'active',
    });
    const text = serializeMemory(memory);
    const contentHash = computeHash(text);
    const key = this.objectKey(project, name, contentHash);
    await this.markdown.write(key, text);
    let metadataCommitted = false;
    try {
      await this.metadata.putMemoryIndex(project, toMemoryIndexRecord(project, key, contentHash, memory));
      metadataCommitted = true;
      await store.transaction(async (tx) => {
        if (await selectRow(tx, project, name)) throw new MemoryConflictError(name);
        await insertMemoryIndex(tx, project, key, text, memory);
      });
      return memory;
    } catch (error) {
      if (metadataCommitted) {
        try {
          await this.metadata.removeMemoryIndex(project, memory.id, { content_key: key, content_hash: contentHash });
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'save compensation failed');
        }
      }
      try {
        await this.markdown.remove(key);
      } catch {
        await this.metadata.putTombstone({
          project_id: project,
          memory_id: memory.id,
          content_key: key,
          deleted_at: nowIso(),
        }).catch(() => undefined);
      }
      throw error;
    }
  }

  async get(projectId: string, idOrName: string): Promise<Memory> {
    const project = this.requireProject(projectId);
    const row = await selectRow(await this.index(), project, idOrName);
    if (!row) throw new MemoryNotFoundError(idOrName);
    return this.hydrate(row);
  }

  async listMaintenanceMemories(projectId: string, after?: string, limit = 100): Promise<MaintenanceMemoryPage> {
    const project = this.requireProject(projectId);
    const bounded = Math.min(500, Math.max(1, Math.floor(limit)));
    const records = (await this.metadata.listMemoryIndexes(project))
      .filter((record) => (record.status ?? 'active') === 'active' && (after === undefined || record.id > after))
      .sort((left, right) => left.id.localeCompare(right.id));
    const page = records.slice(0, bounded + 1);
    const hasMore = page.length > bounded;
    const items = await Promise.all(page.slice(0, bounded).map(async (record) => {
      const raw = await this.markdown.read(record.content_key);
      const hash = computeHash(raw);
      const memory = parseMemoryString(raw);
      if (hash !== record.content_hash || memory.id !== record.id || (memory.status ?? 'active') !== 'active') {
        throw new Error('maintenance memory snapshot is inconsistent');
      }
      return { memory, content_hash: hash };
    }));
    return { items, next_after: hasMore ? page[bounded - 1]!.id : null };
  }

  async listCurationMemories(
    projectId: string,
    window: Pick<CurationWindow, 'from' | 'to'>,
    after: CurationMemoryCursor | null,
    limit = 25,
  ): Promise<CurationSourcePage> {
    const project = this.requireProject(projectId);
    const page = await this.metadata.listMemoryIndexPage(project, { from: window.from, to: window.to, after, limit });
    const items = await Promise.all(page.items.filter((record) => (record.status ?? 'active') === 'active').map(async (record) => {
      const raw = await this.markdown.read(record.content_key);
      const hash = computeHash(raw);
      const memory = parseMemoryString(raw);
      if (hash !== record.content_hash || memory.id !== record.id || (memory.status ?? 'active') !== 'active'
        || memory.created_at !== record.created_at) throw new Error('curation memory snapshot is inconsistent');
      return { memory, content_hash: hash };
    }));
    return { items, next_after: page.next };
  }

  async listArchivedMaintenanceMemories(projectId: string, after?: string, limit = 100): Promise<MaintenanceMemoryPage> {
    const project = this.requireProject(projectId);
    const bounded = Math.min(500, Math.max(1, Math.floor(limit)));
    const records = (await this.metadata.listMemoryIndexes(project))
      .filter((record) => record.status === 'archived' && (after === undefined || record.id > after))
      .sort((left, right) => left.id.localeCompare(right.id));
    const page = records.slice(0, bounded + 1);
    const hasMore = page.length > bounded;
    const items = await Promise.all(page.slice(0, bounded).map(async (record) => {
      const raw = await this.markdown.read(record.content_key);
      const hash = computeHash(raw);
      const memory = parseMemoryString(raw);
      if (hash !== record.content_hash || memory.id !== record.id || memory.status !== 'archived') {
        throw new Error('maintenance memory snapshot is inconsistent');
      }
      return { memory, content_hash: hash };
    }));
    return { items, next_after: hasMore ? page[bounded - 1]!.id : null };
  }

  async getMaintenanceMemory(projectId: string, memoryId: string) {
    const project = this.requireProject(projectId);
    const record = await this.metadata.getMemoryIndex(project, memoryId);
    if (!record) return null;
    const raw = await this.markdown.read(record.content_key);
    const hash = computeHash(raw);
    const memory = parseMemoryString(raw);
    if (hash !== record.content_hash || memory.id !== record.id
      || (memory.status ?? 'active') !== (record.status ?? 'active')) throw new Error('maintenance memory snapshot is inconsistent');
    return { memory, content_hash: hash };
  }

  async maintenanceNameExists(projectId: string, name: string): Promise<boolean> {
    return (await this.metadata.getNameIndex(this.requireProject(projectId), name)) !== null;
  }

  async listByType(projectId: string, type: Memory['type'], limit = 100): Promise<Memory[]> {
    const project = this.requireProject(projectId);
    const rows = await (await this.index()).query<MemoryRow>(`SELECT id, project_id, name, type, description, body_chars, file_path,
      content_hash, created_at, updated_at FROM memories WHERE project_id = ? AND type = ? AND status = 'active'
      ORDER BY updated_at DESC, name ASC LIMIT ?`, [project, type, safeLimit(limit, 100)]);
    return Promise.all(rows.map((row) => this.hydrate(row)));
  }

  async listSummaries(projectId: string, options: { type?: Memory['type']; limit?: number } = {}): Promise<MemorySummary[]> {
    const project = this.requireProject(projectId);
    const params: Array<string | number> = [project];
    let sql = `SELECT id, project_id, name, type, description, body_chars, file_path,
      content_hash, created_at, updated_at FROM memories WHERE project_id = ? AND status = 'active'`;
    if (options.type) { sql += ' AND type = ?'; params.push(options.type); }
    sql += ' ORDER BY updated_at DESC, name ASC LIMIT ?';
    params.push(safeLimit(options.limit, 100));
    const store = await this.index();
    return this.summaries(store, await store.query<MemoryRow>(sql, params));
  }

  async searchByTag(projectId: string, tags: string[], match: 'any' | 'all' = 'any'): Promise<Memory[]> {
    const summaries = await this.searchByTagSummaries(projectId, tags, match);
    return Promise.all(summaries.map((summary) => this.get(projectId, summary.id)));
  }

  async searchByTagSummaries(projectId: string, tags: string[], match: 'any' | 'all' = 'any'): Promise<MemorySummary[]> {
    const project = this.requireProject(projectId);
    const uniqueTags = uniqueStrings(tags);
    if (uniqueTags.length === 0) return [];
    const placeholders = uniqueTags.map(() => '?').join(', ');
    const having = match === 'all' ? ` HAVING COUNT(DISTINCT t.tag) = ${uniqueTags.length}` : '';
    const store = await this.index();
    const rows = await store.query<MemoryRow>(`SELECT m.id, m.project_id, m.name, m.type, m.description, m.body_chars,
      m.file_path, m.content_hash, m.created_at, m.updated_at FROM memories m
      JOIN tags t ON t.memory_id = m.id
      WHERE m.project_id = ? AND m.status = 'active' AND t.tag IN (${placeholders})
      GROUP BY m.id${having} ORDER BY m.updated_at DESC, m.name ASC`, [project, ...uniqueTags]);
    return this.summaries(store, rows);
  }

  async findRelated(projectId: string, idOrName: string, depth = 1): Promise<{ nodes: Memory[]; truncated: boolean }> {
    const project = this.requireProject(projectId);
    const store = await this.index();
    const startRows = await store.query<MemoryRow>(`SELECT id, project_id, name, type, description, body_chars, file_path,
      content_hash, created_at, updated_at FROM memories WHERE project_id = ? AND status = 'active'
      AND (id = ? OR name = ?) LIMIT 1`, [project, idOrName, idOrName]);
    const start = startRows[0];
    if (!start) throw new MemoryNotFoundError(idOrName);
    const requestedDepth = Number.isFinite(depth) ? Math.floor(depth) : 1;
    const cappedDepth = Math.min(Math.max(requestedDepth, 1), 3);
    const rows = new Map<string, MemoryRow>([[start.id, start]]);
    const queue: Array<{ row: MemoryRow; depth: number }> = [{ row: start, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth >= cappedDepth) continue;
      const links = await store.query<MemoryRow>(`SELECT m.id, m.project_id, m.name, m.type, m.description, m.body_chars,
        m.file_path, m.content_hash, m.created_at, m.updated_at FROM links l JOIN memories m
        ON m.project_id = ? AND m.name = l.dst_name WHERE l.src_id = ? AND m.status = 'active'
        ORDER BY m.updated_at DESC, m.name ASC`, [project, current.row.id]);
      for (const row of links) {
        if (rows.has(row.id)) continue;
        rows.set(row.id, row);
        queue.push({ row, depth: current.depth + 1 });
      }
    }
    return {
      nodes: await Promise.all([...rows.values()].map((row) => this.hydrate(row))),
      truncated: requestedDepth > 3,
    };
  }

  async update(projectId: string, idOrName: string, patch: UpdateInput): Promise<Memory> {
    const project = this.requireProject(projectId);
    const store = await this.index();
    const row = await selectRow(store, project, idOrName);
    if (!row) throw new MemoryNotFoundError(idOrName);
    const current = parseMemoryString(await this.markdown.read(row.file_path));
    const timestamp = nowIso();
    const contentChanged = (patch.body !== undefined && patch.body !== current.body)
      || (patch.description !== undefined && patch.description !== current.description);
    const review = contentChanged ? reviewSchedule(current.type, timestamp, DEFAULT_MAINTENANCE_SETTINGS) : null;
    const body = patch.body ?? current.body;
    const entities = patch.entities ?? current.entities;
    if (['user', 'feedback', 'project'].includes(current.type) && current.entities.length > 0 && entities.length === 0) {
      throw new Error(`cannot empty entities on a "${current.type}" memory: KG-bearing memories must keep at least one entity`);
    }
    const updated = MemorySchema.parse({
      ...current,
      description: patch.description ?? current.description,
      body: patch.body ?? current.body,
      tags: patch.tags ?? current.tags,
      links: patch.links ?? current.links,
      entities,
      triples: patch.triples ?? current.triples,
      source_refs: patch.source_refs ?? current.source_refs,
      supersedes: patch.supersedes ?? current.supersedes,
      sources: patch.body !== undefined && patch.body !== current.body
        ? (sourcesFromBody(body, timestamp).length > 0
          ? sourcesFromBody(body, timestamp)
          : [{ kind: 'conversation', captured_at: timestamp }])
        : current.sources,
      last_reviewed_at: review?.last_reviewed_at ?? current.last_reviewed_at,
      next_review_at: review?.next_review_at ?? current.next_review_at,
      status: current.status ?? 'active',
      updated_at: timestamp,
    });
    const text = serializeMemory(updated);
    const contentHash = computeHash(text);
    const key = this.objectKey(project, updated.name, contentHash);
    const previousRecord = toMemoryIndexRecord(project, row.file_path, row.content_hash, current);
    await this.markdown.write(key, text);
    let metadataCommitted = false;
    try {
      await this.metadata.putMemoryIndex(project, toMemoryIndexRecord(project, key, contentHash, updated));
      metadataCommitted = true;
      await store.transaction(async (tx) => {
        const currentRow = await selectRow(tx, project, idOrName);
        if (!currentRow) throw new MemoryNotFoundError(idOrName);
        const fts = await tx.query<{ rowid: number }>('SELECT rowid FROM memories WHERE id = ?', [updated.id]);
        await tx.exec(`UPDATE memories SET description = ?, body_chars = ?, file_path = ?, content_hash = ?, status = ?,
          last_reviewed_at = ?, next_review_at = ?, archived_at = ?, archive_reason = ?, archived_by = ?, updated_at = ? WHERE id = ?`, [
          updated.description, bodyChars(updated.body), key, contentHash, updated.status ?? 'active',
          updated.last_reviewed_at ?? null, updated.next_review_at ?? null, updated.archived_at ?? null,
          updated.archive_reason ?? null, updated.archived_by ?? null, updated.updated_at, updated.id,
        ]);
        await tx.exec('DELETE FROM tags WHERE memory_id = ?', [updated.id]);
        await tx.exec('DELETE FROM links WHERE src_id = ?', [updated.id]);
        await tx.exec('DELETE FROM supersedes WHERE src_id = ?', [updated.id]);
        if (fts[0]) await tx.exec('DELETE FROM memories_fts WHERE rowid = ?', [fts[0].rowid]);
        await applyMemoryKg(tx, project, updated.id, updated);
        if ((updated.status ?? 'active') === 'active') {
          await insertCollections(tx, updated);
          await insertFts(tx, updated);
        }
      });
    } catch (error) {
      if (metadataCommitted) {
        try {
          await this.metadata.restoreMemoryIndex(project, previousRecord, { content_key: key, content_hash: contentHash });
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'update compensation failed');
        }
      }
      try {
        await this.markdown.remove(key);
      } catch {
        await this.metadata.putTombstone({
          project_id: project,
          memory_id: updated.id,
          content_key: key,
          deleted_at: nowIso(),
        }).catch(() => undefined);
      }
      throw error;
    }
    if (key !== row.file_path) await this.markdown.remove(row.file_path).catch(() => undefined);
    return updated;
  }

  async forget(projectId: string, idOrName: string, reason?: string): Promise<void> {
    void reason;
    const project = this.requireProject(projectId);
    const store = await this.index();
    const row = await selectRow(store, project, idOrName);
    if (!row) throw new MemoryNotFoundError(idOrName);
    const current = parseMemoryString(await this.markdown.read(row.file_path));
    const previousRecord = toMemoryIndexRecord(project, row.file_path, row.content_hash, current);
    const tombstone = {
      project_id: project,
      memory_id: row.id,
      content_key: row.file_path,
      deleted_at: nowIso(),
    };
    let metadataCommitted = false;
    try {
      await this.metadata.deleteMemoryIndex(project, row.id, tombstone);
      metadataCommitted = true;
      await store.transaction(async (tx) => deleteIndex(tx, project, row.id));
    } catch (error) {
      if (metadataCommitted) {
        try {
          await this.metadata.restoreMemoryIndex(project, previousRecord, {
            content_key: row.file_path,
            content_hash: row.content_hash,
          });
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'forget compensation failed');
        }
      }
      throw error;
    }
    try {
      await this.markdown.remove(row.file_path);
    } catch {
      // The Firestore tombstone remains until object cleanup succeeds.
    }
    await this.maintenanceStore.deleteRevisions(project, row.id);
  }

  async linkMemories(projectId: string, src: string, dstName: string): Promise<Memory> {
    const project = this.requireProject(projectId);
    const destination = this.requireName(dstName);
    const current = await this.get(project, src);
    if (current.links.includes(destination)) return current;
    return this.update(project, current.name, { links: [...current.links, destination] });
  }

  async rename(projectId: string, oldName: string, newName: string): Promise<Memory> {
    const project = this.requireProject(projectId);
    const old = this.requireName(oldName);
    const next = this.requireName(newName);
    const store = await this.index();
    const row = await selectRow(store, project, old);
    if (!row) throw new MemoryNotFoundError(oldName);
    if (old === next) return this.hydrate(row);
    if (await selectRow(store, project, next)) throw new MemoryConflictError(next);

    const current = await this.hydrate(row);
    const updated = MemorySchema.parse({
      ...current,
      name: next,
      links: current.links.map((name) => name === old ? next : name),
      supersedes: current.supersedes.map((name) => name === old ? next : name),
      updated_at: nowIso(),
    });
    const raw = serializeMemory(updated);
    const contentHash = computeHash(raw);
    const key = this.objectKey(project, next, contentHash);

    const referenceRows = await store.query<MemoryRow>(`SELECT DISTINCT m.id, m.project_id, m.name, m.type, m.description,
      m.body_chars, m.file_path, m.content_hash, m.created_at, m.updated_at
      FROM memories m
      LEFT JOIN links l ON l.src_id = m.id AND l.dst_name = ?
      LEFT JOIN supersedes s ON s.src_id = m.id AND s.dst_name = ?
      WHERE m.project_id = ? AND (l.src_id IS NOT NULL OR s.src_id IS NOT NULL)`, [old, old, project]);
    const references: Array<{ row: MemoryRow; memory: Memory; raw: string; key: string; hash: string }> = [];
    for (const referenceRow of referenceRows) {
      if (referenceRow.id === row.id) continue;
      const reference = await this.hydrate(referenceRow);
      const referenceMemory = MemorySchema.parse({
        ...reference,
        links: reference.links.map((name) => name === old ? next : name),
        supersedes: reference.supersedes.map((name) => name === old ? next : name),
      });
      const referenceRaw = serializeMemory(referenceMemory);
      const referenceHash = computeHash(referenceRaw);
      references.push({
        row: referenceRow,
        memory: referenceMemory,
        raw: referenceRaw,
        hash: referenceHash,
        key: this.objectKey(project, referenceMemory.name, referenceHash),
      });
    }

    const oldObjects = [{ id: row.id, key: row.file_path }, ...references.map((reference) => ({
      id: reference.row.id,
      key: reference.row.file_path,
    }))];
    const previousRecords = [
      toMemoryIndexRecord(project, row.file_path, row.content_hash, current),
      ...references.map((reference) => toMemoryIndexRecord(project, reference.row.file_path, reference.row.content_hash, reference.memory)),
    ];
    const nextRecords = [
      toMemoryIndexRecord(project, key, contentHash, updated),
      ...references.map((reference) => toMemoryIndexRecord(project, reference.key, reference.hash, reference.memory)),
    ];
    const tombstones: TombstoneRecord[] = oldObjects.map((oldObject) => ({
      project_id: project,
      memory_id: oldObject.id,
      content_key: oldObject.key,
      deleted_at: nowIso(),
    }));
    const writtenKeys = [key];
    const cleanupWrittenKeys = async (records: MemoryIndexRecord[]): Promise<void> => {
      await Promise.all(writtenKeys.map(async (writtenKey) => {
        try {
          await this.markdown.remove(writtenKey);
        } catch {
          const record = records.find((candidate) => candidate.content_key === writtenKey);
          if (record) {
            await this.metadata.putTombstone({
              project_id: project,
              memory_id: record.id,
              content_key: writtenKey,
              deleted_at: nowIso(),
            }).catch(() => undefined);
          }
        }
      }));
    };
    try {
      await this.markdown.write(key, raw);
      for (const reference of references) {
        await this.markdown.write(reference.key, reference.raw);
        writtenKeys.push(reference.key);
      }
    } catch (error) {
      await cleanupWrittenKeys(nextRecords);
      throw error;
    }
    let metadataCommitted = false;
    try {
      await this.metadata.replaceMemoryIndexes(project, old, [
        ...nextRecords,
      ], tombstones);
      metadataCommitted = true;
      await store.transaction(async (tx) => {
        const currentRow = await selectRow(tx, project, old);
        if (!currentRow) throw new MemoryNotFoundError(oldName);
        if (await selectRow(tx, project, next)) throw new MemoryConflictError(next);
        await tx.exec('UPDATE memories SET name = ?, file_path = ?, content_hash = ?, updated_at = ? WHERE id = ?',
          [next, key, contentHash, updated.updated_at, row.id]);
        await tx.exec('DELETE FROM links WHERE src_id = ?', [row.id]);
        await tx.exec('DELETE FROM supersedes WHERE src_id = ?', [row.id]);
        for (const link of updated.links) await tx.exec('INSERT INTO links (src_id, dst_name) VALUES (?, ?)', [row.id, link]);
        for (const superseded of updated.supersedes) await tx.exec('INSERT INTO supersedes (src_id, dst_name) VALUES (?, ?)', [row.id, superseded]);

        const targetFts = await tx.query<{ rowid: number }>('SELECT rowid FROM memories WHERE id = ?', [row.id]);
        if (targetFts[0]) await tx.exec('DELETE FROM memories_fts WHERE rowid = ?', [targetFts[0].rowid]);
        await insertFts(tx, updated);

        for (const reference of references) {
          await tx.exec('UPDATE memories SET file_path = ?, content_hash = ? WHERE id = ?',
            [reference.key, reference.hash, reference.row.id]);
          await tx.exec('DELETE FROM links WHERE src_id = ?', [reference.row.id]);
          await tx.exec('DELETE FROM supersedes WHERE src_id = ?', [reference.row.id]);
          for (const link of reference.memory.links) await tx.exec('INSERT INTO links (src_id, dst_name) VALUES (?, ?)', [reference.row.id, link]);
          for (const superseded of reference.memory.supersedes) await tx.exec('INSERT INTO supersedes (src_id, dst_name) VALUES (?, ?)', [reference.row.id, superseded]);
          const referenceFts = await tx.query<{ rowid: number }>('SELECT rowid FROM memories WHERE id = ?', [reference.row.id]);
          if (referenceFts[0]) await tx.exec('DELETE FROM memories_fts WHERE rowid = ?', [referenceFts[0].rowid]);
          await insertFts(tx, reference.memory);
        }

        for (const tombstone of tombstones) {
          await tx.exec('INSERT OR REPLACE INTO memory_tombstones (project_id, memory_id, file_path, deleted_at) VALUES (?, ?, ?, ?)',
            [project, tombstone.memory_id, tombstone.content_key, tombstone.deleted_at]);
        }
      });
    } catch (error) {
      if (metadataCommitted) {
        try {
          await this.metadata.restoreMemoryIndexes(project, previousRecords, nextRecords, tombstones);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'rename compensation failed');
        }
      }
      await cleanupWrittenKeys(nextRecords);
      throw error;
    }

    for (const oldObject of oldObjects) {
      try {
        await this.markdown.remove(oldObject.key);
        await this.metadata.clearTombstone(project, oldObject.key);
        await store.transaction((tx) => tx.exec('DELETE FROM memory_tombstones WHERE project_id = ? AND file_path = ?', [project, oldObject.key]));
      } catch {
        // Tombstone remains until a later cleanup removes the old GCS object.
      }
    }
    return updated;
  }

  async listProjects(options: { only?: readonly string[] } = {}): Promise<Array<{ id: string; count: number; updated_at: string | null; shared: boolean }>> {
    const rows = await (await this.index()).query<{ id: string; count: number; updated_at: string | null }>(`SELECT project_id AS id,
      COUNT(*) AS count, MAX(updated_at) AS updated_at FROM memories GROUP BY project_id ORDER BY updated_at DESC, id ASC`);
    return rows
      .filter((row) => !options.only || options.only.includes(row.id))
      .map((row) => ({ id: row.id, count: Number(row.count), updated_at: row.updated_at, shared: row.id === SHARED_PROJECT_ID }));
  }

  /** 種別ごとのactiveな記憶の件数。0件の種別も返す。 */
  async countByType(projectId: string): Promise<Record<MemoryType, number>> {
    const project = this.requireProject(projectId);
    const rows = await (await this.index()).query<{ type: MemoryType; count: number }>(
      "SELECT type, COUNT(*) AS count FROM memories WHERE project_id = ? AND status = 'active' GROUP BY type", [project]);
    const counts = Object.fromEntries(MEMORY_TYPES.map((type) => [type, 0])) as Record<MemoryType, number>;
    for (const row of rows) counts[row.type] = Number(row.count);
    return counts;
  }

  private async filteredMemoryRows(projectId: string, options: RemoteSearchOptions = {}): Promise<MemoryRow[]> {
    const { where, params } = activeFilter(projectId, options);
    return (await (await this.index()).query<MemoryRow>(`SELECT m.id, m.project_id, m.name, m.type, m.description, m.body_chars,
      m.file_path, m.content_hash, m.created_at, m.updated_at FROM memories m WHERE ${where}
      ORDER BY m.updated_at DESC, m.name ASC`, params));
  }

  /** FTS5の式に一致する記憶を、bm25の高い順に返す。 */
  private async matchRows(projectId: string, match: string, options: RemoteSearchOptions, limit?: number): Promise<SearchRow[]> {
    const { where, params } = activeFilter(projectId, options);
    params.push(match);
    if (limit !== undefined) params.push(limit);
    return (await this.index()).query<SearchRow>(`SELECT m.id, m.project_id, m.name, m.type, m.description, m.body_chars, m.file_path,
      m.content_hash, m.created_at, m.updated_at, -bm25(memories_fts, 10.0, 5.0, 1.0) AS relevance
      FROM memories m JOIN memories_fts ON memories_fts.rowid = m.rowid
      WHERE ${where} AND memories_fts MATCH ? ORDER BY relevance DESC, m.updated_at DESC${limit === undefined ? '' : ' LIMIT ?'}`, params);
  }

  private async fulltextRows(projectId: string, query: string, options: RemoteSearchOptions = {}): Promise<SearchRow[]> {
    const tokens = ftsTokens(query);
    if (tokens.length === 0) return [];
    const { where: filter, params } = activeFilter(projectId, options);
    const limit = options.limit === undefined ? undefined : safeLimit(options.limit, 20);
    const store = await this.index();
    const longTokens = tokens.filter((token) => [...token].length >= 3);
    if (longTokens.length > 0) {
      const andRows = await this.matchRows(projectId, ftsPhrases(longTokens, 'AND'), options, limit);
      if (andRows.length > 0 || longTokens.length === 1) return andRows;
      return this.matchRows(projectId, ftsPhrases(longTokens, 'OR'), options, limit);
    }
    const like = tokens.map(() => '(m.name LIKE ? COLLATE NOCASE OR m.description LIKE ? COLLATE NOCASE)').join(' OR ');
    const likeParams: Array<string | number> = [...params];
    for (const token of tokens) likeParams.push(`%${token}%`, `%${token}%`);
    if (limit !== undefined) likeParams.push(limit);
    const rows = await store.query<SearchRow>(`SELECT m.id, m.project_id, m.name, m.type, m.description, m.body_chars, m.file_path,
      m.content_hash, m.created_at, m.updated_at FROM memories m WHERE ${filter} AND (${like})
      ORDER BY m.updated_at DESC, m.name ASC${limit === undefined ? '' : ' LIMIT ?'}`, likeParams);
    return rows.map((row, index) => ({ ...row, relevance: rows.length - index }));
  }

  private async supersededByMapFor(store: IndexStore, projectId: string): Promise<Map<string, string>> {
    // CROSS JOINで結合順を固定する。plannerに任せると、記憶同士を総当たりしてからsupersedesを引く。
    const rows = await store.query<{ dst: string; src: string }>(`SELECT s.dst_name AS dst, src.name AS src FROM supersedes s
      CROSS JOIN memories src ON src.id = s.src_id CROSS JOIN memories dst_memory ON dst_memory.project_id = src.project_id AND dst_memory.name = s.dst_name
      WHERE src.project_id = ? AND src.status = 'active' AND dst_memory.status = 'active' AND s.dst_name != src.name
      ORDER BY src.updated_at ASC, src.name ASC`, [projectId]);
    return new Map(rows.map((row) => [row.dst, row.src]));
  }

  /** 置き換え済みと更新の新しさで並べ直し、`limit`件に絞る。 */
  private async rankSearchRows(projectId: string, rows: SearchRow[], limit?: number): Promise<SearchRow[]> {
    const superseded = await this.supersededByMapFor(await this.index(), projectId);
    const ranked = rerank(rows.map((row) => ({ ...row, superseded: superseded.has(row.name), relevance: Number(row.relevance) })));
    return ranked.slice(0, limit === undefined ? ranked.length : limit);
  }

  private hydrateSearchRows(rows: SearchRow[]): Promise<MemorySearchResult[]> {
    return Promise.all(rows.map(async (row) => Object.assign(await this.hydrate(row), { relevance: Number(row.relevance) })));
  }

  async searchFulltext(projectId: string, query: string, options: RemoteSearchOptions = {}): Promise<MemorySearchResult[]> {
    const project = this.requireProject(projectId);
    const rows = await this.fulltextRows(project, query, options);
    return this.hydrateSearchRows(await this.rankSearchRows(project, rows, options.limit === undefined ? undefined : safeLimit(options.limit, 20)));
  }

  /** `queryEntities`のない`searchAssociative`と同じ順の一覧を、本文を読まずに返す。 */
  async searchSummaries(projectId: string, query: string, options: Pick<RemoteSearchOptions, 'limit' | 'queryVector'> = {}): Promise<MemorySummary[]> {
    const project = this.requireProject(projectId);
    return this.summaries(await this.index(), await this.searchRows(project, query, options));
  }

  async searchFulltextIds(projectId: string, query: string, options: RemoteSearchOptions = {}): Promise<Array<{ id: string; relevance: number }>> {
    const project = this.requireProject(projectId);
    return (await this.fulltextRows(project, query, options)).map((row) => ({ id: row.id, relevance: Number(row.relevance) }));
  }

  async searchAssociative(projectId: string, query: string, options: RemoteSearchOptions = {}): Promise<MemorySearchResult[]> {
    return this.hydrateSearchRows(await this.searchRows(this.requireProject(projectId), query, options));
  }

  /**
   * 語の検索と意味検索の順位を合わせた結果。
   * 日本語の3文字検索は、意味検索を使えず、語の検索も0件のときの予備とする。
   */
  private async searchRows(projectId: string, query: string, options: RemoteSearchOptions): Promise<SearchRow[]> {
    const lexical = await this.lexicalRows(projectId, query, options);
    const { queryVector } = options;
    const semantic = queryVector ? await this.semanticRows(projectId, queryVector, options) : [];
    if (semantic.length > 0) {
      const merged = rrfMerge([lexical, semantic], (row) => row.id, SEMANTIC_RRF_K, [1, SEMANTIC_WEIGHT]);
      const limited = merged.slice(0, safeLimit(options.limit, MERGED_LIMIT));
      return limited.map((row, index) => ({ ...row, relevance: limited.length - index }));
    }
    if (lexical.length > 0) return lexical;
    if (queryVector && await hasUsableEmbedding(await this.index(), projectId, queryVector.model)) return [];
    const match = trigramMatch(query);
    if (match === null) return [];
    const limit = Math.min(safeLimit(options.limit, TRIGRAM_LIMIT), TRIGRAM_LIMIT);
    return this.rankSearchRows(projectId, await this.matchRows(projectId, match, options, limit));
  }

  /** 質問に意味の近い記憶を、近い順に返す。今の内容から作ったベクトルだけを使い、置き換え済みの記憶は後ろへ回す。 */
  private async semanticRows(projectId: string, queryVector: QueryVector, options: RemoteSearchOptions): Promise<SearchRow[]> {
    const { where, params } = activeFilter(projectId, options);
    const store = await this.index();
    const rows = await store.query<MemoryRow & { vector: ArrayBuffer | Uint8Array }>(`SELECT m.id, m.project_id, m.name, m.type, m.description,
      m.body_chars, m.file_path, m.content_hash, m.created_at, m.updated_at, e.vector
      FROM memories m CROSS JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE ${where} AND e.content_hash = m.content_hash AND e.model = ? ORDER BY m.updated_at DESC, m.name ASC`, [...params, queryVector.model]);
    const nearest: SearchRow[] = [];
    for (const { vector: blob, ...row } of rows) {
      const vector = decodeVector(blob);
      if (vector.length !== queryVector.vector.length) continue;
      const relevance = dot(vector, queryVector.vector);
      if (relevance >= SEMANTIC_THRESHOLD) nearest.push({ ...row, relevance });
    }
    nearest.sort((left, right) => right.relevance - left.relevance);
    nearest.length = Math.min(nearest.length, SEMANTIC_LIMIT);
    if (nearest.length === 0) return [];
    const superseded = await this.supersededByMapFor(store, projectId);
    return [...nearest.filter((row) => !superseded.has(row.name)), ...nearest.filter((row) => superseded.has(row.name))];
  }

  /** 語の検索。`queryEntities`があれば、一致した記憶を起点にグラフをたどる。 */
  private async lexicalRows(projectId: string, query: string, options: RemoteSearchOptions): Promise<SearchRow[]> {
    const queryEntities = uniqueStrings(options.queryEntities);
    if (queryEntities.length === 0) {
      return this.rankSearchRows(projectId, await this.fulltextRows(projectId, query, options),
        options.limit === undefined ? undefined : safeLimit(options.limit, 20));
    }
    const limit = safeLimit(options.limit, 20);
    const ftsRows = await this.fulltextRows(projectId, query, { ...options, limit: Math.max(limit * 5, 200) });
    const ranked = await rankMemoriesByRemotePpr(await this.index(), projectId, ftsRows.map((row) => row.id), queryEntities);
    if (ranked.length === 0) return this.rankSearchRows(projectId, ftsRows, limit);
    const candidates = new Map((await this.filteredMemoryRows(projectId, options)).map((row) => [row.id, row]));
    const rows = ranked.map((item) => {
      const row = candidates.get(item.id);
      return row ? { ...row, relevance: item.relevance } : null;
    }).filter((row): row is SearchRow => row !== null);
    return this.rankSearchRows(projectId, rows.length === 0 ? ftsRows : rows, limit);
  }

  async supersededByMap(projectId: string): Promise<Map<string, string>> {
    return this.supersededByMapFor(await this.index(), this.requireProject(projectId));
  }

  async readKgGraph(projectId: string) {
    const project = this.requireProject(projectId);
    const store = await this.index();
    const memoryRows = await store.query<MemoryRow>(`SELECT id, project_id, name, type, description, body_chars, file_path,
      content_hash, created_at, updated_at FROM memories WHERE project_id = ? AND status = 'active' ORDER BY name`, [project]);
    const summaries = await this.summaries(store, memoryRows);
    const memories = summaries.map(({ id, name, type, description, tags }) => ({ id, name, type, description, tags }));
    const entities = await store.query<{ id: string; name: string }>('SELECT id, name FROM entities WHERE project_id = ? ORDER BY name', [project]);
    const memberships = await store.query<{ memoryId: string; entityId: string }>(`SELECT me.memory_id AS memoryId, me.entity_id AS entityId
      FROM memory_entities me JOIN memories m ON m.id = me.memory_id WHERE m.project_id = ? AND m.status = 'active'`, [project]);
    const edges = await store.query<{ srcEntityId: string; dstEntityId: string; relation: string }>(`SELECT ee.src_entity_id AS srcEntityId,
      ee.dst_entity_id AS dstEntityId, ee.relation FROM entity_edges ee JOIN entities src ON src.id = ee.src_entity_id
      JOIN memories asserted ON asserted.id = ee.asserted_by WHERE src.project_id = ? AND asserted.status = 'active'`, [project]);
    const links = await store.query<{ srcMemoryId: string; dstName: string }>(`SELECT l.src_id AS srcMemoryId, l.dst_name AS dstName
      FROM links l JOIN memories m ON m.id = l.src_id WHERE m.project_id = ? AND m.status = 'active'`, [project]);
    return { memories, entities, memberships, edges, links };
  }

  async kgStats(projectId: string): Promise<{ entities: number; edges: number; memberships: number }> {
    const project = this.requireProject(projectId);
    const store = await this.index();
    const [entities, memberships, edges] = await Promise.all([
      store.query<{ count: number }>(`SELECT COUNT(*) AS count FROM entities e WHERE e.project_id = ? AND EXISTS
        (SELECT 1 FROM memory_entities me JOIN memories m ON m.id = me.memory_id WHERE me.entity_id = e.id AND m.status = 'active')`, [project]),
      store.query<{ count: number }>("SELECT COUNT(*) AS count FROM memory_entities me JOIN memories m ON m.id = me.memory_id WHERE m.project_id = ? AND m.status = 'active'", [project]),
      store.query<{ count: number }>(`SELECT COUNT(*) AS count FROM entity_edges ee JOIN entities e ON e.id = ee.src_entity_id
        JOIN memories asserted ON asserted.id = ee.asserted_by WHERE e.project_id = ? AND asserted.status = 'active'`, [project]),
    ]);
    return { entities: Number(entities[0]?.count ?? 0), edges: Number(edges[0]?.count ?? 0), memberships: Number(memberships[0]?.count ?? 0) };
  }

  async reconcile(projectId?: string): Promise<void> {
    await this.reindex(projectId);
  }

  private async reindexUnlocked(projectId?: string, readyStore?: IndexStore): Promise<void> {
    const store = readyStore ?? await this.index();
    const projects = projectId === undefined
      ? (await this.metadata.listProjects()).map((project) => project.project_id)
      : [projectId];
    const snapshots: Array<{ projectId: string; key: string; raw: string; memory: Memory }> = [];
    for (const currentProject of projects) {
      const records = await this.metadata.listMemoryIndexes(currentProject);
      for (const record of records) {
        try {
          if (record.project_id !== currentProject
            || memoryObjectKey(this.gcsPrefix, currentProject, record.name, record.content_hash) !== record.content_key) continue;
          const raw = await this.markdown.read(record.content_key);
          if (computeHash(raw) !== record.content_hash) continue;
          const memory = MemorySchema.parse(parseMemoryString(raw));
          if (memory.id !== record.id || memory.name !== record.name
            || (memory.status ?? 'active') !== (record.status ?? 'active')
            || memory.last_reviewed_at !== record.last_reviewed_at
            || memory.next_review_at !== record.next_review_at
            || memory.archived_at !== record.archived_at
            || memory.archive_reason !== record.archive_reason
            || memory.archived_by !== record.archived_by) continue;
          snapshots.push({ projectId: currentProject, key: record.content_key, raw, memory });
        } catch {
          // Metadata pointers are authoritative; malformed or mismatched objects are skipped.
        }
      }
    }
    await store.transaction(async (tx) => {
      if (projectId === undefined) {
        try { await tx.exec("INSERT INTO memories_fts(memories_fts) VALUES('delete-all')"); } catch { await tx.exec('DELETE FROM memories_fts'); }
        for (const table of ['entity_edges', 'entity_aliases', 'memory_entities', 'entities', 'supersedes', 'links', 'tags', 'memories']) {
          await tx.exec('DELETE FROM ' + table);
        }
      } else {
        const rows = await tx.query<{ rowid: number; id: string }>('SELECT rowid, id FROM memories WHERE project_id = ?', [projectId]);
        for (const row of rows) await tx.exec('DELETE FROM memories_fts WHERE rowid = ?', [row.rowid]);
        await tx.exec('DELETE FROM entity_edges WHERE asserted_by IN (SELECT id FROM memories WHERE project_id = ?)', [projectId]);
        await tx.exec('DELETE FROM memory_entities WHERE memory_id IN (SELECT id FROM memories WHERE project_id = ?)', [projectId]);
        await tx.exec('DELETE FROM entity_aliases WHERE asserted_by IN (SELECT id FROM memories WHERE project_id = ?)', [projectId]);
        await tx.exec('DELETE FROM entities WHERE project_id = ?', [projectId]);
        await tx.exec('DELETE FROM supersedes WHERE src_id IN (SELECT id FROM memories WHERE project_id = ?)', [projectId]);
        await tx.exec('DELETE FROM links WHERE src_id IN (SELECT id FROM memories WHERE project_id = ?)', [projectId]);
        await tx.exec('DELETE FROM tags WHERE memory_id IN (SELECT id FROM memories WHERE project_id = ?)', [projectId]);
        await tx.exec('DELETE FROM memories WHERE project_id = ?', [projectId]);
      }
      for (const snapshot of snapshots) {
        // 入れ子のtransactionはsavepointになり、失敗したmemoryの書き込みだけを戻す。
        // DO SQLiteはSQLのSAVEPOINTを拒否するため、IndexStoreのtransactionで表す。
        try {
          await tx.transaction((inner) => insertMemoryIndex(inner, snapshot.projectId, snapshot.key, snapshot.raw, snapshot.memory));
        } catch {
          console.warn('reindex skipped ' + snapshot.memory.name + ' in project ' + snapshot.projectId);
        }
      }
    });
  }

  async reindex(projectId?: string): Promise<void> {
    const target = projectId === undefined ? undefined : this.requireProject(projectId);
    return this.mutex.run(target ?? SHARED_PROJECT_ID, () => this.reindexUnlocked(target));
  }

  async applyMutationAsync(request: MutationRequest): Promise<MutationResult> {
    const project = this.requireProject(request.project_id);
    return this.withRemoteLock(project, () => this.applyMutationUnlocked({ ...request, project_id: project }));
  }

  private async applyMutationUnlocked(request: MutationRequest): Promise<MutationResult> {
    const project = request.project_id;
    const payloadHash = mutationPayloadHash(request);
    const previousOperation = await this.maintenanceStore.checkOperation(project, request.operation_id, payloadHash);
    if (previousOperation) {
      if (previousOperation.outcome === 'already_applied') await this.reindexUnlocked(project);
      return previousOperation;
    }

    const store = await this.index();
    const ids = mutationMemoryIds(request.action);
    const rows = new Map<string, MemoryRow>();
    const current = new Map<string, Memory>();
    const oldRaw = new Map<string, string>();
    for (const id of ids) {
      const row = await selectRow(store, project, id);
      const canonical = await this.metadata.getMemoryIndex(project, id);
      if (!row || !canonical) {
        if (request.action.type === 'restore') throw new MemoryNotFoundError(id);
        return this.mutationConflict(request.operation_id);
      }
      let raw: string;
      try { raw = await this.markdown.read(canonical.content_key); } catch { return this.mutationConflict(request.operation_id); }
      const hash = computeHash(raw);
      if (request.expected_hashes[id] !== hash || canonical.content_hash !== hash) return this.mutationConflict(request.operation_id);
      const memory = parseMemoryString(raw);
      if (memory.id !== id) return this.mutationConflict(request.operation_id);
      rows.set(id, { ...row, file_path: canonical.content_key, content_hash: canonical.content_hash });
      current.set(id, memory);
      oldRaw.set(id, raw);
    }
    if (Object.keys(request.expected_hashes).length !== ids.length || ids.some((id) => !Object.hasOwn(request.expected_hashes, id))) {
      return this.mutationConflict(request.operation_id);
    }
    if (request.action.type === 'create') {
      const existingName = await this.metadata.getNameIndex(project, request.action.input.name);
      if (existingName) return this.mutationConflict(request.operation_id);
    }

    let restoredMemory: Memory | undefined;
    if (request.action.type === 'restore') {
      const restored = await this.maintenanceStore.readRevision(project, request.action.memory_id, request.action.revision_id);
      if (!restored) throw new MemoryNotFoundError(request.action.revision_id);
      restoredMemory = parseMemoryString(restored.body);
    }
    const settings = await this.maintenanceStore.getSettings(project);
    if (request.expected_settings_version !== undefined
      && (settings.version !== request.expected_settings_version || !settings.enabled)) return this.mutationConflict(request.operation_id);
    if (project !== SHARED_PROJECT_ID && request.action.type !== 'restore' && request.expected_settings_version === undefined) {
      return this.mutationConflict(request.operation_id);
    }
    const afterMemories = prepareMutation(request, current, settings, restoredMemory);
    const snapshots: MutationCommitData['after'] = [];
    const revisions: MutationCommitData['revisions'] = [];
    const writtenCurrent = new Set<string>();
    const writtenRevision = new Set<string>();
    let canonicalCommitStarted = false;
    try {
      for (const memory of afterMemories) {
        const previous = rows.get(memory.id);
        const raw = serializeMemory(memory);
        const contentHash = computeHash(raw);
        const key = this.objectKey(project, memory.name, contentHash);
        if (key !== previous?.file_path) {
          let present = false;
          if (this.markdown.head) {
            try {
              await this.markdown.head(key);
              const existing = await this.markdown.read(key);
              if (computeHash(existing) !== contentHash) throw new Error(`immutable memory object hash mismatch: ${key}`);
              present = true;
            } catch (error) {
              if (!(error instanceof Error) || !/not found/i.test(error.message)) throw error;
            }
          }
          if (!present) {
            await this.markdown.write(key, raw, { contentHash });
            writtenCurrent.add(key);
          }
        }
        if (previous) {
          const revisionId = ulid();
          const revisionKey = await this.maintenanceStore.writeRevisionBody(project, memory.id, revisionId, oldRaw.get(memory.id)!);
          writtenRevision.add(revisionKey);
          revisions.push({
            id: revisionId,
            memory_id: memory.id,
            content_key: revisionKey,
            content_hash: computeHash(oldRaw.get(memory.id)!),
            created_at: request.now,
            operation_id: request.operation_id,
            reason_code: request.reason_code,
          });
        }
        snapshots.push({ memory, content_key: key, content_hash: contentHash });
      }
      const result: MutationResult = {
        operation_id: request.operation_id,
        outcome: 'applied',
        memory_ids: afterMemories.map((memory) => memory.id),
        revision_ids: revisions.map((revision) => revision.id),
      };
      const data: MutationCommitData = {
        request,
        payload_hash: payloadHash,
        before_hashes: request.expected_hashes,
        after: snapshots,
        revisions,
        event: {
          operation_id: request.operation_id,
          project_id: project,
          memory_ids: result.memory_ids,
          revision_ids: result.revision_ids,
          action: request.action.type,
          reason_code: request.reason_code,
          created_at: request.now,
        },
        result,
      };
      canonicalCommitStarted = true;
      const committed = await this.maintenanceStore.commitMutation(data);
      if (committed.outcome !== 'applied') {
        await this.cleanupMutationObjects(writtenCurrent, writtenRevision);
        return committed;
      }
      try {
        await this.writeMutationToCache(store, project, rows, snapshots);
      } catch (cacheError) {
        try {
          await this.reindexUnlocked(project, store);
        } catch (reindexError) {
          throw new AggregateError([cacheError, reindexError], 'mutation committed but cache rebuild failed');
        }
      }
      return committed;
    } catch (error) {
      if (canonicalCommitStarted) {
        const committed = await this.maintenanceStore.checkOperation(project, request.operation_id, payloadHash).catch(() => null);
        if (committed?.outcome === 'already_applied') {
          await this.reindexUnlocked(project, store);
          return committed;
        }
      }
      await this.cleanupMutationObjects(writtenCurrent, writtenRevision);
      throw error;
    }
  }

  private async writeMutationToCache(
    store: IndexStore,
    projectId: string,
    previousRows: Map<string, MemoryRow>,
    snapshots: MutationCommitData['after'],
  ): Promise<void> {
    await store.transaction(async (tx) => {
      for (const snapshot of snapshots) {
        const memory = snapshot.memory;
        const previous = previousRows.get(memory.id);
        if (!previous) {
          await insertMemoryIndex(tx, projectId, snapshot.content_key, await this.markdown.read(snapshot.content_key), memory);
          continue;
        }
        const fts = await tx.query<{ rowid: number }>('SELECT rowid FROM memories WHERE id = ?', [memory.id]);
        await tx.exec(`UPDATE memories SET name = ?, type = ?, description = ?, body_chars = ?, file_path = ?, content_hash = ?,
          status = ?, last_reviewed_at = ?, next_review_at = ?, archived_at = ?, archive_reason = ?, archived_by = ?,
          created_at = ?, updated_at = ? WHERE id = ?`, [
          memory.name, memory.type, memory.description, bodyChars(memory.body), snapshot.content_key, snapshot.content_hash,
          memory.status ?? 'active', memory.last_reviewed_at ?? null, memory.next_review_at ?? null,
          memory.archived_at ?? null, memory.archive_reason ?? null, memory.archived_by ?? null,
          memory.created_at, memory.updated_at, memory.id,
        ]);
        if (fts[0]) await tx.exec('DELETE FROM memories_fts WHERE rowid = ?', [fts[0].rowid]);
        await tx.exec('DELETE FROM tags WHERE memory_id = ?', [memory.id]);
        await tx.exec('DELETE FROM links WHERE src_id = ?', [memory.id]);
        await tx.exec('DELETE FROM supersedes WHERE src_id = ?', [memory.id]);
        await applyMemoryKg(tx, projectId, memory.id, memory);
        if ((memory.status ?? 'active') === 'active') {
          await insertCollections(tx, memory);
          await insertFts(tx, memory);
        }
      }
    });
  }

  private async cleanupMutationObjects(currentKeys: Set<string>, revisionKeys: Set<string>): Promise<void> {
    await Promise.all([...currentKeys, ...revisionKeys].map(async (key) => {
      try { await this.markdown.remove(key); } catch { /* an unreferenced object can be collected later */ }
    }));
  }

  private mutationConflict(operationId: string): MutationResult {
    return { operation_id: operationId, outcome: 'conflict', memory_ids: [], revision_ids: [] };
  }

  listRevisionsAsync(projectId: string, memoryId: string) {
    return this.maintenanceStore.listRevisions(this.requireProject(projectId), memoryId);
  }

  saveAsync(projectId: string, input: SaveInput): Promise<Memory> {
    return this.withRemoteLock(projectId, () => this.save(projectId, input));
  }

  updateAsync(projectId: string, idOrName: string, patch: UpdateInput): Promise<Memory> {
    return this.withRemoteLock(projectId, () => this.update(projectId, idOrName, patch));
  }

  forgetAsync(projectId: string, idOrName: string, reason?: string): Promise<void> {
    return this.withRemoteLock(projectId, () => this.forget(projectId, idOrName, reason));
  }

  linkMemoriesAsync(projectId: string, src: string, dstName: string): Promise<Memory> {
    return this.withRemoteLock(projectId, () => this.linkMemories(projectId, src, dstName));
  }

  renameAsync(projectId: string, oldName: string, newName: string): Promise<Memory> {
    return this.withRemoteLock(projectId, () => this.rename(projectId, oldName, newName));
  }

  close(): void {
    this.closed = true;
    void this.indexPromise.then((store) => store.close?.()).catch(() => undefined);
  }
}
