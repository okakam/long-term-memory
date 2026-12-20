import { defaultAuthStore } from '@/lib/auth/store';
import { OAuthService } from '@/lib/oauth/service';

import { resolveMcpPrincipal } from './principal-core';

export type { McpPrincipal } from './principal-core';

/** Cloud Run用。既定のAuthStoreとOAuthServiceでprincipalを解決する。 */
export function defaultMcpPrincipalDeps() {
  return { authStore: defaultAuthStore, oauth: new OAuthService() };
}

export async function requireMcpPrincipal(request: Request) {
  return resolveMcpPrincipal(request, defaultMcpPrincipalDeps());
}
