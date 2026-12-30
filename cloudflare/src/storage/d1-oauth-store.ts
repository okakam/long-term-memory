import { SqliteOAuthStore, accessTokenStatement, refreshTokenStatement, tokenSetStatements, transactionHash, type SqlStatement } from '@/lib/oauth/sqlite-store';
import type {
  ConsumeAuthorizationCodeInput,
  OAuthAuthorizationCode,
  OAuthAuthorizationTransaction,
  OAuthRateLimitInput,
  OAuthRefreshToken,
  OAuthRefreshTokenRotation,
  OAuthTokenSet,
  RotateRefreshTokenInput,
} from '@/lib/oauth/types';

import type { D1Sql } from './d1-sql';

const TRANSACTION_COLUMNS = 'id, transaction_hash, transaction_prefix, client_id, redirect_uri, response_type, scope, resource, state, ' +
  'code_challenge, code_challenge_method, csrf_hash, user_id, created_at, expires_at, consumed_at, revoked_at';
const CODE_COLUMNS = 'id, code_hash, code_prefix, user_id, client_id, grant_id, redirect_uri, code_challenge, code_challenge_method, ' +
  'scope, resource, created_at, expires_at, consumed_at, revoked_at';

function revokeGrantStatements(grantId: string, revokedAt: string) {
  return [
    { sql: 'UPDATE oauth_access_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL', args: [revokedAt, grantId] },
    { sql: 'UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL', args: [revokedAt, grantId] },
    {
      sql: 'UPDATE oauth_authorization_codes SET revoked_at = ? WHERE grant_id = ? AND consumed_at IS NULL AND revoked_at IS NULL',
      args: [revokedAt, grantId],
    },
    { sql: 'UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', args: [revokedAt, grantId] },
  ];
}

/**
 * tokenの挿入文(`INSERT … VALUES (?, …)`)を、grantが失効していないときだけ挿入する文に変える。
 * 挿入した行は`RETURNING id`で返るので、発行できたかどうかを判定できる。
 */
function whenGrantActive(statement: SqlStatement, grantId: string): SqlStatement {
  const conditional = statement.sql.replace(/VALUES \(([?, ]+)\)$/,
    'SELECT $1 WHERE EXISTS (SELECT 1 FROM oauth_grants WHERE id = ? AND revoked_at IS NULL) RETURNING id');
  if (conditional === statement.sql) throw new Error('token insert statement has an unexpected shape');
  return { sql: conditional, args: [...statement.args, grantId] };
}

/**
 * D1のOAuth store。D1には対話的なtransactionがないため、SqliteOAuthStoreでtransactionを使うmethodを置き換える。
 * 一回だけの消費は条件付き`UPDATE … RETURNING`の1文で確保し、複数文の書き込みはbatchで原子的に行う。
 */
export class D1OAuthStore extends SqliteOAuthStore {
  constructor(private readonly d1: D1Sql) {
    super(d1);
  }

  override async consumeAuthorizationTransaction(input: { id: string; csrfHash: string; userId: string }): Promise<OAuthAuthorizationTransaction | null> {
    const now = new Date().toISOString();
    const rows = await this.d1.query<OAuthAuthorizationTransaction>(
      'UPDATE oauth_authorization_transactions SET user_id = ?, consumed_at = ? ' +
      'WHERE transaction_hash = ? AND csrf_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ? ' +
      `RETURNING ${TRANSACTION_COLUMNS}`,
      [input.userId, now, transactionHash(input.id), input.csrfHash, now],
    );
    return rows[0] ? { ...rows[0] } : null;
  }

  override async consumeAuthorizationCode(input: ConsumeAuthorizationCodeInput): Promise<OAuthAuthorizationCode | null> {
    const now = new Date().toISOString();
    const rows = await this.d1.query<OAuthAuthorizationCode>(
      'UPDATE oauth_authorization_codes SET consumed_at = ? ' +
      'WHERE code_hash = ? AND client_id = ? AND redirect_uri = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ? ' +
      `RETURNING ${CODE_COLUMNS}`,
      [now, input.codeHash, input.clientId, input.redirectUri, now],
    );
    return rows[0] ?? null;
  }

