import { openLocalDb } from '@/lib/storage/local-index';
import { defineIndexStoreContract } from '../contracts/index-store.contract';

defineIndexStoreContract('LocalIndexStore (better-sqlite3)', async (fn) => {
  const store = openLocalDb(':memory:');
  try {
    await fn(store);
  } finally {
    store.close();
  }
});
