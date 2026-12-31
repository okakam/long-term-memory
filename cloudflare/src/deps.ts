import type { JWTVerifyGetKey } from 'jose';

import type { DirectoryUser, UserDirectoryPort } from '@/lib/http/deps';
import type { DashboardDeps } from '@/lib/http/view-handlers';
import type { McpDeps } from '@/lib/mcp/session-core';
import { OAuthServiceCore } from '@/lib/oauth/service-core';
import type { TelemetryStoreLike } from '@/lib/telemetry/store-core';

import { isEmailInDomain } from './auth/firebase-token';
import { WorkerWebSessions } from './auth/web-session';
import type { Env } from './env';
import { workerFetchSource } from './maintenance/source-fetcher';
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
 * Workerの`HttpDeps`と、Dashboardの集計(`DashboardAggregator` DO)の呼び出し。
 * requestごとに作る(D1TelemetryStoreの記録停止とDoMemoryRouterのproject cacheをrequestに閉じる)。
 * session cookieには常に`Secure`を付ける(`http://localhost`で受け付けるかはbrowserによる)。
 */
export function workerHttpDeps(
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  options: WorkerDepsOptions = {},
): DashboardDeps & { authStore: D1AuthStore } {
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
    provisionProject: async (projectId, ownerUserId, createdAt) => {
      await env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId)).ensureProject(projectId, ownerUserId, createdAt);
    },
    destroyProject: async (projectId, createdAt) => {
      await env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId)).destroy(projectId, createdAt);
    },
    telemetry: options.telemetryStore?.(env) ?? new D1TelemetryStore(sql),
    dashboard: (userId, scope) => env.DASHBOARD.get(env.DASHBOARD.idFromName(userId)).load(scope),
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
    // 出典URLの取得(自動棚卸しのevidence確認)。規則は設計書5.8。
    fetchSource: workerFetchSource,
    waitUntil: http.waitUntil,
  };
}
