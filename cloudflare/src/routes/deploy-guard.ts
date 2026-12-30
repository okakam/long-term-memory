import type { MiddlewareHandler } from 'hono';

import { authRequired } from '@/lib/auth/config';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * `AUTH_REQUIRED`が`1`でないWorkerを公開hostで動かさない(設計書9章のT7-M4)。
 * その状態では、共有codeが`/api/mcp`と`PUT`・`DELETE /api/memories/:id`を認証なしで通すため、
 * 誤った設定でdeployしても記憶を公開しないように、どのhandlerよりも前に503を返す。
 * 判定は共有codeと同じ`process.env`(`authRequired()`)で行う。
 */
export const deployGuard: MiddlewareHandler = async (c, next) => {
  if (authRequired() || LOOPBACK_HOSTS.has(new URL(c.req.url).hostname)) return next();
  console.error('deploy guard: AUTH_REQUIRED must be 1 on a public host');
  return c.json({ error: 'server_misconfigured' }, 503, { 'cache-control': 'no-store' });
};
