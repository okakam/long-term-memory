import { Hono } from 'hono';

import type { Env } from './env';
import { handleMcpRequest } from './mcp/poc-server';

export { ProjectStore } from './project-store';

export const app = new Hono<{ Bindings: Env }>();

const workerFirstPrefixes = ['/api/', '/oauth/', '/.well-known/'];

app.get('/api/health', (c) => c.json({ ok: true }));
app.post('/api/mcp', (c) => handleMcpRequest(c.req.raw, c.env));

// PoCの負荷計測用。ALLOW_POC_SEED=1のときだけ有効で、それ以外は未定義pathと同じ404を返す。
const MAX_SEED = 200;
app.post('/api/poc/seed', async (c) => {
  if (c.env.ALLOW_POC_SEED !== '1') return c.json({ error: 'not_found' }, 404);
  const body = await c.req.json<{ project_id?: unknown; count?: unknown }>().catch(() => null);
  const projectId = body?.project_id;
  const count = body?.count;
  if (typeof projectId !== 'string' || projectId === '' || !Number.isInteger(count) || (count as number) < 1 || (count as number) > MAX_SEED) {
    return c.json({ error: 'invalid_request' }, 400);
  }
  const stub = c.env.PROJECT_STORE.get(c.env.PROJECT_STORE.idFromName(projectId));
  for (let i = 0; i < (count as number); i++) {
    await stub.putDoc({ id: `seed-${i}`, name: `seed-${i}`, description: `計測用の文書 ${i}`, body: `長期記憶サービスの負荷計測用ダミー本文 ${i}` });
  }
  return c.json({ seeded: count });
});

// run_worker_firstでWorkerへ来た未定義pathは、SPAのindex.htmlではなくJSONの404にする。
// それ以外のpathはStatic Assets(SPA fallback)へ渡す。
app.notFound((c) => {
  const { pathname } = new URL(c.req.url);
  if (workerFirstPrefixes.some((prefix) => pathname.startsWith(prefix))) return c.json({ error: 'not_found' }, 404);
  return c.env.ASSETS.fetch(c.req.raw);
});

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
