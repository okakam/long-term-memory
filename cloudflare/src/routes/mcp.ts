import { Hono } from 'hono';

import { mcpMethodNotAllowed, mcpPreflight } from '@/lib/http/mcp-handlers';
import { handleMcpPost, type McpDeps } from '@/lib/mcp/session-core';

import type { Env } from '../env';
import type { WorkerContext } from './auth';

/**
 * `/api/mcp`。`POST`の本体はCloud Runと共有する`handleMcpPost`(stateless、Bearerだけで認証し、cookieは見ない)。
 * `OPTIONS`・`GET`・`DELETE`は`src/app/api/mcp/route.ts`と同じ応答を返す。
 */
export function mcpRoutes(deps: (c: WorkerContext) => McpDeps): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();
  routes.post('/api/mcp', (c) => handleMcpPost(c.req.raw, deps(c)));
  // Cloud Runは`MCP_ALLOWED_ORIGINS ?? MCP_PUBLIC_URL`。varsでは未設定を空文字で表すので、空なら`MCP_PUBLIC_URL`を使う。
  routes.options('/api/mcp', (c) => mcpPreflight(c.req.raw, c.env.MCP_ALLOWED_ORIGINS || c.env.MCP_PUBLIC_URL));
  routes.get('/api/mcp', () => mcpMethodNotAllowed());
  routes.delete('/api/mcp', () => mcpMethodNotAllowed());
  return routes;
}
