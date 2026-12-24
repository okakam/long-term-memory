import Database from 'better-sqlite3';

import { migrateAuthLocal } from '@/lib/auth/migrate';
import { SqliteOAuthStore } from '@/lib/oauth/sqlite-store';
import { LocalIndexStore } from '@/lib/storage/local-index';

import { defineOAuthStoreContract } from '../../contracts/oauth-store.contract';

defineOAuthStoreContract('SQLite (better-sqlite3)', async () => {
  const db = new Database(':memory:');
  migrateAuthLocal(db);
  return new SqliteOAuthStore(new LocalIndexStore(db));
});
