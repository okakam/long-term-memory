import { fetchPublicSource } from '@/lib/maintenance/source-fetcher';
import type { MaintenanceMemorySource } from '@/lib/maintenance/store';
import { MaintenanceServiceCore, type MaintenanceServiceOptions } from './service-core';

export * from './service-core';

/** Cloud Run用。`fetchSource`を省略したときはDNS解決とIP固定を行う`fetchPublicSource`を使う。 */
export class MaintenanceService extends MaintenanceServiceCore {
  constructor(source: MaintenanceMemorySource, options: MaintenanceServiceOptions = {}) {
    super(source, { ...options, fetchSource: options.fetchSource ?? fetchPublicSource });
  }
}
