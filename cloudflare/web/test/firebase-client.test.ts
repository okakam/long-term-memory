import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { UserCredential } from 'firebase/auth';

const mocks = vi.hoisted(() => {
  class FakeGoogleAuthProvider {
    private customParameters: Record<string, string> = {};

    setCustomParameters(parameters: Record<string, string>): this {
      this.customParameters = parameters;
      return this;
    }

    getCustomParameters(): Record<string, string> {
      return this.customParameters;
    }
  }

  return {
    auth: {},
    getApps: vi.fn(() => [{}]),
    initializeApp: vi.fn(() => ({})),
    getAuth: vi.fn(),
    signOut: vi.fn(async () => undefined),
    GoogleAuthProvider: FakeGoogleAuthProvider,
    createUserWithEmailAndPassword: vi.fn(),
    signInWithEmailAndPassword: vi.fn(),
    signInWithPopup: vi.fn(),
  };
});

vi.mock('firebase/app', () => ({
  getApps: mocks.getApps,
  initializeApp: mocks.initializeApp,
}));

vi.mock('firebase/auth', () => ({
  createUserWithEmailAndPassword: mocks.createUserWithEmailAndPassword,
  getAuth: mocks.getAuth,
  GoogleAuthProvider: mocks.GoogleAuthProvider,
  signInWithEmailAndPassword: mocks.signInWithEmailAndPassword,
  signInWithPopup: mocks.signInWithPopup,
  signOut: mocks.signOut,
}));

const CONFIG = { apiKey: 'public-api-key', authDomain: 'example.firebaseapp.com', projectId: 'firebase-project', appId: 'app-id' };

/** `/api/auth/config`は設定を返し、ほかは`other`へ渡す。 */
function stubFetch(other: () => Promise<Response>, config: () => Promise<Response> = async () => Response.json(CONFIG)) {
  vi.stubGlobal('fetch', vi.fn((path: string) => (path === '/api/auth/config' ? config() : other())));
}

/** 取得した設定はmoduleに残るので、testごとに読み込み直す。 */
const client = () => import('../src/firebase-client');

beforeEach(() => {
  vi.resetModules();
  mocks.getAuth.mockReturnValue(mocks.auth);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test('Google providerはokakam.netをアカウント選択のヒントにする', async () => {
  const { createGoogleProvider } = await client();
  expect(createGoogleProvider().getCustomParameters()).toEqual({ hd: 'okakam.net' });
});

test('session交換に失敗したらFirebase client userをsign outする', async () => {
  stubFetch(async () => new Response('email domain is not allowed', { status: 403 }));

  const credential = {
    user: { getIdToken: vi.fn(async () => 'id-token') },
  } as unknown as UserCredential;

  const { establishSession } = await client();
  await expect(establishSession(credential)).rejects.toThrow('email domain is not allowed');
  expect(mocks.signOut).toHaveBeenCalledWith(mocks.auth);
});

test('ID token取得に失敗してもFirebase client userをsign outする', async () => {
  stubFetch(async () => new Response(null, { status: 204 }));
  const credential = {
    user: { getIdToken: vi.fn(async () => { throw new Error('token unavailable'); }) },
  } as unknown as UserCredential;

  const { establishSession } = await client();
  await expect(establishSession(credential)).rejects.toThrow('token unavailable');
  expect(mocks.signOut).toHaveBeenCalledWith(mocks.auth);
});

test('session交換のfetchに失敗してもFirebase client userをsign outする', async () => {
  stubFetch(async () => { throw new Error('network unavailable'); });
  const credential = {
    user: { getIdToken: vi.fn(async () => 'id-token') },
  } as unknown as UserCredential;

  const { establishSession } = await client();
  await expect(establishSession(credential)).rejects.toThrow('network unavailable');
  expect(mocks.signOut).toHaveBeenCalledWith(mocks.auth);
});

test('Firebase設定はWorkerから一度だけ取る', async () => {
  const config = vi.fn(async () => Response.json(CONFIG));
  stubFetch(async () => new Response(null, { status: 204 }), config);
  mocks.getApps.mockReturnValueOnce([]);
  const { signInWithGoogle } = await client();
  await signInWithGoogle();
  await signInWithGoogle();
  expect(config).toHaveBeenCalledOnce();
  expect(mocks.initializeApp).toHaveBeenCalledExactlyOnceWith(CONFIG);
});

test.each([
  ['通信エラー', () => Promise.reject(new Error('network unavailable')), 'network unavailable'],
  ['500', async () => new Response(null, { status: 500 }), 'Firebase認証設定を取得できません'],
  ['不完全な設定', async () => Response.json({ ...CONFIG, apiKey: '' }), 'Firebase認証設定が不完全です'],
])('Firebase設定の取得に失敗しても、次の操作で取り直す: %s', async (_name, failure, message) => {
  const config = vi.fn(async () => Response.json(CONFIG)).mockImplementationOnce(failure);
  stubFetch(async () => new Response(null, { status: 204 }), config);
  const { signInWithGoogle } = await client();
  await expect(signInWithGoogle()).rejects.toThrow(message);
  await signInWithGoogle();
  expect(config).toHaveBeenCalledTimes(2);
  expect(mocks.signInWithPopup).toHaveBeenCalledOnce();
});

test('Firebase設定の取得に失敗した購読も、次の操作で取れたらログイン状態を受け取る', async () => {
  const config = vi.fn(async () => Response.json(CONFIG)).mockImplementationOnce(async () => new Response(null, { status: 500 }));
  stubFetch(async () => new Response(null, { status: 204 }), config);
  const listeners = new Set<(user: object | null) => void>();
  const onAuthStateChanged = vi.fn((listener: (user: object | null) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  mocks.getAuth.mockReturnValue({ onAuthStateChanged });
  const { signInWithGoogle, subscribeFirebaseAuth } = await client();

  const header = vi.fn();
  const unmounted = vi.fn();
  const unsubscribe = subscribeFirebaseAuth(header);
  subscribeFirebaseAuth(unmounted)();
  await vi.waitFor(() => expect(header).toHaveBeenCalledExactlyOnceWith(false));

  await signInWithGoogle();
  await signInWithGoogle();
  expect(onAuthStateChanged).toHaveBeenCalledOnce();
  for (const listener of listeners) listener({ uid: 'u' });
  expect(header).toHaveBeenLastCalledWith(true);
  expect(unmounted).not.toHaveBeenCalled();

  unsubscribe();
  expect(listeners.size).toBe(0);
});
