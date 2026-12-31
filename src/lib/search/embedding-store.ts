import type { IndexStore } from '@/lib/storage/contracts';

import { encodeVector } from './vector';

export interface StoredEmbedding {
  memoryId: string;
  model: string;
  /** 変換した時点の、記憶file全体のhash。 */
  contentHash: string;
  /** 変換した入力(名前・説明・本文)のhash。 */
  inputHash: string;
  vector: Float32Array;
}

/** 変換中に記憶が変わっていたら保存しない。確認と書き込みを1文にし、間に更新が入らないようにする。 */
export async function saveEmbedding(store: IndexStore, item: StoredEmbedding): Promise<void> {
  await store.exec(`INSERT INTO memory_embeddings (memory_id, model, content_hash, input_hash, vector)
    SELECT ?, ?, ?, ?, ? FROM memories WHERE id = ? AND content_hash = ? AND status = 'active'
    ON CONFLICT(memory_id) DO UPDATE SET model = excluded.model, content_hash = excluded.content_hash,
      input_hash = excluded.input_hash, vector = excluded.vector`,
  [item.memoryId, item.model, item.contentHash, item.inputHash, encodeVector(item.vector), item.memoryId, item.contentHash]);
}

/** 今の内容と一致するベクトルが、projectに1件でもあるか。 */
export async function hasUsableEmbedding(store: IndexStore, projectId: string, model: string): Promise<boolean> {
  const rows = await store.query<{ id: string }>(`SELECT m.id FROM memory_embeddings e CROSS JOIN memories m ON m.id = e.memory_id
    WHERE e.model = ? AND e.content_hash = m.content_hash AND m.project_id = ? AND m.status = 'active' LIMIT 1`, [model, projectId]);
  return rows.length > 0;
}

/** 有効な記憶に対応しない行(アーカイブ・削除された記憶)を消す。 */
export async function deleteStaleEmbeddings(store: IndexStore): Promise<void> {
  await store.exec("DELETE FROM memory_embeddings WHERE memory_id NOT IN (SELECT id FROM memories WHERE status = 'active')");
}

export interface PendingEmbedding {
  id: string;
  contentKey: string;
  contentHash: string;
  /** 同じmodelで作った行が残っていれば、その入力のhash。 */
  inputHash: string | null;
}

/** 今の内容に合うベクトルのない記憶。hashの直しだけで済むかもしれないものを先に、更新の新しい順に返す。 */
export function listPendingEmbeddings(store: IndexStore, projectId: string, model: string): Promise<PendingEmbedding[]> {
  return store.query<PendingEmbedding>(`SELECT m.id, m.file_path AS contentKey, m.content_hash AS contentHash, e.input_hash AS inputHash
    FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
    WHERE m.project_id = ? AND m.status = 'active' AND (e.memory_id IS NULL OR e.content_hash != m.content_hash)
    ORDER BY e.memory_id IS NULL, m.updated_at DESC, m.name`, [model, projectId]);
}

/** 入力が変わっていない記憶の`content_hash`だけを直す。 */
export async function refreshContentHash(
  store: IndexStore,
  item: Pick<StoredEmbedding, 'memoryId' | 'model' | 'inputHash' | 'contentHash'>,
): Promise<void> {
  await store.exec(`UPDATE memory_embeddings SET content_hash = ? WHERE memory_id = ? AND model = ? AND input_hash = ?
    AND EXISTS (SELECT 1 FROM memories WHERE id = ? AND content_hash = ? AND status = 'active')`,
  [item.contentHash, item.memoryId, item.model, item.inputHash, item.memoryId, item.contentHash]);
}
