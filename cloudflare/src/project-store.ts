import { DurableObject } from 'cloudflare:workers';

import type { Env } from './env';

export interface SqlStats {
  rowsRead: number;
  rowsWritten: number;
}

export interface PocDoc {
  id: string;
  name: string;
  description: string;
  body: string;
}

// 現行のsrc/lib/db/schema.sqlと同じFTS5定義(contentless、trigram)。
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS docs (rowid_ref INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, name TEXT NOT NULL)',
  "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(name, description, body, content='', contentless_delete=1, tokenize='trigram')",
];

// 現行のcloud-service.tsと同じく、記号・空白で語に分け、3文字以上の語だけをFTSに使う。
function ftsTokens(query: string): string[] {
  return query.split(/[^\p{L}\p{N}]+/u).filter((token) => [...token].length >= 3);
}

function ftsQuery(tokens: string[]): string {
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' ');
}

export class ProjectStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
    });
  }

  private run<T extends Record<string, SqlStorageValue>>(stats: SqlStats, sql: string, ...bindings: SqlStorageValue[]): T[] {
    const cursor = this.ctx.storage.sql.exec<T>(sql, ...bindings);
    const rows = cursor.toArray();
    stats.rowsRead += cursor.rowsRead;
    stats.rowsWritten += cursor.rowsWritten;
    return rows;
  }

  private deleteFts(stats: SqlStats, id: string): void {
    const existing = this.run<{ rowid_ref: number }>(stats, 'SELECT rowid_ref FROM docs WHERE id = ?', id)[0];
    if (!existing) return;
    this.run(stats, 'DELETE FROM memories_fts WHERE rowid = ?', existing.rowid_ref);
    this.run(stats, 'DELETE FROM docs WHERE rowid_ref = ?', existing.rowid_ref);
  }

  async putDoc(doc: PocDoc): Promise<SqlStats> {
    const stats: SqlStats = { rowsRead: 0, rowsWritten: 0 };
    this.ctx.storage.transactionSync(() => {
      this.deleteFts(stats, doc.id);
      const [{ rowid_ref }] = this.run<{ rowid_ref: number }>(stats, 'INSERT INTO docs (id, name) VALUES (?, ?) RETURNING rowid_ref', doc.id, doc.name);
      this.run(stats, 'INSERT INTO memories_fts (rowid, name, description, body) VALUES (?, ?, ?, ?)', rowid_ref, doc.name, doc.description, doc.body);
    });
    return stats;
  }

  async removeDoc(id: string): Promise<SqlStats> {
    const stats: SqlStats = { rowsRead: 0, rowsWritten: 0 };
    this.ctx.storage.transactionSync(() => this.deleteFts(stats, id));
    return stats;
  }

  async search(query: string, limit = 20): Promise<{ ids: string[]; stats: SqlStats }> {
    const stats: SqlStats = { rowsRead: 0, rowsWritten: 0 };
    const tokens = ftsTokens(query);
    if (tokens.length === 0) return { ids: [], stats };
    const rows = this.run<{ id: string }>(
      stats,
      'SELECT d.id AS id FROM memories_fts JOIN docs d ON d.rowid_ref = memories_fts.rowid WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT ?',
      ftsQuery(tokens),
      limit,
    );
    return { ids: rows.map((row) => row.id), stats };
  }
}
