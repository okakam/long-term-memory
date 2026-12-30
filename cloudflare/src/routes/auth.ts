import { Hono, type Context } from 'hono';

import {
  createToken,
  deleteSession,
  getAuthConfig,
  listOAuthGrants,
  listTokens,
  postSession,
  revokeOAuthGrant,
  revokeToken,
} from '@/lib/http/auth-handlers';
import type { HttpDeps } from '@/lib/http/deps';

import type { Env } from '../env';

export type WorkerContext = Context<{ Bindings: Env }>;

/** `/api/auth/*`。handlerは`src/lib/http/`にあり、ここはWorkerの`HttpDeps`を渡す配線だけを持つ。 */
export function authRoutes(deps: (c: WorkerContext) => HttpDeps): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();
  routes.post('/api/auth/session', (c) => postSession(c.req.raw, deps(c)));
  routes.delete('/api/auth/session', (c) => deleteSession(c.req.raw, deps(c)));
  routes.get('/api/auth/config', (c) => getAuthConfig(c.req.raw, deps(c)));
  routes.get('/api/auth/tokens', (c) => listTokens(c.req.raw, deps(c)));
  routes.post('/api/auth/tokens', (c) => createToken(c.req.raw, deps(c)));
  routes.delete('/api/auth/tokens', (c) => revokeToken(c.req.raw, deps(c)));
  routes.get('/api/auth/oauth-grants', (c) => listOAuthGrants(c.req.raw, deps(c)));
  routes.delete('/api/auth/oauth-grants', (c) => revokeOAuthGrant(c.req.raw, deps(c)));
  return routes;
}
