import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const firebase = vi.hoisted(() => ({
  establishSession: vi.fn(async () => undefined),
  signInWithGoogle: vi.fn(),
  signInWithPassword: vi.fn(async () => ({})),
  signUpWithPassword: vi.fn(),
  signOutFirebase: vi.fn(async () => undefined),
  subscribeFirebaseAuth: vi.fn(),
}));
vi.mock('@/lib/auth/firebase-client', () => firebase);

import { me, open, respond } from './helpers';

async function signInWithPasswordForm() {
  fireEvent.change(await screen.findByLabelText('メールアドレス'), { target: { value: 'user@example.test' } });
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'test-password' } });
  fireEvent.click(screen.getByRole('button', { name: 'ログイン' }));
}

function firebaseSignedIn(signedIn: boolean) {
  firebase.subscribeFirebaseAuth.mockImplementation((callback: (value: boolean) => void) => {
    callback(signedIn);
    return () => undefined;
  });
}

beforeEach(() => firebaseSignedIn(false));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

test('sessionがなければ /sign-in へ移る', async () => {
  respond({ '/api/auth/me': 401 });
  const router = open('/projects');
  await screen.findByRole('heading', { name: 'ログイン' });
  expect(router.state.location.pathname).toBe('/sign-in');
});

test('未定義のURLも、sessionがなければ「見つかりませんでした。」ではなく /sign-in へ移る', async () => {
  respond({ '/api/auth/me': 401 });
  const router = open('/no-such-page');
  await screen.findByRole('heading', { name: 'ログイン' });
  expect(router.state.location.pathname).toBe('/sign-in');
  expect(screen.queryByText('見つかりませんでした。')).toBeNull();
});

test.each([500, 'network-error'] as const)('sessionの確認が%sで失敗したら、ログインへ移さず再試行できる', async (failure) => {
  respond({ '/api/auth/me': failure });
  const router = open('/projects');
  await screen.findByText('読み込みに失敗しました。');
  expect(router.state.location.pathname).toBe('/projects');
  expect(screen.getByRole('button', { name: '再試行' })).toBeTruthy();
  expect(screen.getByRole('navigation', { name: 'メインナビゲーション' })).toBeTruthy();
});

test('「再試行」でsessionの確認からやり直す', async () => {
  respond({ '/api/auth/me': 500 });
  open('/no-such-page');
  await screen.findByText('読み込みに失敗しました。');
  respond({ '/api/auth/me': me });
  fireEvent.click(screen.getByRole('button', { name: '再試行' }));
  await screen.findByText('見つかりませんでした。');
  expect(screen.queryByText('読み込みに失敗しました。')).toBeNull();
});

test('403は権限がないことを表示する', async () => {
  respond({ '/api/auth/me': 403 });
  const router = open('/projects');
  await screen.findByText('このプロジェクトへのアクセス権がありません。');
  expect(router.state.location.pathname).toBe('/projects');
});

test('ログアウト後のrefreshで /sign-in へ移る', async () => {
  firebaseSignedIn(true);
  respond({ '/api/auth/me': me });
  const router = open('/no-such-page');
  await screen.findByText('見つかりませんでした。');
  respond({ '/api/auth/me': 401 });
  fireEvent.click(screen.getByRole('button', { name: 'ログアウト' }));
  await screen.findByRole('heading', { name: 'ログイン' });
  expect(firebase.signOutFirebase).toHaveBeenCalledOnce();
  expect(router.state.location.pathname).toBe('/sign-in');
});

test('OAuthの途中でログインしたら、ページ全体を同意画面へ移す', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  const transaction = `ltm_oatx_${'b'.repeat(43)}`;
  const router = open(`/sign-in?oauth_transaction=${transaction}`);
  await signInWithPasswordForm();
  await waitFor(() => expect(assign).toHaveBeenCalledWith(`/oauth/authorize?oauth_transaction=${transaction}`));
  expect(router.state.location.pathname).toBe('/sign-in');
});

test('不正な oauth_transaction は無視して / へ移る', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  respond({ '/api/auth/me': me });
  const router = open('/sign-in?oauth_transaction=//evil.example');
  await signInWithPasswordForm();
  await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  expect(firebase.establishSession).toHaveBeenCalledOnce();
  expect(assign).not.toHaveBeenCalled();
});

test('未定義のURLは「見つかりませんでした。」とHeaderを表示する', async () => {
  respond({ '/api/auth/me': me });
  const router = open('/no-such-page');
  await screen.findByText('見つかりませんでした。');
  expect(screen.getByRole('navigation', { name: 'メインナビゲーション' })).toBeTruthy();
  expect(router.state.location.pathname).toBe('/no-such-page');
});

test('ログインから登録へ移ると、入力値を引き継がない', async () => {
  const router = open('/sign-in');
  fireEvent.change(await screen.findByLabelText('パスワード'), { target: { value: 'test-password' } });
  fireEvent.click(within(screen.getByRole('banner')).getByRole('link', { name: '登録' }));
  await screen.findByRole('heading', { name: 'アカウント作成' });
  expect(router.state.location.pathname).toBe('/sign-up');
  expect((screen.getByLabelText('パスワード') as HTMLInputElement).value).toBe('');
});

test('ログインと登録を行き来するリンクは、OAuthのtransactionを保つ', async () => {
  const query = `?oauth_transaction=ltm_oatx_${'b'.repeat(43)}`;
  open(`/sign-in${query}`);
  const signIn = within(await screen.findByRole('main'));
  expect(signIn.getByRole('link', { name: '登録' }).getAttribute('href')).toBe(`/sign-up${query}`);
  cleanup();
  open(`/sign-up${query}`);
  const signUp = within(await screen.findByRole('main'));
  expect(signUp.getByRole('link', { name: 'ログイン' }).getAttribute('href')).toBe(`/sign-in${query}`);
});

test('Headerはアプリ名と主要なナビゲーションを表示する', async () => {
  respond({ '/api/auth/me': me });
  open('/no-such-page');
  const header = within(await screen.findByRole('banner'));
  const links = header.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')]);
  expect(links.slice(0, 6)).toEqual([
    ['Long term memory', '/'], ['ダッシュボード', '/dashboard'], ['プロジェクト', '/'],
    ['プロジェクト管理', '/projects'], ['検索', '/search'], ['設定', '/settings/tokens'],
  ]);
});
