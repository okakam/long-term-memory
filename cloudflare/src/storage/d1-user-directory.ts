import type { D1Sql } from './d1-sql';

export interface DirectoryUser {
  uid: string;
  email: string;
  display_name: string | null;
}

/**
 * 別のuidが既に使っているemailでupsertした。emailの付け替えはmember追加の検索先を別人へ変えうるので、
 * 自動では行わずに拒否する(Firebaseで同じemailのaccountを作り直した場合は、古い行を運用で消す)。
 * messageにemailを含めない。
 */
export class UserEmailConflictError extends Error {
  constructor() {
    super('email is already registered to another user');
    this.name = 'UserEmailConflictError';
  }
}

/** Cloud Runのmember検索(`findFirebaseUserIdByEmail`)と同じく、前後の空白を除いて小文字にする。 */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Webで一度でもログインしたFirebase userの台帳(D1の`users`)。Workerのmember追加はemailでここを引く。
 * emailは小文字で一意に保つ。
 */
export class D1UserDirectory {
  constructor(private readonly sql: D1Sql) {}

  /**
   * uidの行を作るか、email・表示名・最終ログイン時刻を更新する。別uidが同じemailを持つときは
   * 何も書かずに`UserEmailConflictError`を投げる。判定と書き込みは1文で行う。
   */
  async upsert(user: { uid: string; email: string; display_name?: string | null }, now: string): Promise<void> {
    const email = normalizeEmail(user.email);
    // INSERT … SELECTのUPSERTでは、ONの曖昧さを避けるためSELECTにWHEREが必要(ここでは重複emailの判定を兼ねる)。
    const rows = await this.sql.query<{ uid: string }>(
      'INSERT INTO users (uid, email, display_name, last_sign_in_at) ' +
      'SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = ? AND uid <> ?) ' +
      'ON CONFLICT(uid) DO UPDATE SET email = excluded.email, display_name = excluded.display_name, ' +
      'last_sign_in_at = excluded.last_sign_in_at RETURNING uid',
      [user.uid, email, user.display_name ?? null, now, email, user.uid],
    );
    if (rows.length === 0) throw new UserEmailConflictError();
  }

  async findByEmail(email: string): Promise<DirectoryUser | null> {
    const rows = await this.sql.query<DirectoryUser>(
      'SELECT uid, email, display_name FROM users WHERE email = ?',
      [normalizeEmail(email)],
    );
    return rows[0] ?? null;
  }

  async get(uid: string): Promise<DirectoryUser | null> {
    const rows = await this.sql.query<DirectoryUser>('SELECT uid, email, display_name FROM users WHERE uid = ?', [uid]);
    return rows[0] ?? null;
  }
}
