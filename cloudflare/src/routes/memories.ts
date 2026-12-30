import { Hono } from 'hono';

import type { HttpDeps } from '@/lib/http/deps';
import { deleteMemory, updateMemory } from '@/lib/http/memory-handlers';

import type { Env } from '../env';
import type { WorkerContext } from './auth';

/** `/api/memories/:id?project_id=`(Web UIの記憶編集)。handlerは`src/lib/http/`にあり、ここは配線だけを持つ。 */
export function memoryRoutes(deps: (c: WorkerContext) => HttpDeps): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();
  routes.put('/api/memories/:id', (c) => updateMemory(c.req.raw, c.req.param('id'), deps(c)));
  routes.delete('/api/memories/:id', (c) => deleteMemory(c.req.raw, c.req.param('id'), deps(c)));
  return routes;
}
