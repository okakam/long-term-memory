import { defineMemorySearchContract } from '../../contracts/memory-search.contract';
import { localServiceEnv } from '../../support/local-service-env';

defineMemorySearchContract('SQLite cache + FakeFirestore', localServiceEnv);
