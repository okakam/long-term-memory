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

/**
 * 既定storeへ委譲するAuthStoreLike。各methodの呼び出し時に`getAuthStore()`を解決するので、
 * 注入先(MCPのToolContext等)へ渡しても、必要になるまでstoreを開かず、test用の差し替えにも従う。
 */
export const defaultAuthStore: AuthStoreLike = {
  createProject: async (...args) => (await getAuthStore()).createProject(...args),
  getProject: async (...args) => (await getAuthStore()).getProject(...args),
  getMembership: async (...args) => (await getAuthStore()).getMembership(...args),
  listAccessibleProjects: async (...args) => (await getAuthStore()).listAccessibleProjects(...args),
  addMember: async (...args) => (await getAuthStore()).addMember(...args),
  removeMember: async (...args) => (await getAuthStore()).removeMember(...args),
  setMemberRole: async (...args) => (await getAuthStore()).setMemberRole(...args),
  listMembers: async (...args) => (await getAuthStore()).listMembers(...args),
  insertToken: async (...args) => (await getAuthStore()).insertToken(...args),
  findTokenByHash: async (...args) => (await getAuthStore()).findTokenByHash(...args),
  touchToken: async (...args) => (await getAuthStore()).touchToken(...args),
  revokeToken: async (...args) => (await getAuthStore()).revokeToken(...args),
  listTokens: async (...args) => (await getAuthStore()).listTokens(...args),
};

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
