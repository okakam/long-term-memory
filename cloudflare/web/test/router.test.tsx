import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const firebase = vi.hoisted(() => ({
  establishSession: vi.fn(async () => undefined),
  signInWithGoogle: vi.fn(async () => ({})),
  signOutFirebase: vi.fn(async () => undefined),
  subscribeFirebaseAuth: vi.fn(),
}));
vi.mock('../src/firebase-client', () => firebase);

import { me, open, respond } from './helpers';

async function signInWithGoogleButton() {
  fireEvent.click(await screen.findByRole('button', { name: 'Googleでログイン' }));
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
  await signInWithGoogleButton();
  await waitFor(() => expect(assign).toHaveBeenCalledWith(`/oauth/authorize?oauth_transaction=${transaction}`));
  expect(router.state.location.pathname).toBe('/sign-in');
});

test('不正な oauth_transaction は無視して / へ移る', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  respond({ '/api/auth/me': me });
  const router = open('/sign-in?oauth_transaction=//evil.example');
  await signInWithGoogleButton();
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

test('ログイン画面はGoogleログインだけを出し、入力欄と登録への導線を持たない', async () => {
  open('/sign-in');
  const main = await screen.findByRole('main');
  expect(within(main).getAllByRole('button').map((button) => button.textContent)).toEqual(['Googleでログイン']);
  expect(main.querySelectorAll('input, form, a')).toHaveLength(0);
  expect(within(screen.getByRole('banner')).queryByRole('link', { name: '登録' })).toBeNull();
});

test('Googleログインに失敗したら理由を表示し、もう一度押せる', async () => {
  firebase.signInWithGoogle.mockRejectedValueOnce(new Error('email domain is not allowed'));
  const router = open('/sign-in');
  await signInWithGoogleButton();
  await screen.findByText('okakam.net のメールアドレスのみ利用できます');
  expect(firebase.establishSession).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe('/sign-in');
  expect((screen.getByRole('button', { name: 'Googleでログイン' }) as HTMLButtonElement).disabled).toBe(false);
});

test('以前の登録画面のURLは、OAuthのtransactionを保ってログイン画面へ移る', async () => {
  const query = `?oauth_transaction=ltm_oatx_${'b'.repeat(43)}`;
  const router = open(`/sign-up${query}`);
  await screen.findByRole('heading', { name: 'ログイン' });
  expect(router.state.location.pathname).toBe('/sign-in');
  expect(router.state.location.search).toBe(query);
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
