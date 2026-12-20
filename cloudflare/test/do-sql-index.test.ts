import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';

import { defineIndexStoreContract } from '../../tests/contracts/index-store.contract';
import { DoSqlIndexStore } from '../src/storage/do-sql-index';

let counter = 0;

defineIndexStoreContract('DoSqlIndexStore (Durable Object SQLite)', async (fn) => {
  const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(`index-contract-${counter++}`));
  await runInDurableObject(stub, (_instance, state) => fn(new DoSqlIndexStore(state.storage)));
});
