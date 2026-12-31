import { describe, expect, test } from 'vitest';

import type { AuthStoreLike, TokenRecord } from '@/lib/auth/sql-store';

/** SQLのAuthStore契約。ルート(better-sqlite3)とworkerd(D1)で実行する。openは空のstoreを返す。 */
export type AuthStoreOpener = () => Promise<AuthStoreLike>;

function token(overrides: Partial<TokenRecord> = {}): TokenRecord {
  return {
    id: 'token-1', user_id: 'user-1', token_hash: 'a'.repeat(64), token_prefix: 'ltm_pat_aaaa', label: 'CI', audience: 'mcp',
    created_at: '2026-12-20T00:00:00.000Z', last_used_at: null, expires_at: null, revoked_at: null,
    ...overrides,
  };
}

export function defineAuthStoreContract(name: string, open: AuthStoreOpener): void {
  const run = async (fn: (store: AuthStoreLike) => Promise<void>): Promise<void> => {
    const store = await open();
    try {
      await fn(store);
    } finally {
      await store.close?.();
    }
  };

  describe(`AuthStore契約: ${name}`, () => {
    test('createProjectはprojectとowner membershipを同時に作る', () => run(async (store) => {
      await store.createProject('alpha', 'user-1', '2026-12-20T00:00:00.000Z');
      await expect(store.getProject('alpha')).resolves.toEqual({
        project_id: 'alpha', owner_user_id: 'user-1', created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z',
      });
      await expect(store.getMembership('alpha', 'user-1')).resolves.toEqual({ project_id: 'alpha', user_id: 'user-1', role: 'owner' });
      await expect(store.listAccessibleProjects('user-1')).resolves.toMatchObject([{ project_id: 'alpha', role: 'owner' }]);
    }));

    test('既存projectのcreateProjectは失敗し、別ownerのmembershipを残さない', () => run(async (store) => {
      await store.createProject('alpha', 'user-1');
      await expect(store.createProject('alpha', 'user-2')).rejects.toThrow();
      await expect(store.getMembership('alpha', 'user-2')).resolves.toBeNull();
      await expect(store.getProject('alpha')).resolves.toMatchObject({ owner_user_id: 'user-1' });
    }));

    test('memberの追加・role変更・削除', () => run(async (store) => {
      await store.createProject('alpha', 'user-1');
      await store.addMember('alpha', 'user-2');
      await store.setMemberRole('alpha', 'user-2', 'owner');
      await expect(store.listMembers('alpha')).resolves.toEqual([
        { project_id: 'alpha', user_id: 'user-1', role: 'owner' },
        { project_id: 'alpha', user_id: 'user-2', role: 'owner' },
      ]);
      await store.removeMember('alpha', 'user-2');
      await expect(store.getMembership('alpha', 'user-2')).resolves.toBeNull();
    }));

    test('deleteProjectは対象のprojectとmemberだけを消し、同じ名前で作り直せる', () => run(async (store) => {
      const created = '2026-12-20T00:00:00.000Z';
      await store.createProject('alpha', 'user-1', created);
      await store.addMember('alpha', 'user-2');
      await store.createProject('beta', 'user-1', created);
      await store.deleteProject('alpha', created);
      await expect(store.getProject('alpha')).resolves.toBeNull();
      await expect(store.listMembers('alpha')).resolves.toEqual([]);
      await expect(store.getProject('beta')).resolves.toMatchObject({ owner_user_id: 'user-1' });
      await expect(store.listMembers('beta')).resolves.toHaveLength(1);
      await store.createProject('alpha', 'user-3', '2026-12-21T00:00:00.000Z');
      await expect(store.listMembers('alpha')).resolves.toEqual([{ project_id: 'alpha', user_id: 'user-3', role: 'owner' }]);
    }));

    test('deleteProjectはcreated_atが違えば何も消さない', () => run(async (store) => {
      await store.createProject('alpha', 'user-1', '2026-12-21T00:00:00.000Z');
      await store.deleteProject('alpha', '2026-12-20T00:00:00.000Z');
      await expect(store.getProject('alpha')).resolves.not.toBeNull();
      await expect(store.listMembers('alpha')).resolves.toHaveLength(1);
    }));

    test('PATは本人だけが失効でき、失効時刻を記録する', () => run(async (store) => {
      await store.insertToken(token());
      await expect(store.findTokenByHash('a'.repeat(64))).resolves.toMatchObject({ id: 'token-1', revoked_at: null });
      await store.touchToken('token-1', '2026-12-20T01:00:00.000Z');
      await expect(store.revokeToken('user-2', 'token-1', '2026-12-20T02:00:00.000Z')).resolves.toBe(false);
      await expect(store.revokeToken('user-1', 'missing', '2026-12-20T02:00:00.000Z')).resolves.toBe(false);
      await expect(store.revokeToken('user-1', 'token-1', '2026-12-20T02:00:00.000Z')).resolves.toBe(true);
      const [listed] = await store.listTokens('user-1');
      expect(listed).toMatchObject({ id: 'token-1', last_used_at: '2026-12-20T01:00:00.000Z', revoked_at: '2026-12-20T02:00:00.000Z' });
      expect(listed).not.toHaveProperty('token_hash');
    }));
  });
}
