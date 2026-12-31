import { Hono } from 'hono';

import type { HttpDeps } from '@/lib/http/deps';
import {
  createSharedRestoreRequest,
  getMaintenanceHistory,
  getMaintenanceSettings,
  listSharedRestoreRequests,
  restoreMaintenanceMemory,
  updateMaintenanceSettings,
} from '@/lib/http/maintenance-handlers';
import { addMember, changeMemberRole, createProject, deleteProject, listMembers, listProjects, removeMember } from '@/lib/http/project-handlers';

import type { Env } from '../env';
import type { WorkerContext } from './auth';

/**
 * `/api/projects`・`/api/projects/:id/members`・`/api/projects/:id/maintenance/*`。handlerは`src/lib/http/`にあり、
 * ここはWorkerの`HttpDeps`を渡す配線だけを持つ。認証は`ltm_session` cookieだけ(MCPのBearerは受け付けない)で、
 * 状態を変えるrequestはhandlerへ届く前に`sameOriginGuard`を通る。
 */
export function projectRoutes(deps: (c: WorkerContext) => HttpDeps): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();
  routes.get('/api/projects', (c) => listProjects(c.req.raw, deps(c)));
  routes.post('/api/projects', (c) => createProject(c.req.raw, deps(c)));
  routes.delete('/api/projects/:id', (c) => deleteProject(c.req.raw, c.req.param('id'), deps(c)));

  routes.get('/api/projects/:id/members', (c) => listMembers(c.req.raw, c.req.param('id'), deps(c)));
  routes.post('/api/projects/:id/members', (c) => addMember(c.req.raw, c.req.param('id'), deps(c)));
  routes.patch('/api/projects/:id/members', (c) => changeMemberRole(c.req.raw, c.req.param('id'), deps(c)));
  routes.delete('/api/projects/:id/members', (c) => removeMember(c.req.raw, c.req.param('id'), deps(c)));

  // 自動棚卸しの設定はProjectStore DOの`maintenanceStore`に置く(D1には置かない)。
  routes.get('/api/projects/:id/maintenance', (c) => getMaintenanceSettings(c.req.raw, c.req.param('id'), deps(c)));
  routes.patch('/api/projects/:id/maintenance', (c) => updateMaintenanceSettings(c.req.raw, c.req.param('id'), deps(c)));
  routes.get('/api/projects/:id/maintenance/history', (c) => getMaintenanceHistory(c.req.raw, c.req.param('id'), deps(c)));
  routes.post('/api/projects/:id/maintenance/restore', (c) => restoreMaintenanceMemory(c.req.raw, c.req.param('id'), deps(c)));
  routes.get('/api/projects/:id/maintenance/restore-requests', (c) => listSharedRestoreRequests(c.req.raw, c.req.param('id'), deps(c)));
  routes.post('/api/projects/:id/maintenance/restore-requests', (c) => createSharedRestoreRequest(c.req.raw, c.req.param('id'), deps(c)));
  return routes;
}
