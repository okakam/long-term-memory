import { env } from 'cloudflare:workers';

import { D1Sql } from '../src/storage/d1-sql';

// test間でD1の状態が残っても干渉しないよう、openのたびに認証・OAuthの表を空にする。
const TABLES = [
  'oauth_rate_limits', 'oauth_refresh_tokens', 'oauth_access_tokens', 'oauth_authorization_codes',
  'oauth_authorization_transactions', 'oauth_grants', 'oauth_clients', 'mcp_tokens', 'project_members', 'projects',
];

export async function freshD1(): Promise<D1Sql> {
  const sql = new D1Sql(env.DB);
  await sql.batch(TABLES.map((table) => ({ sql: `DELETE FROM ${table}` })));
  return sql;
}
