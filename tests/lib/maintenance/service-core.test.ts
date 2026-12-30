import { defineMaintenanceServiceContract } from '../../contracts/maintenance-service.contract';
import { localServiceEnv } from '../../support/local-service-env';

defineMaintenanceServiceContract('SQLite cache + FakeFirestore', localServiceEnv);
