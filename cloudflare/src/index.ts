import { Hono } from 'hono';

import { workerHttpDeps, workerMcpDeps, type WorkerDepsOptions } from './deps';
import type { Env } from './env';
import { authRoutes, type WorkerContext } from './routes/auth';
import { mcpRoutes } from './routes/mcp';
import { sameOriginGuard } from './routes/same-origin';

export { ProjectStore } from './project-store';

const workerFirstPrefixes = ['/api/', '/oauth/', '/.well-known/'];

function executionContext(c: WorkerContext): Pick<ExecutionContext, 'waitUntil'> | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

/** Worker全体のrouting。`options`はtest用(Firebase ID tokenの署名鍵とtelemetry storeの差し替え)。 */
export function createApp(options: WorkerDepsOptions = {}): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const deps = (c: WorkerContext) => workerHttpDeps(c.env, executionContext(c), options);

  app.use('/api/*', sameOriginGuard);
  app.get('/api/health', (c) => c.json({ ok: true }));
  app.route('/', mcpRoutes((c) => workerMcpDeps(c.env, executionContext(c), options)));
  app.route('/', authRoutes(deps));

  // run_worker_firstでWorkerへ来た未定義pathは、SPAのindex.htmlではなくJSONの404にする。
  // それ以外のpathはStatic Assets(SPA fallback)へ渡す。
  app.notFound((c) => {
    const { pathname } = new URL(c.req.url);
    if (workerFirstPrefixes.some((prefix) => pathname.startsWith(prefix))) return c.json({ error: 'not_found' }, 404);
    return c.env.ASSETS.fetch(c.req.raw);
  });
  return app;
}

export const app = createApp();

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
