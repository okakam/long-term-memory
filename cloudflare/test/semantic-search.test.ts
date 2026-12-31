import { defineSemanticSearchContract } from '../../tests/contracts/semantic-search.contract';
import { doServiceEnv } from './do-service-env';

defineSemanticSearchContract('Durable Object SQLite', doServiceEnv);
