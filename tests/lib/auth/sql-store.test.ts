import { AuthStore } from '@/lib/auth/sql-store';

import { defineAuthStoreContract } from '../../contracts/auth-store.contract';
import { openAuthDb } from '../../support/auth-db';

defineAuthStoreContract('SQLite (better-sqlite3)', async () => new AuthStore(openAuthDb()));
