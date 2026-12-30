/** 同意画面を開いたuserの本人確認。Workerは`ltm_session` cookieのsessionで実装する。 */
export interface OAuthIdentityProvider {
  getPrincipal(request: Request): Promise<{ userId: string; email: string | null } | null>;
}