  override async createTokenSet(value: OAuthTokenSet): Promise<void> {
    await this.d1.batch(tokenSetStatements(value));
  }

  /**
   * 旧refresh tokenを条件付きUPDATEで先に確保し、確保できた1本だけが新tokenを発行する。
   * 確保とbatchの間にgrantが失効することがあるので、新tokenはgrantが有効なときだけ挿入し、挿入できなければnullを返す。
   * 確保後のbatchが失敗した場合、旧tokenは使用済みのまま残り、clientは再認可が必要になる(安全側)。
   */
  override async rotateRefreshToken(input: RotateRefreshTokenInput): Promise<OAuthRefreshTokenRotation> {
    const claimed = await this.d1.query<{ grant_id: string }>(
      'UPDATE oauth_refresh_tokens SET replaced_at = ?, revoked_at = ? ' +
      'WHERE token_hash = ? AND client_id = ? AND revoked_at IS NULL AND replaced_at IS NULL AND expires_at > ? ' +
      'AND (? IS NULL OR resource = ?) ' +
      'AND EXISTS (SELECT 1 FROM oauth_grants g WHERE g.id = oauth_refresh_tokens.grant_id AND g.revoked_at IS NULL) RETURNING grant_id',
      [input.now, input.now, input.refreshTokenHash, input.clientId, input.now, input.resource, input.resource],
    );
    const current = claimed[0];
    if (!current) return null;
    const [accessRows, refreshRows] = await this.d1.batch([
      whenGrantActive(accessTokenStatement(input.next.accessToken), current.grant_id),
      whenGrantActive(refreshTokenStatement(input.next.refreshToken), current.grant_id),
      { sql: 'UPDATE oauth_grants SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL', args: [input.now, current.grant_id] },
    ]);
    if (accessRows?.length !== 1 || refreshRows?.length !== 1) return null;
    return { grant: input.next.grant, tokenSet: input.next };
  }

  override async revokeAccessTokenByHash(tokenHash: string, revokedAt: string): Promise<boolean> {
    const rows = await this.d1.query<{ id: string }>(
      'UPDATE oauth_access_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL RETURNING id',
      [revokedAt, tokenHash],
    );
    return rows.length > 0;
  }

  override async revokeRefreshTokenFamilyByHash(tokenHash: string, revokedAt: string): Promise<boolean> {
    const rows = await this.d1.query<Pick<OAuthRefreshToken, 'family_id' | 'grant_id'>>(
      'SELECT family_id, grant_id FROM oauth_refresh_tokens WHERE token_hash = ?', [tokenHash]);
    const current = rows[0];
    if (!current) return false;
    await this.d1.batch([
      { sql: 'UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL', args: [revokedAt, current.family_id] },
      ...revokeGrantStatements(current.grant_id, revokedAt).filter((statement) => !statement.sql.startsWith('UPDATE oauth_refresh_tokens')),
    ]);
    return true;
  }

  override async revokeByGrantId(grantId: string, revokedAt: string): Promise<void> {
    await this.d1.batch(revokeGrantStatements(grantId, revokedAt));
  }

  /** 同じwindowの行は`ON CONFLICT … DO UPDATE`で原子的に数える。期限切れの行はCronで削除する。 */
  override async takeRateLimit(input: OAuthRateLimitInput): Promise<boolean> {
    const timestamp = Date.parse(input.now);
    if (Number.isNaN(timestamp)) throw new Error('rate limit now must be an ISO timestamp');
    const windowStart = Math.floor(timestamp / (input.windowSeconds * 1000)) * input.windowSeconds;
    const expiresAt = new Date((windowStart + input.windowSeconds) * 1000).toISOString();
    const rows = await this.d1.query<{ count: number }>(
      'INSERT INTO oauth_rate_limits (bucket, key_hash, window_start, count, expires_at) VALUES (?, ?, ?, 1, ?) ' +
      'ON CONFLICT(bucket, key_hash, window_start) DO UPDATE SET count = count + 1 RETURNING count',
      [input.bucket, input.keyHash, windowStart, expiresAt],
    );
    return (rows[0]?.count ?? Number.POSITIVE_INFINITY) <= input.limit;
  }
}
