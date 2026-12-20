import { resolveStorageMode } from '@/lib/storage/contracts';
import { openAuthDb } from './connection';
import { FirestoreAuthStore } from './firestore-store';
import { createFirestoreMetadataStore } from '@/lib/storage/firestore-admin';
import { AuthStore, type AuthStoreLike } from './sql-store';

export { AuthStore } from './sql-store';
export type { AuthStoreLike, MemberRecord, ProjectRecord, TokenRecord } from './sql-store';

let storePromise: Promise<AuthStoreLike> | null = null;
let testStore: AuthStoreLike | null = null;

export async function getAuthStore(): Promise<AuthStoreLike> {
  if (testStore) return testStore;
  if (!storePromise) {
    if (resolveStorageMode() === 'cloud') {
      storePromise = Promise.resolve(new FirestoreAuthStore(createFirestoreMetadataStore()));
    } else {
      storePromise = openAuthDb().then((db) => new AuthStore(db));
    }
  }
  return storePromise;
}

export function setAuthStoreForTests(store: AuthStoreLike): void {
  testStore = store;
  storePromise = Promise.resolve(store);
}

export async function resetAuthStoreForTests(): Promise<void> {
  const current = testStore ?? (storePromise ? await storePromise.catch(() => null) : null);
  testStore = null;
  storePromise = null;
  if (current) await current.close?.();
}
