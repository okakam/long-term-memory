import { defineEmbeddingIndexerContract } from '../../tests/contracts/embedding-indexer.contract';
import { doServiceEnv } from './do-service-env';

defineEmbeddingIndexerContract('Durable Object SQLite', doServiceEnv);
