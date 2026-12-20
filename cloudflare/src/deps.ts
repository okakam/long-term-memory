import type { JWTVerifyGetKey } from 'jose';

import type { DirectoryUser, HttpDeps, UserDirectoryPort } from '@/lib/http/deps';
import { OAuthServiceCore } from '@/lib/oauth/service-core';

import { isEmailInDomain } from './auth/firebase-token';
import { WorkerWebSessions } from './auth/web-session';
import type { Env } from './env';
import { DoMemoryRouter } from './memory/router';
import { D1AuthStore } from './storage/d1-auth-store';
import { D1OAuthStore } from './storage/d1-oauth-store';
import { D1Sql } from './storage/d1-sql';
import { D1TelemetryStore } from './storage/d1-telemetry-store';
import { D1UserDirectory } from './storage/d1-user-directory';
import { D1WebSessionStore } from './storage/d1-web-session-store';

export interface WorkerDepsOptions {
  /** Firebase ID tokenの署名鍵。testで差し替える。省略時はGoogleの公開JWKS(isolate内メモリとCache API)。 */
  firebaseKeys?: JWTVerifyGetKey;
}

/** D1の`users`から、許可domainのuserだけを返す(Cloud RunのFirebase検索と同じく、許可外domainは見つからない扱い)。 */
function allowedUsers(directory: D1UserDirectory, allowedDomain: string): UserDirectoryPort {
  const allowed = (user: DirectoryUser | null): DirectoryUser | null =>
    user && isEmailInDomain(user.email, allowedDomain) ? { uid: user.uid, email: user.email } : null;
  return {
    findByEmail: async (email) => allowed(await directory.findByEmail(email)),
    get: async (uid) => allowed(await directory.get(uid)),
  };
}

/**
 * Workerの`HttpDeps`。requestごとに作る(D1TelemetryStoreの記録停止とDoMemoryRouterのproject cacheをrequestに閉じる)。
 * session cookieは`http://localhost`の`wrangler dev`でもbrowserが受け付けるので、常に`Secure`を付ける。
 */
export function workerHttpDeps(
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  options: WorkerDepsOptions = {},
): HttpDeps {
  const sql = new D1Sql(env.DB);
  const authStore = new D1AuthStore(sql);
  const oauthStore = new D1OAuthStore(sql);
  const directory = new D1UserDirectory(sql);
  const now = () => new Date().toISOString();
  const sessions = new WorkerWebSessions({
    sessions: new D1WebSessionStore(sql),
    users: directory,
    firebase: { projectId: env.FIREBASE_PROJECT_ID, allowedEmailDomain: env.ALLOWED_EMAIL_DOMAIN, keys: options.firebaseKeys },
    now,
  });
  return {
    authStore,
    oauthStore,
    oauth: () => new OAuthServiceCore({
      store: oauthStore,
      identityProvider: {
        async getPrincipal(request) {
          const principal = await sessions.principal(request);
          return principal ? { userId: principal.userId, email: null } : null;
        },
      },
    }),
    sessions,
    users: allowedUsers(directory, env.ALLOWED_EMAIL_DOMAIN),
    // web APIは`__shared__`へ書かない(MCPのcurator credentialだけが書ける)。
    memory: () => new DoMemoryRouter(env, authStore, { grantsSharedWrite: false }),
    telemetry: new D1TelemetryStore(sql),
    firebaseWebConfig: () => ({
      apiKey: env.FIREBASE_API_KEY ?? '',
      authDomain: env.FIREBASE_AUTH_DOMAIN ?? '',
      projectId: env.FIREBASE_PROJECT_ID ?? '',
      appId: env.FIREBASE_APP_ID ?? '',
    }),
    now,
    secureCookies: true,
    waitUntil: ctx ? (promise) => ctx.waitUntil(promise) : undefined,
  };
}
