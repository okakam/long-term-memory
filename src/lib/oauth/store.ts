import { resolveStorageMode } from '@/lib/storage/contracts';
import { openAuthDb } from '@/lib/auth/connection';
import { createFirestoreGateway } from '@/lib/storage/firestore-admin';
import { FirestoreOAuthStore } from './firestore-store';
import { SqliteOAuthStore } from './sqlite-store';
import type { OAuthStoreLike } from './store-contract';

export type { OAuthStoreLike } from './store-contract';

let storePromise: Promise<OAuthStoreLike> | null = null;
let testStore: OAuthStoreLike | null = null;

export async function getOAuthStore(): Promise<OAuthStoreLike> {
  if (testStore) return testStore;
  if (!storePromise) {
    if (resolveStorageMode() === 'cloud') {
      storePromise = Promise.resolve(new FirestoreOAuthStore(createFirestoreGateway()));
    } else {
      storePromise = openAuthDb().then((db) => new SqliteOAuthStore(db));
    }
  }
  return storePromise;
}

export function setOAuthStoreForTests(store: OAuthStoreLike): void {
  testStore = store;
  storePromise = Promise.resolve(store);
}

export async function resetOAuthStoreForTests(): Promise<void> {
  const current = testStore ?? (storePromise ? await storePromise.catch(() => null) : null);
  testStore = null;
  storePromise = null;
  if (current) await current.close?.();
}
