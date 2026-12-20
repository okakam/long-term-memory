import type { JWTVerifyGetKey } from 'jose';

import type { DirectoryUser, HttpDeps, UserDirectoryPort } from '@/lib/http/deps';
import type { FetchSource } from '@/lib/maintenance/service-core';
import type { McpDeps } from '@/lib/mcp/session-core';
import { OAuthServiceCore } from '@/lib/oauth/service-core';
import type { TelemetryStoreLike } from '@/lib/telemetry/store-core';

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
  /** telemetryの記録先。testで障害を起こすstoreへ差し替える。省略時はrequestごとの`D1TelemetryStore`。 */
  telemetryStore?: (env: Env) => TelemetryStoreLike;
}

/**
 * 仮の出典URL取得。常に取得不可を返すので、出典付きの自動棚卸し候補は検証できず適用されない。
 * Task 8で設計書5.8の`FetchSource`(`cloudflare/src/maintenance/source-fetcher.ts`)へ置き換える。
 */
export const unavailableFetchSource: FetchSource = async () => ({
  status: 'failed',
  reason_code: 'network_error',
  checked_at: new Date().toISOString(),
});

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
): HttpDeps & { authStore: D1AuthStore } {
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
    // D1のproject作成のあとにDOのproject metadataを作る。失敗はhandlerが握り、routerが最初の書き込みで補う。
    provisionProject: async (projectId, ownerUserId) => {
      await env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId)).ensureProject(projectId, ownerUserId);
    },
    telemetry: options.telemetryStore?.(env) ?? new D1TelemetryStore(sql),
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

/**
 * Workerの`McpDeps`。requestごとに作る。
 * `svc`は`handleMcpPost`が認証と`canWriteShared`(curatorのPATと`LTM_MAINTENANCE_TOKEN`の組)を判定してから呼び、
 * その結果を`DoMemoryRouter`の`grantsSharedWrite`としてDOへ渡す(設計書5.1の二重化)。
 * MCPのBearer検証とOAuth access tokenの検証は`workerHttpDeps`と同じD1 storeを使う。
 */
export function workerMcpDeps(
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  options: WorkerDepsOptions = {},
): McpDeps {
  const http = workerHttpDeps(env, ctx, options);
  return {
    svc: ({ canWriteShared }) => new DoMemoryRouter(env, http.authStore, { grantsSharedWrite: canWriteShared }),
    authStore: http.authStore,
    oauth: http.oauth(),
    telemetry: http.telemetry,
    fetchSource: unavailableFetchSource,
    waitUntil: http.waitUntil,
  };
}
