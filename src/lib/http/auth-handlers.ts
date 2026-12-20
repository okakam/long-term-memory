import { z } from 'zod';

import { assertSameOrigin } from '@/lib/auth/access-core';
import { ForbiddenFirebaseError } from '@/lib/auth/firebase-errors';
import { createPat, listPats, revokePat } from '@/lib/auth/pat-core';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session-cookie';

import type { HttpDeps, WebPrincipal } from './deps';

// Workers-safe: `/api/auth/*`のhandler。Cloud Runのroute.tsとWorkerのHono routeが同じ関数を呼ぶ。
// status・header・bodyはCloud Runの旧route.tsと同じにする。

const SessionInput = z.object({ idToken: z.string().min(1) }).strict();

const CreateTokenInput = z.object({
  label: z.string().trim().min(1).max(100),
  expires_at: z.string().optional(),
});

const GrantId = z.string().uuid();

const NO_STORE = { 'cache-control': 'no-store' } as const;

class UnauthorizedWebError extends Error {
  readonly status = 401;
  constructor() {
    super('authentication required');
    this.name = 'UnauthorizedWebError';
  }
}

function cookie(value: string, maxAge: number, secureCookies: boolean): string {
  const secure = secureCookies ? '; Secure' : '';
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax; Path=/${secure}`;
}

function hasQuery(request: Request): boolean {
  return new URL(request.url).search.length > 0;
}

async function requirePrincipal(request: Request | undefined, deps: Pick<HttpDeps, 'sessions'>): Promise<WebPrincipal> {
  const principal = await deps.sessions.principal(request);
  if (!principal) throw new UnauthorizedWebError();
  return principal;
}

function errorResponse(error: unknown, headers?: HeadersInit): Response {
  const status = error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : 400;
  const message = status === 401 ? 'authentication required' : status === 403 ? 'forbidden' : error instanceof Error ? error.message : 'request failed';
  return new Response(message, headers ? { status, headers } : { status });
}

/** `POST /api/auth/session`: Firebase ID tokenから`ltm_session` cookieを発行する。 */
export async function postSession(request: Request, deps: HttpDeps): Promise<Response> {
  if (hasQuery(request)) return new Response('query parameters are not allowed', { status: 400 });
  let input: z.infer<typeof SessionInput>;
  try {
    input = SessionInput.parse(await request.json());
  } catch {
    return new Response('invalid request', { status: 400 });
  }
  try {
    const session = await deps.sessions.createFromIdToken(input.idToken);
    return new Response(null, { status: 204, headers: { 'set-cookie': cookie(session.cookieValue, session.maxAge, deps.secureCookies) } });
  } catch (cause) {
    if (cause instanceof ForbiddenFirebaseError) {
      return new Response(cause.message, { status: cause.status });
    }
    return new Response('authentication required', { status: 401 });
  }
}

/** `DELETE /api/auth/session`: sessionを失効させ、cookieを消す。 */
export async function deleteSession(request: Request, deps: HttpDeps): Promise<Response> {
  if (hasQuery(request)) return new Response('query parameters are not allowed', { status: 400 });
  await deps.sessions.revoke(request);
  return new Response(null, { status: 204, headers: { 'set-cookie': cookie('', 0, deps.secureCookies) } });
}

/** `GET /api/auth/config`: Web UIのFirebase client設定(公開値)だけを返す。 */
export async function getAuthConfig(request: Request, deps: HttpDeps): Promise<Response> {
  if (hasQuery(request)) return new Response('query parameters are not allowed', { status: 400 });
  const config = deps.firebaseWebConfig();
  if ([config.apiKey, config.authDomain, config.projectId, config.appId].some((value) => value.length === 0)) {
    return Response.json({ error: 'Firebase client configuration is unavailable' }, { status: 503, headers: NO_STORE });
  }
  return Response.json({
    apiKey: config.apiKey,
    authDomain: config.authDomain,
    projectId: config.projectId,
    appId: config.appId,
  }, { headers: NO_STORE });
}

/** `GET /api/auth/tokens`: 本人のPAT一覧(hashを含まない)。 */
export async function listTokens(request: Request | undefined, deps: HttpDeps): Promise<Response> {
  try {
    const principal = await requirePrincipal(request, deps);
    return Response.json(await listPats(principal.userId, deps.authStore));
  } catch (error) {
    return errorResponse(error);
  }
}

/** `POST /api/auth/tokens`: PATを発行し、平文のtokenをこの応答でだけ返す。 */
export async function createToken(request: Request, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const principal = await requirePrincipal(request, deps);
    const input = CreateTokenInput.parse(await request.json());
    const created = await createPat(principal.userId, input.label, input.expires_at, deps.authStore);
    return Response.json({ token: created.token, token_id: created.tokenId }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** `DELETE /api/auth/tokens?token_id=`: 本人のPATを失効させる。 */
export async function revokeToken(request: Request, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const principal = await requirePrincipal(request, deps);
    const tokenId = new URL(request.url).searchParams.get('token_id');
    if (!tokenId) return new Response('token_id is required', { status: 400 });
    await revokePat(principal.userId, tokenId, deps.authStore);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** `GET /api/auth/oauth-grants`: 本人のOAuth接続の一覧。 */
export async function listOAuthGrants(request: Request | undefined, deps: HttpDeps): Promise<Response> {
  try {
    const principal = await requirePrincipal(request, deps);
    const grants = await deps.oauth().listGrants(principal.userId);
    return Response.json(grants, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error, NO_STORE);
  }
}

/** `DELETE /api/auth/oauth-grants?grant_id=`: 本人のOAuth接続を失効させる。他人・未知のgrantも204を返す。 */
export async function revokeOAuthGrant(request: Request, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const principal = await requirePrincipal(request, deps);
    const grantId = new URL(request.url).searchParams.get('grant_id');
    const parsed = GrantId.safeParse(grantId);
    if (!parsed.success) return new Response('grant_id is invalid', { status: 400, headers: NO_STORE });
    await deps.oauth().revokeGrant(principal.userId, parsed.data);
    return new Response(null, { status: 204, headers: NO_STORE });
  } catch (error) {
    return errorResponse(error, NO_STORE);
  }
}
