import { requirePatPrincipal, UnauthorizedMcpError } from '@/lib/auth/pat-core';
import type { AuthStoreLike } from '@/lib/auth/sql-store';
import { getOAuthConfiguration } from '@/lib/oauth/config';
import type { OAuthServiceCore } from '@/lib/oauth/service-core';

// Workers-safe: MCPのBearer credentialからprincipalを解決する。storeとOAuth serviceは呼び出し側が渡す。

export type McpPrincipal = {
  userId: string;
  credentialId: string;
  credentialKind: 'oauth' | 'pat';
};

export interface McpPrincipalDeps {
  authStore: AuthStoreLike;
  /** OAuthが無効な配線ではnull。`ltm_oat_` tokenは401になる。 */
  oauth: OAuthServiceCore | null;
}

function bearerToken(request: Request): string {
  const header = request.headers.get('authorization');
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null;
  if (!match || !match[1] || !match[1].startsWith('ltm_') || match[1].startsWith('ltm_auto_')) {
    throw new UnauthorizedMcpError();
  }
  return match[1];
}

export async function resolveMcpPrincipal(request: Request, deps: McpPrincipalDeps): Promise<McpPrincipal> {
  const token = bearerToken(request);
  if (token.startsWith('ltm_oat_')) {
    let configuration: ReturnType<typeof getOAuthConfiguration>;
    try {
      configuration = getOAuthConfiguration();
    } catch {
      throw new UnauthorizedMcpError();
    }
    if (!configuration.enabled || !deps.oauth) throw new UnauthorizedMcpError();
    return deps.oauth.verifyAccessToken(token);
  }

  const pat = await requirePatPrincipal(request, deps.authStore);
  return { userId: pat.userId, credentialId: pat.tokenId, credentialKind: 'pat' };
}
