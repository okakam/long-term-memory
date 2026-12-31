import { defineSemanticSearchContract } from '../../contracts/semantic-search.contract';
import { localServiceEnv } from '../../support/local-service-env';

defineSemanticSearchContract('SQLite cache + FakeFirestore', localServiceEnv);
