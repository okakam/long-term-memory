import type { D1Sql } from './d1-sql';

/** `ltm_session` cookieのMax-Age。Cloud Runの`SESSION_COOKIE_MAX_AGE`と同じ5日。 */
export const WEB_SESSION_MAX_AGE_SECONDS = 5 * 24 * 60 * 60;

const SESSION_ID_BYTES = 32;
/** 32 byteをpaddingなしのbase64urlにした43文字。これ以外の値はD1へ問い合わせずに拒否する。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 比較が文字列順で正しくなるよう、時刻をtoISOStringの形へ揃える。不正な時刻は例外にする。 */
function isoTimestamp(value: string): string {
  return new Date(value).toISOString();
}

/**
 * D1の`web_sessions.id_hash`。session ID(cookie値)のUTF-8をSHA-256にし、小文字hex(64文字)で返す。
 * 鍵やsaltは使わない(IDが256bitの乱数なので、hashから逆算できない)。
 * `cloudflare/scripts/dev-bootstrap.mjs`等で行を直接作るときも同じ計算にする
 * (Nodeでは`createHash('sha256').update(id, 'utf8').digest('hex')`と一致する)。
 */
export async function hashSessionId(id: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Worker(D1)のweb session。IDは256bitの乱数をbase64urlにした値で、D1にはそのhashだけを保存する。
 * 検証はhashの一致で引き、期限切れ・失効済みは無効として扱う。失効は条件付き`UPDATE … RETURNING`の1文で行う。
 */
export class D1WebSessionStore {
  constructor(private readonly sql: D1Sql) {}

  async create(uid: string, now: string): Promise<{ id: string; expiresAt: string }> {
    const createdAt = isoTimestamp(now);
    const expiresAt = new Date(Date.parse(createdAt) + WEB_SESSION_MAX_AGE_SECONDS * 1000).toISOString();
    const id = base64url(crypto.getRandomValues(new Uint8Array(SESSION_ID_BYTES)));
    await this.sql.exec(
      'INSERT INTO web_sessions (id_hash, uid, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
      [await hashSessionId(id), uid, createdAt, expiresAt],
    );
    return { id, expiresAt };
  }

  async verify(id: string, now: string): Promise<{ uid: string } | null> {
    if (!SESSION_ID_PATTERN.test(id)) return null;
    const rows = await this.sql.query<{ uid: string }>(
      'SELECT uid FROM web_sessions WHERE id_hash = ? AND revoked_at IS NULL AND expires_at > ?',
      [await hashSessionId(id), isoTimestamp(now)],
    );
    return rows[0] ? { uid: rows[0].uid } : null;
  }

  /** 有効なsessionを失効させたときだけtrue。期限切れ・失効済み・未知のIDはfalse。 */
  async revoke(id: string, now: string): Promise<boolean> {
    if (!SESSION_ID_PATTERN.test(id)) return false;
    const at = isoTimestamp(now);
    const rows = await this.sql.query<{ id_hash: string }>(
      'UPDATE web_sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL AND expires_at > ? RETURNING id_hash',
      [at, await hashSessionId(id), at],
    );
    return rows.length > 0;
  }

  /** そのuserの有効なsessionをすべて失効させ、失効させた件数を返す。 */
  async revokeAllForUser(uid: string, now: string): Promise<number> {
    const at = isoTimestamp(now);
    const rows = await this.sql.query<{ id_hash: string }>(
      'UPDATE web_sessions SET revoked_at = ? WHERE uid = ? AND revoked_at IS NULL AND expires_at > ? RETURNING id_hash',
      [at, uid, at],
    );
    return rows.length;
  }
}
