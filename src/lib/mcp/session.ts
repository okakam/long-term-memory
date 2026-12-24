import { defaultAuthStore } from '@/lib/auth/store';
import { fetchPublicSource } from '@/lib/maintenance/source-fetcher';
import { resetMemoryService } from '@/lib/memory/singleton';
import { defaultTelemetryStore } from '@/lib/telemetry/store';

import type { ToolContext } from './context';
import { createMcpSession as createMcpSessionWith, type McpSession } from './session-core';

export { McpRequestTimeoutError, type McpSession } from './session-core';

type NodeDefaults = 'authStore' | 'fetchSource' | 'telemetry';

/** Cloud Run用のToolContext。省略した依存はNodeの既定(既定AuthStore、`fetchPublicSource`、既定telemetry store)で補う。 */
export type NodeToolContext = Omit<ToolContext, NodeDefaults> & Partial<Pick<ToolContext, NodeDefaults>>;

export function withNodeDefaults(ctx: NodeToolContext): ToolContext {
  return {
    ...ctx,
    authStore: ctx.authStore ?? defaultAuthStore,
    fetchSource: ctx.fetchSource ?? fetchPublicSource,
    telemetry: ctx.telemetry ?? defaultTelemetryStore,
  };
}

export function createMcpSession(ctx: NodeToolContext, onTimeout?: (session: McpSession) => void): Promise<McpSession> {
  return createMcpSessionWith(withNodeDefaults(ctx), onTimeout);
}

interface CachedSession {
  promise: Promise<McpSession>;
  value?: McpSession;
}

const sessions = new Map<string, CachedSession>();

function sessionKey(ctx: NodeToolContext): string {
  return JSON.stringify({
    sharedWrite: ctx.canWriteShared === true,
    automation: ctx.automationCredential?.kind ?? null,
    operationMode: ctx.operationMode ?? 'ordinary',
    principal: ctx.principal
      ? [ctx.principal.userId, ctx.principal.credentialId ?? null, ctx.principal.credentialKind ?? null]
      : null,
  });
}

function retireSession(session: McpSession): void {
  for (const [key, cached] of sessions) {
    if (cached.value === session) {
      sessions.delete(key);
      return;
    }
  }
}

/** local-session mode: principalと権限ごとにsessionをprocess内でcacheする。 */
export function getOrCreateSession(ctx: NodeToolContext): Promise<McpSession> {
  const key = sessionKey(ctx);
  const existing = sessions.get(key);
  if (existing) return existing.promise;
  const cached: CachedSession = { promise: createMcpSession(ctx, retireSession) };
  sessions.set(key, cached);
  void cached.promise.then((session) => {
    cached.value = session;
  }, () => {
    if (sessions.get(key) === cached) sessions.delete(key);
  });
  return cached.promise;
}

export async function resetSessionState(): Promise<void> {
  const current = [...sessions.values()].map((cached) => cached.promise);
  sessions.clear();
  const resolved = await Promise.allSettled(current);
  await Promise.all(resolved.flatMap((item) => item.status === 'fulfilled' ? [item.value.close()] : []));
  resetMemoryService();
}
