import { defineMemorySearchContract } from '../../tests/contracts/memory-search.contract';
import { doServiceEnv } from './do-service-env';

defineMemorySearchContract('Durable Object SQLite', doServiceEnv);
