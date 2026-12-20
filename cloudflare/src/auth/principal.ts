import { UnauthorizedMcpError } from '@/lib/auth/pat-core';
import type { HttpDeps } from '@/lib/http/deps';
import { resolveMcpPrincipal, type McpPrincipal } from '@/lib/mcp/principal-core';
import { OAuthProtocolError } from '@/lib/oauth/service-core';

export type WorkerPrincipal = McpPrincipal | { userId: string; credentialKind: 'session' };

const MCP_PATH = '/api/mcp';

/** MCP endpoint(`/api/mcp`とその下)か。cookieを認証に使わないpathを1か所で決める。 */
export function isMcpPath(pathname: string): boolean {
  return pathname === MCP_PATH || pathname.startsWith(`${MCP_PATH}/`);
}

/**
 * Workerの認証主体を、requestのpathで決めたcredentialだけから解決する。解決できなければnull。
 * - `/api/mcp`: Bearer(PAT・OAuth access token)だけを`resolveMcpPrincipal`で検証する。cookieは見ない
 *   (外部siteから送られたブラウザのcookieでMCPを呼べないようにする)。
 * - それ以外のweb route: `ltm_session` cookieだけを`sessions.principal`で検証する。
 *   MCP用のBearerは受け付けない(PAT・OAuth access tokenの利用先は`/api/mcp`に限る)。
 * credentialの検証以外の失敗(D1の障害等)は例外のまま返す。
 */
export async function resolveWorkerPrincipal(
  request: Request,
  deps: Pick<HttpDeps, 'authStore' | 'oauth' | 'sessions'>,
): Promise<WorkerPrincipal | null> {
  if (isMcpPath(new URL(request.url).pathname)) {
    try {
      return await resolveMcpPrincipal(request, { authStore: deps.authStore, oauth: deps.oauth() });
    } catch (error) {
      if (error instanceof UnauthorizedMcpError || error instanceof OAuthProtocolError) return null;
      throw error;
    }
  }
  const principal = await deps.sessions.principal(request);
  return principal ? { userId: principal.userId, credentialKind: 'session' } : null;
}
