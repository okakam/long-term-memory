import type { IndexStore } from '@/lib/storage/contracts';

import type { CloudMemoryServiceContractEnv } from '../contracts/cloud-memory-service.contract';
import { FailOnceGateway, FakeFirestore } from '../contracts/fakes';
import { openLocalDb } from './local-index';

/** `CloudMemoryService`の契約testをルートで実行する環境(better-sqlite3 + FakeFirestore)。 */
export const localServiceEnv: CloudMemoryServiceContractEnv = {
  ephemeralIndex: true,
  async run(fn) {
    const indexes: Array<{ close(): void }> = [];
    try {
      await fn({
        async newIndex(): Promise<IndexStore> {
          const index = openLocalDb();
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
};
