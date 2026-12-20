import type { IndexStore } from '@/lib/storage/contracts';

// Workers-safe: schema SQLの文字列を受け取ってIndexStoreへ適用する。
// Node(Cloud Run・ローカル)では`migrate.ts`がschema.sqlをfsで読んで呼ぶ。
// WorkersではText moduleとしてimportしたschema.sqlを渡す。

export const CURRENT_VERSION = 7;

export const REBUILDABLE_TABLES = [
  'entity_edges', 'entity_aliases', 'memory_entities', 'entities',
  'supersedes', 'links', 'tags', 'memories_fts', 'memories',
] as const;

type VersionRow = { version: number };

export function splitStatements(sql: string): string[] {
  return sql.split(/;\s*\n/)
    .map((statement) => statement
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim())
    .filter((statement) => statement.length > 0);
}

export async function migrateIndexStore(store: IndexStore, schemaSql: string): Promise<void> {
  const statements = splitStatements(schemaSql);
  await store.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)');
  const rows = await store.query<VersionRow>('SELECT version FROM schema_version LIMIT 1');
  const row = rows[0];
  await store.transaction(async (tx) => {
    if (row && row.version !== CURRENT_VERSION) {
      for (const table of REBUILDABLE_TABLES) await tx.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    for (const statement of statements) await tx.exec(statement);
    if (row) await tx.exec('UPDATE schema_version SET version = ?', [CURRENT_VERSION]);
    else await tx.exec('INSERT INTO schema_version (version) VALUES (?)', [CURRENT_VERSION]);
  });
}
