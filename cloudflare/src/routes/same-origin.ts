import type { MiddlewareHandler } from 'hono';

import { assertSameOrigin, CsrfError } from '@/lib/auth/access-core';

import { isMcpPath } from '../auth/principal';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * `/api/*`の状態を変える全web API(POST・PUT・PATCH・DELETE)に、Cloud Runと同じsame-origin guard
 * (`Origin`をrequestのhost・protocolと比べる`assertSameOrigin`)をかける。cookieを持つブラウザへ外部siteが
 * 送らせたrequest(CSRF)を、handlerへ届く前に403で止める。handler側の`assertSameOrigin`がない
 * `/api/auth/session`(ログイン・ログアウト)もここで守る。OAuthの同意(`POST /oauth/authorize`)にも使う。
 * `/api/mcp`はcookieを認証に使わずBearerだけで判定し、別originのMCP clientをCORSで扱うので除く。
 */
export const sameOriginGuard: MiddlewareHandler = async (c, next) => {
  if (!STATE_CHANGING_METHODS.has(c.req.method) || isMcpPath(new URL(c.req.url).pathname)) return next();
  try {
    assertSameOrigin(c.req.raw);
  } catch (error) {
    if (error instanceof CsrfError) return new Response('forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
    throw error;
  }
  return next();
};
