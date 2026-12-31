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
