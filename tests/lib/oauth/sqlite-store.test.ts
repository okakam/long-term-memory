import { SqliteOAuthStore } from '@/lib/oauth/sqlite-store';

import { defineOAuthStoreContract } from '../../contracts/oauth-store.contract';
import { openAuthDb } from '../../support/auth-db';

defineOAuthStoreContract('SQLite (better-sqlite3)', async () => new SqliteOAuthStore(openAuthDb()));
