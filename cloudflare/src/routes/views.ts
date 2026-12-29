import { Hono } from 'hono';

import {
  getMe,
  viewDashboard,
  viewGraph,
  viewMemories,
  viewMemory,
  viewProject,
  viewProjects,
  viewSearch,
  type DashboardDeps,
} from '@/lib/http/view-handlers';

import type { Env } from '../env';
import type { WorkerContext } from './auth';

/**
 * SPAが画面を表示するための読み取りAPI(`/api/auth/me`、`/api/views/*`)。Cloud Runにはなく、Workerだけが持つ。
 * 認証は`ltm_session` cookieだけ(MCPのBearerは受け付けない)。ここは配線だけを持つ。
 */
export function viewRoutes(deps: (c: WorkerContext) => DashboardDeps): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();
  routes.get('/api/auth/me', (c) => getMe(c.req.raw, deps(c)));
  routes.get('/api/views/projects', (c) => viewProjects(c.req.raw, deps(c)));
  routes.get('/api/views/projects/:id', (c) => viewProject(c.req.raw, c.req.param('id'), deps(c)));
  routes.get('/api/views/projects/:id/memories', (c) => viewMemories(c.req.raw, c.req.param('id'), deps(c)));
  routes.get('/api/views/projects/:id/memories/:name', (c) => viewMemory(c.req.raw, c.req.param('id'), c.req.param('name'), deps(c)));
  routes.get('/api/views/projects/:id/graph', (c) => viewGraph(c.req.raw, c.req.param('id'), deps(c)));
  routes.get('/api/views/search', (c) => viewSearch(c.req.raw, deps(c)));
  routes.get('/api/views/dashboard', (c) => viewDashboard(c.req.raw, deps(c)));
  return routes;
}
