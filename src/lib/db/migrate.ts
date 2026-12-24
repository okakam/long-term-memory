import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { IndexStore } from '@/lib/storage/contracts';
import { CURRENT_VERSION, REBUILDABLE_TABLES, migrateIndexStore, splitStatements } from '@/lib/db/migrate-core';

export { CURRENT_VERSION, REBUILDABLE_TABLES, splitStatements } from '@/lib/db/migrate-core';

type LocalDatabase = Database.Database;
type VersionRow = { version: number };

function schemaSql(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(join(here, 'schema.sql'), 'utf8');
}

function schemaStatements(): string[] {
  return splitStatements(schemaSql());
}

function applySchemaLocal(db: LocalDatabase): void {
  for (const statement of schemaStatements()) db.exec(statement);
}

function dropRebuildableLocal(db: LocalDatabase): void {
  for (const table of REBUILDABLE_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
}

function migrateLocal(db: LocalDatabase): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)');
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as VersionRow | undefined;
  const apply = db.transaction(() => {
    if (row && row.version !== CURRENT_VERSION) dropRebuildableLocal(db);
    applySchemaLocal(db);
    if (row) db.prepare('UPDATE schema_version SET version = ?').run(CURRENT_VERSION);
    else db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(CURRENT_VERSION);
  });
  apply();
}

function isIndexStore(value: LocalDatabase | IndexStore): value is IndexStore {
  return typeof (value as IndexStore).query === 'function'
    && typeof (value as IndexStore).transaction === 'function';
}

export function migrate(db: LocalDatabase): void;
export function migrate(db: IndexStore): Promise<void>;
export function migrate(db: LocalDatabase | IndexStore): void | Promise<void> {
  return isIndexStore(db) ? migrateIndexStore(db, schemaSql()) : migrateLocal(db);
}
