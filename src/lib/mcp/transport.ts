import { fetchPublicSource } from '@/lib/maintenance/source-fetcher';
import { getMemoryService } from '@/lib/memory/singleton';
import { defaultTelemetryStore } from '@/lib/telemetry/store';

import type { ToolContext } from './context';
import { defaultMcpPrincipalDeps } from './principal';
import { getOrCreateSession } from './session';
import { handleMcpPost, type McpDeps } from './session-core';

export type McpTransportMode = 'local-session' | 'stateless';

export interface McpRequestOptions {
  mode?: McpTransportMode;
  timeoutMs?: number;
  service?: ToolContext['svc'];
}

/** Cloud Run用。Nodeの既定依存を`handleMcpPost`へ渡す。 */
export function defaultMcpDeps(service?: ToolContext['svc']): McpDeps {
  return {
    ...defaultMcpPrincipalDeps(),
    // 既定の記憶serviceは、requestの検証と認証を通ってToolContextを作る時点で開く(現行の順序を保つ)。
    get svc() { return service ?? getMemoryService(); },
    telemetry: defaultTelemetryStore,
    fetchSource: fetchPublicSource,
  };
}

export async function handleMcpRequest(req: Request, options: McpRequestOptions = {}): Promise<Response> {
  return handleMcpPost(req, defaultMcpDeps(options.service), {
    timeoutMs: options.timeoutMs,
    acquireSession: options.mode === 'local-session' ? getOrCreateSession : undefined,
  });
}
