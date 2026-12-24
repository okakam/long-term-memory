import { ForbiddenFirebaseError, UnauthorizedFirebaseError } from '@/lib/auth/firebase-errors';
import { cookieValue, SESSION_COOKIE_NAME } from '@/lib/auth/session-cookie';
import type { WebPrincipal, WebSessionPort } from '@/lib/http/deps';

import { UserEmailConflictError, type D1UserDirectory } from '../storage/d1-user-directory';
import { WEB_SESSION_MAX_AGE_SECONDS, type D1WebSessionStore } from '../storage/d1-web-session-store';
import { FirebaseTokenError, verifyFirebaseIdToken, type FirebaseIdentity, type FirebaseTokenOptions } from './firebase-token';

export interface WorkerWebSessionOptions {
  sessions: D1WebSessionStore;
  users: D1UserDirectory;
  firebase: FirebaseTokenOptions;
  /** 現在時刻(ISO 8601)。 */
  now(): string;
}

/**
 * Workerのweb session(設計書5.6)。Firebase ID tokenをjoseで検証し、D1にhashだけを持つ256bitのランダムIDを
 * `ltm_session` cookieの値にする。cookieだけを見て、MCPのBearer credentialは扱わない。
 */
export class WorkerWebSessions implements WebSessionPort {
  constructor(private readonly options: WorkerWebSessionOptions) {}

  async createFromIdToken(idToken: string): Promise<{ cookieValue: string; maxAge: number }> {
    const identity = await this.verify(idToken);
    const now = this.options.now();
    await this.recordUser(identity, now);
    const session = await this.options.sessions.create(identity.uid, now);
    return { cookieValue: session.id, maxAge: WEB_SESSION_MAX_AGE_SECONDS };
  }

  async principal(request?: Request): Promise<WebPrincipal | null> {
    const id = sessionId(request);
    if (!id) return null;
    try {
      const session = await this.options.sessions.verify(id, this.options.now());
      return session ? { userId: session.uid } : null;
    } catch (error) {
      // Cloud Runと同じく、sessionを確かめられないときは未認証(401)として扱う。
      console.warn('web session lookup failed', error instanceof Error ? error.name : 'unknown error');
      return null;
    }
  }

  async revoke(request: Request): Promise<void> {
    const id = sessionId(request);
    if (id) await this.options.sessions.revoke(id, this.options.now());
  }

  private async verify(idToken: string): Promise<FirebaseIdentity> {
    try {
      return await verifyFirebaseIdToken(idToken, this.options.firebase);
    } catch (error) {
      if (error instanceof FirebaseTokenError && error.code === 'domain_not_allowed') throw new ForbiddenFirebaseError();
      throw new UnauthorizedFirebaseError();
    }
  }

  /**
   * member追加のemail検索に使う`users`を更新する。別のuidが同じemailで登録済みなら書き換えずにログインを続ける(R7)。
   * Firebaseで本人確認は済んでいるので、ログインは止めない。古い行は運用で消す(logにemailを出さない)。
   */
  private async recordUser(identity: FirebaseIdentity, now: string): Promise<void> {
    try {
      await this.options.users.upsert({ uid: identity.uid, email: identity.email }, now);
    } catch (error) {
      if (!(error instanceof UserEmailConflictError)) throw error;
      console.warn('web sign-in: users upsert skipped because the email is registered to another uid', { uid: identity.uid });
    }
  }
}

function sessionId(request: Request | undefined): string | null {
  if (!request) return null;
  try {
    return cookieValue(request.headers.get('cookie'), SESSION_COOKIE_NAME);
  } catch {
    // 不正なpercent encodingのcookieは、cookieがないものとして扱う。
    return null;
  }
}
