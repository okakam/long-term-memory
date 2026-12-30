import { Hono } from 'hono';

import type { HttpDeps } from '@/lib/http/deps';
import {
  getAuthorizationServerMetadata,
  getAuthorize,
  getProtectedResourceMetadata,
  postAuthorize,
  postRegister,
  postRevoke,
  postToken,
} from '@/lib/http/oauth-handlers';

import type { Env } from '../env';
import type { WorkerContext } from './auth';
import { sameOriginGuard } from './same-origin';

/**
 * OAuthのrate limitの鍵にする接続元IPを、Cloudflareが付ける`CF-Connecting-IP`にする。
 * 共有の`getOAuthRateLimitKey`は`X-Forwarded-For`の先頭を読むが、Cloudflareはclientが送った
 * `X-Forwarded-For`の後ろへ追記するだけなので、先頭はclientが自由に変えられる(IPごとの上限を回避できる)。
 * `CF-Connecting-IP`がなければ`X-Forwarded-For`を消し、共有の`unknown`の鍵で数える。
 */
export function withConnectingIp(request: Request): Request {
  const headers = new Headers(request.headers);
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) headers.set('x-forwarded-for', ip);
  else headers.delete('x-forwarded-for');
  return new Request(request, { headers });
}

/**
 * OAuth authorization server(`/.well-known/*`、`/oauth/*`)。handlerは`src/lib/http/`にあり、ここは配線だけを持つ。
 * identity providerはWorkerのweb session(`ltm_session` cookie、`workerHttpDeps`の`oauth()`)。
 * native client(Codex、Claude Code)が呼ぶregister・token・revokeはOriginを送らないのでguardしない。
 */
export function oauthRoutes(deps: (c: WorkerContext) => HttpDeps): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();
  routes.get('/.well-known/oauth-authorization-server', () => getAuthorizationServerMetadata());
  routes.get('/.well-known/oauth-protected-resource/api/mcp', () => getProtectedResourceMetadata());
  routes.post('/oauth/register', (c) => postRegister(withConnectingIp(c.req.raw), deps(c)));
  routes.get('/oauth/authorize', (c) => getAuthorize(withConnectingIp(c.req.raw), deps(c)));
  // 同意のPOSTはweb sessionのcookieで認証するので、外部siteからのform送信(CSRF)をsame-origin guardで403にする。
  routes.post('/oauth/authorize', sameOriginGuard, (c) => postAuthorize(c.req.raw, deps(c)));
  routes.post('/oauth/token', (c) => postToken(withConnectingIp(c.req.raw), deps(c)));
  routes.post('/oauth/revoke', (c) => postRevoke(withConnectingIp(c.req.raw), deps(c)));
  return routes;
}
