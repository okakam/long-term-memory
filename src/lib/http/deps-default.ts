import {
  createSessionCookie,
  findFirebaseEmailByUserId,
  findFirebaseUserIdByEmail,
  verifyFirebaseIdToken,
} from '@/lib/auth/firebase';
import { SESSION_COOKIE_MAX_AGE } from '@/lib/auth/session-cookie';
import { getAuthStore, type AuthStoreLike } from '@/lib/auth/store';
import { requireWebPrincipal } from '@/lib/auth/web-principal';
import { getMemoryService } from '@/lib/memory/singleton';
import { OAuthService } from '@/lib/oauth/service';
import { getOAuthStore, type OAuthStoreLike } from '@/lib/oauth/store';
import { defaultTelemetryStore } from '@/lib/telemetry/store';

import type { HttpDeps, UserDirectoryPort, WebSessionPort } from './deps';

// Cloud Run(Next.js route)用の`HttpDeps`。Node専用module(firebase-admin、better-sqlite3等)を使う。

/**
 * methodを呼んだ時点で`open()`のstoreへ委譲する。requestがstoreを使うまで開かず、
 * test用の差し替え(`set*StoreForTests`、`vi.mock`)にも呼び出し時に従う。
 * どのproperty名にも関数を返すので、省略可能なmethod(`close?`等)も存在するように見える。
 * handlerはmethodの有無で分岐せず、必須methodだけを呼ぶ(storeにないmethodは呼び出し時に`TypeError`)。
 */
function lazyStore<T extends object>(open: () => Promise<T>): T {
  return new Proxy({} as T, {
    get(_target, key) {
      // awaitやconsole出力でthenable・symbol propertyとして扱われないようにする。
      if (key === 'then' || typeof key === 'symbol') return undefined;
      return async (...args: unknown[]) => {
        const store = await open() as Record<string, unknown>;
        const method = store[key];
        if (typeof method !== 'function') throw new TypeError(`store method is not available: ${key}`);
        return method.apply(store, args);
      };
    },
  });
}

const sessions: WebSessionPort = {
  async createFromIdToken(idToken) {
    await verifyFirebaseIdToken(idToken);
    return { cookieValue: await createSessionCookie(idToken), maxAge: SESSION_COOKIE_MAX_AGE };
  },
  async principal(request) {
    // requireWebPrincipalは失敗をすべてUnauthorizedWebErrorにする。AUTH_REQUIRED=0ではlocal userを返す。
    try {
      return await requireWebPrincipal(request);
    } catch {
      return null;
    }
  },
  // Firebase session cookieはserver側で失効させない(cookieの削除だけで終える現行の挙動)。
  async revoke() {},
};

const users: UserDirectoryPort = {
  async findByEmail(email) {
    try {
      return { uid: await findFirebaseUserIdByEmail(email), email: email.trim().toLowerCase() };
    } catch {
      return null;
    }
  },
  async get(uid) {
    const email = await findFirebaseEmailByUserId(uid);
    return email ? { uid, email } : null;
  },
};

/**
 * 実行時の環境変数。`process.env.NEXT_PUBLIC_*`と書くと`next build`時の値がserverのbundleにも埋め込まれるため、
 * 変数名で引いてCloud Runの実行時の値を読む。
 */
function runtimeEnv(name: string): string {
  return process.env[name] ?? '';
}

/** requestごとに呼ぶ。環境変数はこの時点の値を読む。 */
export function nodeHttpDeps(): HttpDeps {
  return {
    authStore: lazyStore<AuthStoreLike>(getAuthStore),
    oauthStore: lazyStore<OAuthStoreLike>(getOAuthStore),
    oauth: () => new OAuthService(),
    sessions,
    users,
    memory: () => getMemoryService(),
    telemetry: defaultTelemetryStore,
    firebaseWebConfig: () => ({
      apiKey: runtimeEnv('NEXT_PUBLIC_FIREBASE_API_KEY'),
      authDomain: runtimeEnv('NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN'),
      projectId: runtimeEnv('NEXT_PUBLIC_FIREBASE_PROJECT_ID'),
      appId: runtimeEnv('NEXT_PUBLIC_FIREBASE_APP_ID'),
    }),
    now: () => new Date().toISOString(),
    secureCookies: process.env.NODE_ENV === 'production',
  };
}
