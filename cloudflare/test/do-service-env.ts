import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';

import type { CloudMemoryServiceContractEnv } from '../../tests/contracts/cloud-memory-service.contract';
import { FailOnceGateway } from '../../tests/contracts/fakes';
import { DoDocumentGateway } from '../src/storage/do-document-gateway';
import { DoSqlIndexStore } from '../src/storage/do-sql-index';

/** `CloudMemoryService`の契約testをworkerdで実行する環境。各testは新しいDOを使う(schemaはconstructorで適用済み)。 */
export const doServiceEnv: CloudMemoryServiceContractEnv = {
  ephemeralIndex: false,
  async run(fn) {
    const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(`service-contract-${crypto.randomUUID()}`));
    await runInDurableObject(stub, (_instance, state) => fn({
      newIndex: async () => new DoSqlIndexStore(state.storage),
      newGateway: () => new FailOnceGateway(new DoDocumentGateway(state.storage)),
    }));
  },
};
