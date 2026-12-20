import { Hono } from 'hono';

import type { Env } from './env';
import { handleMcpRequest } from './mcp/poc-server';

export { ProjectStore } from './project-store';

export const app = new Hono<{ Bindings: Env }>();

const workerFirstPrefixes = ['/api/', '/oauth/', '/.well-known/'];

app.get('/api/health', (c) => c.json({ ok: true }));
app.post('/api/mcp', (c) => handleMcpRequest(c.req.raw, c.env));

// run_worker_firstでWorkerへ来た未定義pathは、SPAのindex.htmlではなくJSONの404にする。
// それ以外のpathはStatic Assets(SPA fallback)へ渡す。
app.notFound((c) => {
  const { pathname } = new URL(c.req.url);
  if (workerFirstPrefixes.some((prefix) => pathname.startsWith(prefix))) return c.json({ error: 'not_found' }, 404);
  return c.env.ASSETS.fetch(c.req.raw);
});

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
