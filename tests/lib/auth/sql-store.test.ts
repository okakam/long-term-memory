import Database from 'better-sqlite3';

import { migrateAuthLocal } from '@/lib/auth/migrate';
import { AuthStore } from '@/lib/auth/sql-store';
import { LocalIndexStore } from '@/lib/storage/local-index';

import { defineAuthStoreContract } from '../../contracts/auth-store.contract';

defineAuthStoreContract('SQLite (better-sqlite3)', async () => {
  const db = new Database(':memory:');
  migrateAuthLocal(db);
  return new AuthStore(new LocalIndexStore(db));
});
