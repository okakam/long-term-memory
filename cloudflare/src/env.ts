import type { DashboardAggregator } from './dashboard-aggregator';
import type { ProjectStore } from './project-store';

export interface Env {
  ASSETS: Fetcher;
  PROJECT_STORE: DurableObjectNamespace<ProjectStore>;
  /** Dashboardの集計(利用者ごとに1つ)。 */
  DASHBOARD: DurableObjectNamespace<DashboardAggregator>;
  MARKDOWN: R2Bucket;
  DB: D1Database;
  // vars(wrangler.jsoncの`vars`)。`nodejs_compat`(compatibility_date 2025-04-01以降)では`process.env`にも入り、
  // `src/lib`の共有code(`authRequired()`、`getOAuthConfiguration()`等)は`process.env`から読む。
  /** `1`ならMCP・web APIで認証を必須にする。 */
  AUTH_REQUIRED: string;
  /** `1`ならMCPのOAuth(DCR/PKCE)を有効にする。`MCP_PUBLIC_URL`がportなしのHTTPSであることを要する。 */
  MCP_OAUTH_ENABLED: string;
  /** 公開URL(OAuth issuer)。 */
  MCP_PUBLIC_URL: string;
  /** `OPTIONS /api/mcp`で許可するorigin(カンマ区切り)。空なら`MCP_PUBLIC_URL`。 */
  MCP_ALLOWED_ORIGINS: string;
  FIREBASE_PROJECT_ID: string;
  ALLOWED_EMAIL_DOMAIN: string;
  /** curatorのFirebase UID。このuserのPATと`LTM_MAINTENANCE_TOKEN`の組だけが`__shared__`へ書ける。 */
  LTM_CURATOR_USER_ID: string;
  /** Web UIへ`GET /api/auth/config`で渡すFirebase client設定(公開値)。未設定なら503を返す。 */
  FIREBASE_API_KEY?: string;
  FIREBASE_AUTH_DOMAIN?: string;
  FIREBASE_APP_ID?: string;
  // secrets(`wrangler secret put`。ローカルは`.dev.vars`)。wrangler.jsoncには書かない。
  /** curatorのshared curation権限(`X-LTM-Maintenance-Token`)。 */
  LTM_MAINTENANCE_TOKEN?: string;
  /** 通常projectの自動棚卸し専用のBearer。 */
  LTM_AUTO_MAINTENANCE_TOKEN?: string;
  /** データ移行の間だけ設定する。あるときだけ`/api/migration/*`が開く(`routes/migration.ts`)。 */
  LTM_MIGRATION_TOKEN?: string;
}
