// test専用の認証DB。本番はD1で、schemaは`cloudflare/migrations/`が適用する(`0001_auth.sql`は同じDDL)。
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { LocalIndexStore } from './local-index';

const AUTH_SCHEMA_SQL = readFileSync(resolve(import.meta.dirname, '../../src/lib/auth/schema.sql'), 'utf8');

/** `src/lib/auth/schema.sql`を適用した空のDBを開く。 */
export function openAuthDb(): LocalIndexStore {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(AUTH_SCHEMA_SQL);
  return new LocalIndexStore(db);
}
