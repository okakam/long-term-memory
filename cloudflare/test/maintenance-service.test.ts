import { defineMaintenanceServiceContract } from '../../tests/contracts/maintenance-service.contract';
import { doServiceEnv } from './do-service-env';

defineMaintenanceServiceContract('Durable Object SQLite', doServiceEnv);
