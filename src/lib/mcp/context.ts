import { assertProjectAccess, AuthorizationError, type ProjectAction } from '@/lib/auth/access-core';
import { authRequired } from '@/lib/auth/config';
import { UnauthorizedMcpError } from '@/lib/auth/pat-core';
import type { AuthStoreLike } from '@/lib/auth/sql-store';
import type { AutomationCredential } from '@/lib/maintenance/auth';
import type { FetchSource } from '@/lib/maintenance/service-core';
import type { MemoryServicePort } from '@/lib/memory/port';
import { assertProjectId, SHARED_PROJECT_ID } from '@/lib/slug';
import type { TelemetryStoreLike } from '@/lib/telemetry/store-core';
import { grantsSharedWrite } from './auth';
import type { McpPrincipal } from './principal-core';

// Workers-safe: MCP toolsへ渡す依存はすべてここで注入する。Cloud Runの既定配線は`transport.ts`・`session.ts`。

export type RequireProjectAccess = (projectId: string, action: ProjectAction) => Promise<void>;

export interface ProjectAccessOptions {
  /** membershipを読むstore。呼び出しごとに現在のmembershipを確認する。 */
  authStore: Pick<AuthStoreLike, 'getMembership'>;
  principal?: McpPrincipal;
  automationCredential?: AutomationCredential;
  maintenanceToken: string | null;
}

export interface ToolContext {
  svc: MemoryServicePort;
  /** `list_projects`のmembership一覧に使う。 */
  authStore: AuthStoreLike;
  /** 自動棚卸しの出典URL取得。Cloud Runは`fetchPublicSource`。 */
  fetchSource: FetchSource;
  /** tool callとconnectの記録先。集計fieldだけを書く。 */
  telemetry: TelemetryStoreLike;
  /** 渡されたらtelemetryの書き込みを待たずにここへ預ける(Workersの`ctx.waitUntil`)。 */
  waitUntil?: (promise: Promise<unknown>) => void;
  canWriteShared?: boolean;
  principal?: McpPrincipal;
  automationCredential?: AutomationCredential;
  operationMode?: 'ordinary' | 'maintenance' | 'curation';
  maintenanceToken?: string | null;
  requireProjectAccess: RequireProjectAccess;
  /** Telemetry-only connection ID. Never used for authorization. */
  sessionId?: string;
}

export function createProjectAccessGuard({ authStore, principal, automationCredential, maintenanceToken }: ProjectAccessOptions): RequireProjectAccess {
  return async (projectId, action) => {
    assertProjectId(projectId);
    if (automationCredential) {
      if (projectId === SHARED_PROJECT_ID || action !== 'maintain') {
        throw new AuthorizationError('maintenance credential only supports opted-in project maintenance');
      }
      return;
    }
    if (authRequired() && !principal) throw new UnauthorizedMcpError();
    if (projectId === SHARED_PROJECT_ID && action !== 'read') {
      if (!grantsSharedWrite(maintenanceToken)
        || (authRequired() && (principal?.credentialKind !== 'pat'
          || principal.userId !== process.env.LTM_CURATOR_USER_ID))) {
        throw new AuthorizationError('shared scope is read-only');
      }
      if (!authRequired()) return;
      await assertProjectAccess(principal!, projectId, 'maintain', authStore);
      return;
    }
    if (!authRequired()) return;
    await assertProjectAccess(principal!, projectId, action, authStore);
  };
}

export function extractMaintenanceToken(req: Request): string | null {
  return req.headers.get('x-ltm-maintenance-token');
}
