import type { HttpDeps, WebPrincipal } from './deps';

// Workers-safe: web API(`ltm_session` cookieのweb session)のhandlerが共有する認証主体の取り出し。

export class UnauthorizedWebError extends Error {
  readonly status = 401;
  constructor() {
    super('authentication required');
    this.name = 'UnauthorizedWebError';
  }
}

/** web sessionの認証主体を返す。sessionがない・無効なら`UnauthorizedWebError`(401)。 */
export async function requirePrincipal(request: Request | undefined, deps: Pick<HttpDeps, 'sessions'>): Promise<WebPrincipal> {
  const principal = await deps.sessions.principal(request);
  if (!principal) throw new UnauthorizedWebError();
  return principal;
}

/** `AUTH_REQUIRED=0`(ローカル開発)で認証の代わりに使うuser。Cloud Runの`requireWebPrincipal`と同じ値。 */
export function localUserId(): string {
  return process.env.LTM_LOCAL_USER_ID ?? 'local-user';
}
