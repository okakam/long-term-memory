import type { AuthStoreLike } from '@/lib/auth/sql-store';
import type { MemoryServicePort } from '@/lib/memory/port';
import type { OAuthServiceCore } from '@/lib/oauth/service-core';
import type { OAuthStoreLike } from '@/lib/oauth/store-contract';
import type { TelemetryStoreLike } from '@/lib/telemetry/store-core';

// Workers-safe: `src/lib/http`のhandlerが受け取る依存。
// Cloud Runの既定配線は`deps-default.ts`、Workerの配線は`cloudflare/src/deps.ts`。

/** web API(cookieのweb session)の認証主体。 */
export interface WebPrincipal {
  userId: string;
}

/**
 * web session。Cloud RunはFirebase session cookie、WorkerはD1にhashだけを持つランダムIDのsessionで実装する。
 * どちらも`ltm_session` cookieを使い、MCPのBearer credential(PAT・OAuth access token)は扱わない。
 */
export interface WebSessionPort {
  /**
   * Firebase ID tokenを検証してsessionを作り、cookieの値と期限(秒)を返す。
   * 許可外domainのemailは`ForbiddenFirebaseError`(403)、それ以外の失敗は他の例外(401)で拒否する。
   */
  createFromIdToken(idToken: string): Promise<{ cookieValue: string; maxAge: number }>;
  /**
   * requestのcookieから認証主体を返す。cookieがない・無効・確認に失敗したときはnullを返し、例外を投げない。
   * requestの省略はCloud Run用(Next.jsの現在のrequestのheaderを読む)で、Workerはnullを返す。
   */
  principal(request?: Request): Promise<WebPrincipal | null>;
  /** requestのsessionをserver側で失効させる。Cloud Run(Firebase session cookie)は何もしない。 */
  revoke(request: Request): Promise<void>;
}

export interface DirectoryUser {
  uid: string;
  email: string;
}

/**
 * member追加・一覧で使うuser台帳。許可domainの登録済みuserだけを返す。
 * Cloud RunはFirebase Authentication、WorkerはWebでログインしたときにupsertするD1の`users`を引く。
 */
export interface UserDirectoryPort {
  findByEmail(email: string): Promise<DirectoryUser | null>;
  get(uid: string): Promise<DirectoryUser | null>;
}

/** Web UIへ渡すFirebase client設定(公開値)。未設定の値は空文字にする。 */
export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
}

export interface HttpDeps {
  authStore: AuthStoreLike;
  oauthStore: OAuthStoreLike;
  /**
   * OAuthの処理(本人のgrantの一覧・失効、authorization server)。requestごとに呼ぶ。
   * Cloud Runは`OAuthService`(Firebase sessionと既定store)、Workerは`oauthStore`を持つ`OAuthServiceCore`を返す。
   */
  oauth(): OAuthServiceCore;
  sessions: WebSessionPort;
  users: UserDirectoryPort;
  memory(principal: WebPrincipal): MemoryServicePort;
  /**
   * project作成(`authStore.createProject`)のあとに、記憶store側のprojectを用意する。
   * WorkerはProjectStore DOの`ensureProject`(D1とDOは別のstore)。失敗してもproject作成は成功とし、
   * `DoMemoryRouter`が最初の書き込みでD1のownerから補う。
   * Cloud Runは認証storeと記憶のmetadataが同じ(Firestoreのproject文書、localはSQLite)なので持たない。
   */
  provisionProject?(projectId: string, ownerUserId: string): Promise<void>;
  telemetry: TelemetryStoreLike;
  firebaseWebConfig(): FirebaseWebConfig;
  /** 現在時刻(ISO 8601)。 */
  now(): string;
  /** session cookieに`Secure`を付けるか。Cloud Runは`NODE_ENV === 'production'`、Workerは常にtrue。 */
  secureCookies: boolean;
  /** Workersの`ctx.waitUntil`。`(p) => ctx.waitUntil(p)`のようにbind済みの関数を渡す。 */
  waitUntil?(promise: Promise<unknown>): void;
}
