import { afterEach, expect, test, vi } from 'vitest';

import { assertProjectAccess, AuthorizationError } from '@/lib/auth/access-core';
import type { MemberRecord } from '@/lib/auth/sql-store';

afterEach(() => {
  vi.unstubAllEnvs();
});

function storeWith(...members: MemberRecord[]) {
  return {
    getMembership: vi.fn(async (projectId: string, userId: string) =>
      members.find((item) => item.project_id === projectId && item.user_id === userId) ?? null),
  };
}

const owner: MemberRecord = { project_id: 'alpha', user_id: 'owner-1', role: 'owner' };
const member: MemberRecord = { project_id: 'alpha', user_id: 'member-1', role: 'member' };

test('注入したstoreで、呼び出したprojectとuserのmembershipを確認する', async () => {
  const store = storeWith(owner, member);
  await assertProjectAccess({ userId: 'member-1' }, 'alpha', 'read', store);
  expect(store.getMembership).toHaveBeenCalledWith('alpha', 'member-1');
});

test.each([
  ['owner', 'owner-1', 'read', true],
  ['owner', 'owner-1', 'write', true],
  ['owner', 'owner-1', 'maintain', true],
  ['member', 'member-1', 'read', true],
  ['member', 'member-1', 'write', true],
  ['member', 'member-1', 'maintain', false],
  ['non-member', 'other-1', 'read', false],
  ['non-member', 'other-1', 'write', false],
  ['non-member', 'other-1', 'maintain', false],
] as const)('%s(%s)の%sは許可=%s', async (_role, userId, action, allowed) => {
  const result = assertProjectAccess({ userId }, 'alpha', action, storeWith(owner, member));
  if (allowed) await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toBeInstanceOf(AuthorizationError);
});

test('__shared__はread-onlyで、maintainはcurator UIDだけに許可し、membershipを読まない', async () => {
  vi.stubEnv('LTM_CURATOR_USER_ID', 'curator-1');
  const store = storeWith();
  await expect(assertProjectAccess({ userId: 'anyone' }, '__shared__', 'read', store)).resolves.toBeUndefined();
  await expect(assertProjectAccess({ userId: 'curator-1' }, '__shared__', 'maintain', store)).resolves.toBeUndefined();
  await expect(assertProjectAccess({ userId: 'curator-1' }, '__shared__', 'write', store)).rejects.toThrow('shared scope is read-only');
  await expect(assertProjectAccess({ userId: 'anyone' }, '__shared__', 'maintain', store)).rejects.toMatchObject({ status: 403 });
  expect(store.getMembership).not.toHaveBeenCalled();
});

test('不正なproject IDはstoreを読む前に拒否する', async () => {
  const store = storeWith(owner);
  await expect(assertProjectAccess({ userId: 'owner-1' }, 'Bad ID', 'read', store)).rejects.toMatchObject({ name: 'SlugError' });
  expect(store.getMembership).not.toHaveBeenCalled();
});
