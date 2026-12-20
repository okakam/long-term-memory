const MCP_PATH = '/api/mcp';

/**
 * MCP endpoint(`/api/mcp`とその下)か。cookieを認証に使わないpathを1か所で決める。
 * `/api/mcp`はBearer(PAT・OAuth access token)だけを`handleMcpPost`で検証し、cookieは見ない。
 * それ以外のweb routeは`ltm_session` cookieだけを`sessions.principal`で検証する。
 */
export function isMcpPath(pathname: string): boolean {
  return pathname === MCP_PATH || pathname.startsWith(`${MCP_PATH}/`);
}
