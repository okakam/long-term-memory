import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  establishSession: vi.fn(async () => undefined),
}));

vi.mock('../src/firebase-client', () => ({
  establishSession: mocks.establishSession,
  signInWithGoogle: vi.fn(),
}));

import { completeFirebaseAuth } from '../src/components/FirebaseAuthForm';

afterEach(() => {
  mocks.establishSession.mockClear();
});

test('Firebase session確立後はOAuth continuationへ遷移し、更新する', async () => {
  const router = { push: vi.fn(), refresh: vi.fn() };
  const credential = {} as Parameters<typeof completeFirebaseAuth>[0];
  await completeFirebaseAuth(credential, '/oauth/authorize?oauth_transaction=ltm_oatx_test', router);

  expect(mocks.establishSession).toHaveBeenCalledWith(credential);
  expect(router.push).toHaveBeenCalledWith('/oauth/authorize?oauth_transaction=ltm_oatx_test');
  expect(router.refresh).toHaveBeenCalledOnce();
});

test('continuationがなければ通常ログインと同じくrootへ遷移する', async () => {
  const router = { push: vi.fn(), refresh: vi.fn() };
  const credential = {} as Parameters<typeof completeFirebaseAuth>[0];
  await completeFirebaseAuth(credential, null, router);
  expect(router.push).toHaveBeenCalledWith('/');
});
