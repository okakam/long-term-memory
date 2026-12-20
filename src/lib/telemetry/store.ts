import { resolveStorageMode } from '@/lib/storage/contracts';

import { createFirestoreTelemetryStore } from './firestore-store';
import { TelemetryStore, type TelemetryStoreLike } from './store-core';

export * from './store-core';

let singleton: TelemetryStoreLike | null = null;
let testStore: TelemetryStoreLike | null = null;

export function getTelemetryStore(): TelemetryStoreLike {
  if (testStore) return testStore;
  if (!singleton) singleton = resolveStorageMode() === 'cloud' ? createFirestoreTelemetryStore() : TelemetryStore.openDefault();
  return singleton;
}

/**
 * 既定storeへ委譲するTelemetryStoreLike。各methodの呼び出し時に`getTelemetryStore()`を解決するので、
 * store生成の失敗も記録関数のtry内で起き、MCP応答へ伝わらない。test用の差し替えにも従う。
 */
export const defaultTelemetryStore: TelemetryStoreLike = {
  recordToolCall: (event) => getTelemetryStore().recordToolCall(event),
  recordConnect: (event) => getTelemetryStore().recordConnect(event),
  rows: (options) => getTelemetryStore().rows(options),
  close: () => getTelemetryStore().close(),
};

export function setTelemetryStoreForTests(store: TelemetryStoreLike): void {
  testStore = store;
}

export function resetTelemetryStore(): void {
  const current = testStore ?? singleton;
  testStore = null;
  singleton = null;
  if (current) void Promise.resolve(current.close()).catch(() => undefined);
}
