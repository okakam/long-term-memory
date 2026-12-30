import { defineCloudMemoryServiceContract } from '../../contracts/cloud-memory-service.contract';
import { localServiceEnv } from '../../support/local-service-env';

defineCloudMemoryServiceContract('SQLite cache + FakeFirestore', localServiceEnv);
