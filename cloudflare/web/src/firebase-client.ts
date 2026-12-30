import { getApps, initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  type Auth,
  type UserCredential,
} from 'firebase/auth';

import { ALLOWED_EMAIL_DOMAIN } from '@/lib/auth/email-domain';

interface FirebaseClientConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
}

let configPromise: Promise<FirebaseClientConfig> | null = null;

async function clientConfig(): Promise<FirebaseClientConfig> {
  if (!configPromise) {
    configPromise = fetch('/api/auth/config', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Firebase認証設定を取得できません');
        const value = await response.json() as Partial<FirebaseClientConfig>;
        if (!value.apiKey || !value.authDomain || !value.projectId || !value.appId) {
          throw new Error('Firebase認証設定が不完全です');
        }
        return value as FirebaseClientConfig;
      })
      .catch((cause: unknown) => {
        // 失敗を残さず、次の操作で取り直す。
        configPromise = null;
        throw cause;
      });
  }
  return configPromise;
}

/** 設定を取れるまで待っている購読。取得に失敗しても残し、あとの操作で取れたときにつなぐ。 */
const waitingSubscribers = new Set<(auth: Auth) => void>();

async function clientAuth(): Promise<Auth> {
  const config = await clientConfig();
  const app = getApps()[0] ?? initializeApp(config);
  const auth = getAuth(app);
  for (const attach of waitingSubscribers) attach(auth);
  waitingSubscribers.clear();
  return auth;
}

export async function signInWithPassword(email: string, password: string): Promise<UserCredential> {
  return signInWithEmailAndPassword(await clientAuth(), email, password);
}

export async function signUpWithPassword(email: string, password: string): Promise<UserCredential> {
  return createUserWithEmailAndPassword(await clientAuth(), email, password);
}

export function createGoogleProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ hd: ALLOWED_EMAIL_DOMAIN });
  return provider;
}

export async function signInWithGoogle(): Promise<UserCredential> {
  return signInWithPopup(await clientAuth(), createGoogleProvider());
}

export async function establishSession(credential: UserCredential): Promise<void> {
  const auth = await clientAuth();
  try {
    const idToken = await credential.user.getIdToken();
    const response = await fetch('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
    if (response.ok) return;
    const message = await response.text();
    throw new Error(message || 'authentication required');
  } catch (cause) {
    await signOut(auth).catch(() => undefined);
    throw cause;
  }
}

export async function signOutFirebase(): Promise<void> {
  await signOut(await clientAuth());
  const response = await fetch('/api/auth/session', { method: 'DELETE' });
  if (!response.ok) throw new Error(await response.text());
}

export function subscribeFirebaseAuth(callback: (signedIn: boolean) => void): () => void {
  let unsubscribe: () => void = () => undefined;
  const attach = (auth: Auth) => {
    unsubscribe = auth.onAuthStateChanged((user) => callback(Boolean(user)));
  };
  waitingSubscribers.add(attach);
  void clientAuth().catch(() => {
    if (waitingSubscribers.has(attach)) callback(false);
  });
  return () => {
    waitingSubscribers.delete(attach);
    unsubscribe();
  };
}
