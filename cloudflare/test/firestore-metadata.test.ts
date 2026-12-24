import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';

import { defineFirestoreMetadataContract } from '../../tests/contracts/firestore-metadata.contract';
import { DoDocumentGateway } from '../src/storage/do-document-gateway';

let counter = 0;

defineFirestoreMetadataContract('DoDocumentGateway (Durable Object SQLite)', async (fn) => {
  const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(`metadata-contract-${counter++}`));
  await runInDurableObject(stub, (_instance, state) => fn(new DoDocumentGateway(state.storage)));
});
