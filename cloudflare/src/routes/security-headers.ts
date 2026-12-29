import type { MiddlewareHandler } from 'hono';

import { buildContentSecurityPolicy } from '@/lib/security/content-security-policy';

const AUTHORIZE_PATH = '/oauth/authorize';
/** 既定のCSP(`form-action 'self'`)。Cloud Runの`next.config.ts`と同じ`buildContentSecurityPolicy()`。 */
const CONTENT_SECURITY_POLICY = buildContentSecurityPolicy();

/**
 * Cloud Run(`next.config.ts`の`headers()`)と同じ共通security header。
 * Cloud RunはHSTSを`NODE_ENV=production`だけで付けるが、WorkerはHTTPSで公開するので常に付ける
 * (`wrangler dev`のhttpではbrowserがHSTSを無視する)。
 */
export const COMMON_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
};

function applySecurityHeaders(headers: Headers, keepHandlerCsp: boolean): void {
  for (const [name, value] of Object.entries(COMMON_SECURITY_HEADERS)) headers.set(name, value);
  if (!keepHandlerCsp || !headers.has('content-security-policy')) headers.set('content-security-policy', CONTENT_SECURITY_POLICY);
}

/**
 * Workerが返す全応答に共通security headerとCSPを付ける。
 * CSPは既定の`form-action 'self'`で上書きする。例外は`/oauth/authorize`の同意画面だけで、handlerが
 * transactionから再検証したloopback callbackのoriginを`form-action`へ加えたCSPを残す
 * (Cloud Runの`/((?!oauth/authorize$).*)`と同じ除外。同意画面以外の`/oauth/authorize`の応答は既定のCSPになる)。
 * Run-worker-firstでないStatic Assets(SPA)の応答にはWorkerを通らないので付かない(`web/public/_headers`で同じ値を付ける)。
 */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  const keepHandlerCsp = new URL(c.req.url).pathname === AUTHORIZE_PATH;
  try {
    applySecurityHeaders(c.res.headers, keepHandlerCsp);
  } catch {
    // fetch()の応答(Static Assetsのfallback等)はheaderを変更できないので、複製してから付ける。
    c.res = new Response(c.res.body, c.res);
    applySecurityHeaders(c.res.headers, keepHandlerCsp);
  }
};
