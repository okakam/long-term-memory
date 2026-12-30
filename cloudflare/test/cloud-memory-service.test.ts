import { defineCloudMemoryServiceContract } from '../../tests/contracts/cloud-memory-service.contract';
import { doServiceEnv } from './do-service-env';

defineCloudMemoryServiceContract('Durable Object SQLite', doServiceEnv);
