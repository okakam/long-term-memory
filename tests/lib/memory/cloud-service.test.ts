import type { IndexStore } from '@/lib/storage/contracts';
import { openLocalDb } from '@/lib/storage/local-index';

import { defineCloudMemoryServiceContract } from '../../contracts/cloud-memory-service.contract';
import { FailOnceGateway, FakeFirestore } from '../../contracts/fakes';

defineCloudMemoryServiceContract('SQLite cache + FakeFirestore', {
  ephemeralIndex: true,
  async run(fn) {
    const indexes: Array<{ close(): void }> = [];
    try {
      await fn({
        async newIndex(): Promise<IndexStore> {
          const index = openLocalDb(':memory:');
          indexes.push(index);
          return index;
        },
        newGateway: () => new FailOnceGateway(new FakeFirestore()),
      });
    } finally {
      for (const index of indexes) {
        try { index.close(); } catch { /* already closed */ }
      }
    }
  },
});
