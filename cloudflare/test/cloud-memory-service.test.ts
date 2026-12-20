import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';

import { defineCloudMemoryServiceContract } from '../../tests/contracts/cloud-memory-service.contract';
import { FailOnceGateway } from '../../tests/contracts/fakes';
import { DoDocumentGateway } from '../src/storage/do-document-gateway';
import { DoSqlIndexStore } from '../src/storage/do-sql-index';

let counter = 0;

// 各testは新しいDOを使う。schemaはProjectStoreのconstructorで適用済み。
defineCloudMemoryServiceContract('Durable Object SQLite', {
  ephemeralIndex: false,
  async run(fn) {
    const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(`cloud-service-contract-${counter++}`));
    await runInDurableObject(stub, (_instance, state) => fn({
      newIndex: async () => new DoSqlIndexStore(state.storage),
      newGateway: () => new FailOnceGateway(new DoDocumentGateway(state.storage)),
    }));
  },
});
