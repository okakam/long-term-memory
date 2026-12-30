import { FirestoreCurationStore } from '@/lib/curation/firestore-store';

import { defineCurationApplyContract, defineCurationServiceContract } from '../../contracts/curation-service.contract';
import { FakeFirestore } from '../../contracts/fakes';
import { localServiceEnv } from '../../support/local-service-env';

defineCurationServiceContract('FirestoreCurationStore + FakeFirestore', (fn) => fn(new FirestoreCurationStore(new FakeFirestore())));
defineCurationApplyContract('SQLite cache + FakeFirestore', localServiceEnv);
