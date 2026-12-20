import type { CurationStore } from '@/lib/curation/store';
import type { MaintenanceStore } from '@/lib/maintenance/store';

import { CURATION_METHODS, MAINTENANCE_METHOD_ACCESS, type CurationMethod, type MaintenanceMethod } from './methods';

export type ForwardMaintenance = (projectId: string, method: MaintenanceMethod, args: unknown[]) => Promise<unknown>;
export type ForwardCuration = (method: CurationMethod, args: unknown[]) => Promise<unknown>;

/** `applyMutationAsync`の内部手順で、DO RPCでは渡さないmethod。呼ばれたら転送せずに拒否する。 */
const LOCAL_ONLY_MAINTENANCE_METHODS = ['commitMutation', 'writeRevisionBody', 'deleteRevisions'] as const satisfies ReadonlyArray<
  Exclude<keyof MaintenanceStore, MaintenanceMethod>
>;

function unavailable(method: string): () => Promise<never> {
  return () => Promise.reject(new Error(`maintenanceStore.${method} is not available through the memory router`));
}

/** `maintenanceStore`の各methodを、`args[0]`のprojectのDOへ転送する。 */
export function createMaintenanceStoreProxy(forward: ForwardMaintenance): MaintenanceStore {
  const proxy: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const method of Object.keys(MAINTENANCE_METHOD_ACCESS) as MaintenanceMethod[]) {
    proxy[method] = (...args) => Promise.resolve().then(() => {
      if (typeof args[0] !== 'string') throw new Error(`maintenanceStore.${method} requires a project ID`);
      return forward(args[0], method, args);
    });
  }
  for (const method of LOCAL_ONLY_MAINTENANCE_METHODS) proxy[method] = unavailable(method);
  return proxy as unknown as MaintenanceStore;
}

/** `curationStore`の各methodを`__shared__` DOへ転送する。 */
export function createCurationStoreProxy(forward: ForwardCuration): CurationStore {
  const proxy: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const method of Object.keys(CURATION_METHODS) as CurationMethod[]) {
    proxy[method] = (...args) => forward(method, args);
  }
  return proxy as unknown as CurationStore;
}
