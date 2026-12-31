CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY
);

-- Deletion markers prevent a storage delete failure from resurrecting a forgotten
-- memory during a later remote reindex. They are metadata, not soft-deleted
-- memories, and are intentionally preserved when rebuildable index tables reset.
CREATE TABLE IF NOT EXISTS memory_tombstones (
  project_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  PRIMARY KEY (project_id, file_path)
);

CREATE INDEX IF NOT EXISTS idx_memory_tombstones_memory ON memory_tombstones(memory_id);

CREATE TABLE IF NOT EXISTS memories (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL,
  name         TEXT NOT NULL,
  type         TEXT NOT NULL,
  description  TEXT NOT NULL,
  body_chars   INTEGER NOT NULL DEFAULT 0,
  file_path    TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active',
  last_reviewed_at TEXT,
  next_review_at   TEXT,
  archived_at      TEXT,
  archive_reason   TEXT,
  archived_by      TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  UNIQUE(project_id, name)
);

CREATE TABLE IF NOT EXISTS tags (
  memory_id TEXT NOT NULL,
  tag       TEXT NOT NULL,
  PRIMARY KEY (memory_id, tag),
  FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS links (
  src_id   TEXT NOT NULL,
  dst_name TEXT NOT NULL,
  PRIMARY KEY (src_id, dst_name),
  FOREIGN KEY (src_id) REFERENCES memories(id) ON DELETE CASCADE
);

-- Supersession is deliberately NOT stored in links: links are PPR graph edges
-- (ASSOC_WEIGHTS.manualLink = 2.0), so folding supersedes into them would
-- silently change associative recall.
CREATE TABLE IF NOT EXISTS supersedes (
  src_id   TEXT NOT NULL,
  dst_name TEXT NOT NULL,
  PRIMARY KEY (src_id, dst_name),
  FOREIGN KEY (src_id) REFERENCES memories(id) ON DELETE CASCADE
);

-- trigram: substring matching that works for CJK (unicode61 indexed a whole
--   run of kanji/kana as a single token, so Japanese barely matched).
-- contentless_delete=1: lets us DELETE FROM memories_fts WHERE rowid = ?
--   instead of the fragile "reconstruct the old row and INSERT ('delete')" pattern.
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  name, description, body, content='', contentless_delete=1, tokenize='trigram'
);

CREATE INDEX IF NOT EXISTS idx_memories_project_type ON memories(project_id, type);
CREATE INDEX IF NOT EXISTS idx_memories_project_status_type ON memories(project_id, status, type);
CREATE INDEX IF NOT EXISTS idx_tags_tag ON tags(tag);
CREATE INDEX IF NOT EXISTS idx_supersedes_dst ON supersedes(dst_name);

CREATE TABLE IF NOT EXISTS entities (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  name        TEXT NOT NULL,
  UNIQUE(project_id, name)
);

CREATE TABLE IF NOT EXISTS entity_aliases (
  entity_id   TEXT NOT NULL,
  alias       TEXT NOT NULL,
  asserted_by TEXT NOT NULL,
  PRIMARY KEY (entity_id, alias, asserted_by),
  FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE,
  FOREIGN KEY (asserted_by) REFERENCES memories(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS memory_entities (
  memory_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  PRIMARY KEY (memory_id, entity_id),
  FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS entity_edges (
  src_entity_id TEXT NOT NULL,
  dst_entity_id TEXT NOT NULL,
  relation      TEXT NOT NULL,
  asserted_by   TEXT NOT NULL,
  PRIMARY KEY (src_entity_id, dst_entity_id, relation, asserted_by),
  FOREIGN KEY (src_entity_id) REFERENCES entities(id) ON DELETE CASCADE,
  FOREIGN KEY (dst_entity_id) REFERENCES entities(id) ON DELETE CASCADE,
  FOREIGN KEY (asserted_by)   REFERENCES memories(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_entities_project_name ON entities(project_id, name);
CREATE INDEX IF NOT EXISTS idx_memory_entities_entity ON memory_entities(entity_id);
CREATE INDEX IF NOT EXISTS idx_entity_aliases_asserted ON entity_aliases(asserted_by);
CREATE INDEX IF NOT EXISTS idx_entity_edges_asserted ON entity_edges(asserted_by);
CREATE INDEX IF NOT EXISTS idx_entity_edges_src ON entity_edges(src_entity_id);
CREATE INDEX IF NOT EXISTS idx_entity_edges_dst ON entity_edges(dst_entity_id);

-- Maintenance settings, audit events, operation idempotency and revision pointers
-- are durable metadata. Revision Markdown bodies live outside the rebuildable index.
CREATE TABLE IF NOT EXISTS maintenance_settings (
  project_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL,
  review_days TEXT NOT NULL,
  session_archive_days INTEGER NOT NULL,
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_revisions (
  project_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  content_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  PRIMARY KEY(project_id, memory_id, revision_id)
);

CREATE INDEX IF NOT EXISTS idx_memory_revisions_key ON memory_revisions(content_key);
CREATE INDEX IF NOT EXISTS idx_memory_revisions_memory ON memory_revisions(project_id, memory_id, created_at);

CREATE TABLE IF NOT EXISTS maintenance_events (
  project_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  memory_ids TEXT NOT NULL,
  revision_ids TEXT NOT NULL,
  action TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id, operation_id)
);

CREATE TABLE IF NOT EXISTS maintenance_operations (
  project_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  outcome TEXT NOT NULL,
  memory_ids TEXT NOT NULL,
  revision_ids TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id, operation_id)
);

CREATE TABLE IF NOT EXISTS maintenance_link_observations (
  project_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  dst_name TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY(project_id, memory_id, dst_name)
);

CREATE INDEX IF NOT EXISTS idx_maintenance_link_observations_memory
  ON maintenance_link_observations(project_id, memory_id);

-- 意味検索のベクトル。作り直しに費用がかかるので、検索indexの再構築(REBUILDABLE_TABLES)では消さない。
-- reindexはmemoriesを消して入れ直すため、memoriesへの外部キーを付けない。
-- content_hashは記憶file全体、input_hashは変換した入力(名前・説明・本文)のhash。vectorはFloat32のlittle endian。
CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  vector BLOB NOT NULL
);
