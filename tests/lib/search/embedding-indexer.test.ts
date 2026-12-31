import { defineEmbeddingIndexerContract } from '../../contracts/embedding-indexer.contract';
import { localServiceEnv } from '../../support/local-service-env';

defineEmbeddingIndexerContract('SQLite cache + FakeFirestore', localServiceEnv);
