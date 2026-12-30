import { Hono } from 'hono';

import { handleScheduled } from './cron';
import { workerHttpDeps, workerMcpDeps, type WorkerDepsOptions } from './deps';
import type { Env } from './env';
import { assetRoutes } from './routes/assets';
import { authRoutes, type WorkerContext } from './routes/auth';
import { deployGuard } from './routes/deploy-guard';
import { mcpRoutes } from './routes/mcp';
import { memoryRoutes } from './routes/memories';
import { migrationRoutes } from './routes/migration';
import { oauthRoutes } from './routes/oauth';
import { projectRoutes } from './routes/projects';
import { sameOriginGuard } from './routes/same-origin';
import { securityHeaders } from './routes/security-headers';
import { viewRoutes } from './routes/views';

export { DashboardAggregator } from './dashboard-aggregator';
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

  // 全応答(404・Static Assetsのfallbackを含む)に共通security headerとCSPを付ける。
  app.use('*', securityHeaders);
  // 認証なしで動く設定のWorkerは、公開hostでは何も処理しない。
  app.use('*', deployGuard);
  app.use('/api/*', sameOriginGuard);
  app.get('/api/health', (c) => c.json({ ok: true }));
  app.route('/', mcpRoutes((c) => workerMcpDeps(c.env, executionContext(c), options)));
  app.route('/', authRoutes(deps));
  app.route('/', projectRoutes(deps));
  app.route('/', memoryRoutes(deps));
  app.route('/', viewRoutes(deps));
  app.route('/', oauthRoutes(deps));
  app.route('/', migrationRoutes());
  app.route('/', assetRoutes());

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

export default {
  fetch: app.fetch,
  // Cron Triggers(wrangler.jsoncの`triggers.crons`)。期限切れ行とR2の孤立objectを掃除する(`cron.ts`)。
  scheduled: (controller, env) => handleScheduled(controller, env),
} satisfies ExportedHandler<Env>;
