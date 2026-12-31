import type { AuthStoreLike } from '@/lib/auth/sql-store';
import type { MemoryServicePort } from '@/lib/memory/port';
import type { OAuthServiceCore } from '@/lib/oauth/service-core';
import type { OAuthStoreLike } from '@/lib/oauth/store-contract';
import type { TelemetryStoreLike } from '@/lib/telemetry/store-core';

// Workers-safe: `src/lib/http`のhandlerが受け取る依存。
// Workerの配線は`cloudflare/src/deps.ts`。

/** web API(cookieのweb session)の認証主体。 */
export interface WebPrincipal {
  userId: string;
}

/**
 * web session。WorkerはD1にhashだけを持つランダムIDのsessionで実装する。
 * `ltm_session` cookieを使い、MCPのBearer credential(PAT・OAuth access token)は扱わない。
 */
export interface WebSessionPort {
  /**
   * Firebase ID tokenを検証してsessionを作り、cookieの値と期限(秒)を返す。
   * 許可外domainのemailは`ForbiddenFirebaseError`(403)、それ以外の失敗は他の例外(401)で拒否する。
   */
  createFromIdToken(idToken: string): Promise<{ cookieValue: string; maxAge: number }>;
  /**
   * requestのcookieから認証主体を返す。cookieがない・無効・確認に失敗したときはnullを返し、例外を投げない。
   * requestを省略したときもnullを返す。
   */
  principal(request?: Request): Promise<WebPrincipal | null>;
  /** requestのsessionをserver側で失効させる。 */
  revoke(request: Request): Promise<void>;
}

export interface DirectoryUser {
  uid: string;
  email: string;
}

/**
 * member追加・一覧で使うuser台帳。許可domainの登録済みuserだけを返す。
 * WorkerはWebでログインしたときにupsertするD1の`users`を引く。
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
   * Workerは`oauthStore`を持つ`OAuthServiceCore`を返す。
   */
  oauth(): OAuthServiceCore;
  sessions: WebSessionPort;
  users: UserDirectoryPort;
  memory(principal: WebPrincipal): MemoryServicePort;
  /**
   * project作成(`authStore.createProject`)のあとに、記憶store側のprojectを用意する。
   * WorkerはProjectStore DOの`ensureProject`(D1とDOは別のstore)。失敗してもproject作成は成功とし、
   * `DoMemoryRouter`が最初の書き込みでD1のownerから補う。`createdAt`は`authStore`に保存した`created_at`。
   */
  provisionProject?(projectId: string, ownerUserId: string, createdAt: string): Promise<void>;
  /**
   * 記憶store側の中身(記憶・本文・棚卸しの状態)をすべて消す。`authStore.deleteProject`より先に呼ぶ。
   * 失敗したら例外を投げる。何度呼んでもよい。
   */
  destroyProject(projectId: string, createdAt: string): Promise<void>;
  telemetry: TelemetryStoreLike;
  firebaseWebConfig(): FirebaseWebConfig;
  /** 現在時刻(ISO 8601)。 */
  now(): string;
  /** session cookieに`Secure`を付けるか。Workerは常にtrue。 */
  secureCookies: boolean;
  /** Workersの`ctx.waitUntil`。`(p) => ctx.waitUntil(p)`のようにbind済みの関数を渡す。 */
  waitUntil?(promise: Promise<unknown>): void;
}
