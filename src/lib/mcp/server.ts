import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ToolContext } from './context';
import { registerMetaTools } from './tools/meta';
import { registerReadTools } from './tools/read';
import { registerWriteTools } from './tools/write';
import { registerMaintenanceTools } from './tools/maintenance';
import { registerCurationTools } from './tools/curation';
import { cacheToolList } from './tool-list-cache';
import { instrumentRegistrar } from '@/lib/telemetry/instrument';

export type { ToolContext } from './context';

// Workers-safe: 依存はすべて`ToolContext`から受け取る。

export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'long-term-memory', version: '0.1.0' });
  // requestごとにserverを作っても、tools/listのJSON Schema変換はisolate単位で1回にする。
  cacheToolList(server);
  instrumentRegistrar(server, undefined, undefined, {
    projectIdForInput: (input) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return '__global__';
      const projectId = (input as Record<string, unknown>).project_id;
      return typeof projectId === 'string' ? projectId : '__global__';
    },
    get sessionId() { return ctx.sessionId; },
    get userId() { return ctx.principal?.userId; },
    get telemetry() { return ctx.telemetry; },
    get waitUntil() { return ctx.waitUntil; },
    maintenance: ctx.canWriteShared || Boolean(ctx.automationCredential),
  });
  if (ctx.operationMode === 'curation') {
    registerCurationTools(server, ctx);
  } else if (ctx.automationCredential) {
    registerMaintenanceTools(server, ctx);
  } else {
    registerWriteTools(server, ctx);
    registerReadTools(server, ctx);
    registerMetaTools(server, ctx);
  }
  return server;
}
