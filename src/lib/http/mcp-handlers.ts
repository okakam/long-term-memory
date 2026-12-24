// Workers-safe: `/api/mcp`の`POST`以外のmethod。`POST`の本体は`src/lib/mcp/session-core.ts`の`handleMcpPost`。

/** `configured`(カンマ区切りのURL又はorigin)のoriginだけにCORS preflightを許可する。それ以外は403。 */
export function mcpPreflight(request: Request, configured: string | undefined): Response {
  const origin = request.headers.get('origin');
  const allowed = (configured ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => {
      try { return new URL(value).origin; } catch { return value; }
    });
  if (!origin || allowed.length === 0 || !allowed.includes(origin)) {
    return new Response('forbidden', { status: 403 });
  }
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'Authorization, Content-Type, X-LTM-Maintenance-Token, Mcp-Session-Id',
      vary: 'Origin',
    },
  });
}

/** statelessのため、SSEの`GET`とsession終了の`DELETE`は受け付けない。 */
export function mcpMethodNotAllowed(): Response {
  return new Response('Method Not Allowed', { status: 405 });
}
