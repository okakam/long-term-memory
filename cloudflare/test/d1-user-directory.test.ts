import { describe, expect, test } from 'vitest';

import { D1UserDirectory, UserEmailConflictError } from '../src/storage/d1-user-directory';
import { freshD1 } from './d1-helpers';

const NOW = '2026-12-20T00:00:00.000Z';
const LATER = '2026-12-21T00:00:00.000Z';

async function open() {
  const sql = await freshD1();
  return { sql, users: new D1UserDirectory(sql) };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => null, (error: unknown) => error);
}

describe('D1UserDirectory', () => {
  test('upsertしたuserをuidとemailで引ける', async () => {
    const { users } = await open();
    await users.upsert({ uid: 'user-1', email: 'alice@okakam.net', display_name: 'Alice' }, NOW);

    await expect(users.get('user-1')).resolves.toEqual({ uid: 'user-1', email: 'alice@okakam.net', display_name: 'Alice' });
    await expect(users.findByEmail('alice@okakam.net')).resolves.toEqual({ uid: 'user-1', email: 'alice@okakam.net', display_name: 'Alice' });
    await expect(users.get('missing')).resolves.toBeNull();
    await expect(users.findByEmail('bob@okakam.net')).resolves.toBeNull();
  });

  test('同じuidのupsertはemail・表示名・最終ログイン時刻を更新する', async () => {
    const { sql, users } = await open();
    await users.upsert({ uid: 'user-1', email: 'alice@okakam.net', display_name: 'Alice' }, NOW);
    await users.upsert({ uid: 'user-1', email: 'alice.new@okakam.net', display_name: null }, LATER);

    await expect(users.get('user-1')).resolves.toEqual({ uid: 'user-1', email: 'alice.new@okakam.net', display_name: null });
    await expect(users.findByEmail('alice@okakam.net')).resolves.toBeNull();
    await expect(sql.query('SELECT * FROM users')).resolves.toEqual([
      { uid: 'user-1', email: 'alice.new@okakam.net', display_name: null, last_sign_in_at: LATER },
    ]);
  });

  test('emailは前後の空白を除いた小文字で保存・検索する', async () => {
    const { users } = await open();
    await users.upsert({ uid: 'user-1', email: ' Alice@OKAKAM.net ', display_name: 'Alice' }, NOW);
    await expect(users.findByEmail('ALICE@okakam.NET')).resolves.toEqual({ uid: 'user-1', email: 'alice@okakam.net', display_name: 'Alice' });
  });

  test('別uidが使っているemailへのupsertはUserEmailConflictErrorで拒否し、既存の行を変えない', async () => {
    const { sql, users } = await open();
    await users.upsert({ uid: 'user-1', email: 'alice@okakam.net', display_name: 'Alice' }, NOW);
    await users.upsert({ uid: 'user-2', email: 'bob@okakam.net', display_name: 'Bob' }, NOW);

    const inserted = await rejection(users.upsert({ uid: 'user-3', email: 'ALICE@okakam.net', display_name: 'Mallory' }, LATER));
    expect(inserted).toBeInstanceOf(UserEmailConflictError);
    const updated = await rejection(users.upsert({ uid: 'user-2', email: 'alice@okakam.net', display_name: 'Bob' }, LATER));
    expect(updated).toBeInstanceOf(UserEmailConflictError);
    expect((updated as Error).message).not.toContain('alice@okakam.net');

    await expect(users.findByEmail('alice@okakam.net')).resolves.toMatchObject({ uid: 'user-1', display_name: 'Alice' });
    await expect(users.get('user-3')).resolves.toBeNull();
    await expect(sql.query('SELECT uid, email, last_sign_in_at FROM users ORDER BY uid')).resolves.toEqual([
      { uid: 'user-1', email: 'alice@okakam.net', last_sign_in_at: NOW },
      { uid: 'user-2', email: 'bob@okakam.net', last_sign_in_at: NOW },
    ]);
  });
});
