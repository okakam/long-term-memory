import { defineIndexStoreContract } from '../contracts/index-store.contract';
import { openLocalDb } from '../support/local-index';

defineIndexStoreContract('LocalIndexStore (better-sqlite3)', async (fn) => {
  const store = openLocalDb();
  try {
    await fn(store);
  } finally {
    store.close();
  }
});
