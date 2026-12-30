// 共通データ(project・member・PAT・利用履歴)をD1へ入れるSQLを作る(入出力なし)。
import { MigrationError, type MigrationBundle } from './transform';

export type D1Table = 'projects' | 'project_members' | 'mcp_tokens' | 'telemetry_events';

const COLUMNS: Record<D1Table, readonly string[]> = {
  projects: ['project_id', 'owner_user_id', 'created_at', 'updated_at'],
  project_members: ['project_id', 'user_id', 'role'],
  mcp_tokens: ['id', 'user_id', 'token_hash', 'token_prefix', 'label', 'audience', 'created_at', 'last_used_at', 'expires_at', 'revoked_at'],
  telemetry_events: [
    'id', 'ts', 'event', 'project_id', 'session_id', 'user_id', 'tool', 'kind', 'ok', 'error_code', 'duration_ms',
    'result_count', 'result_chars', 'maintenance', 'expires_at',
  ],
};
const ORDER: Record<D1Table, string> = {
  projects: 'project_id', project_members: 'project_id, user_id', mcp_tokens: 'id', telemetry_events: 'id',
};

/** 照合のために、入れた列だけを読むSQL。 */
export const TABLE_QUERIES = Object.fromEntries(
  Object.entries(COLUMNS).map(([table, columns]) => [table, `SELECT ${columns.join(', ')} FROM ${table} ORDER BY ${ORDER[table as D1Table]}`]),
) as Record<D1Table, string>;

function literal(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value !== 'string' || value.includes('\0')) throw new MigrationError('unsupported_value');
  // 引用符・改行・`;`・`--`を文に残さないよう、単純な文字列以外は16進で書く(wranglerの文の分割に影響させない)。
  if (/^[\w.:@+/-]*$/.test(value) && !value.includes('--')) return `'${value}'`;
  return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`;
}

/** 表ごとの行。 */
export function tableRows(bundle: Pick<MigrationBundle, 'auth' | 'telemetry'>): Record<D1Table, object[]> {
  return {
    projects: bundle.auth.projects, project_members: bundle.auth.members, mcp_tokens: bundle.auth.tokens, telemetry_events: bundle.telemetry,
  };
}

/** 1行に1文。既にある行は変えないので、途中で失敗しても同じfileを流し直せる。 */
export function renderD1Sql(bundle: Pick<MigrationBundle, 'auth' | 'telemetry'>): string {
  const rows = tableRows(bundle);
  // projectが1件でも入ると公開状態になり取り込みAPIが閉じるので、projectとmemberを最後にする。
  return (['telemetry_events', 'mcp_tokens', 'projects', 'project_members'] as const).flatMap((table) => rows[table].map((row) => {
    const columns = COLUMNS[table];
    const values = columns.map((column) => literal((row as Record<string, unknown>)[column]));
    return `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${values.join(', ')}) ON CONFLICT DO NOTHING;\n`;
  })).join('');
}
