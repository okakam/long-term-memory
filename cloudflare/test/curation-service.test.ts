import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';

import { FirestoreCurationStore } from '@/lib/curation/firestore-store';

import { defineCurationServiceContract } from '../../tests/contracts/curation-service.contract';
import { DoDocumentGateway } from '../src/storage/do-document-gateway';

let counter = 0;

defineCurationServiceContract('FirestoreCurationStore + DoDocumentGateway', async (fn) => {
  const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(`curation-contract-${counter++}`));
  await runInDurableObject(stub, (_instance, state) => fn(new FirestoreCurationStore(new DoDocumentGateway(state.storage))));
});
