import { describe, expect, test } from 'vitest';

import { D1WebSessionStore, hashSessionId, WEB_SESSION_MAX_AGE_SECONDS } from '../src/storage/d1-web-session-store';
import { freshD1 } from './d1-helpers';

const NOW = '2026-12-20T00:00:00.000Z';
const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;

function at(ms: number): string {
  return new Date(Date.parse(NOW) + ms).toISOString();
}

async function open() {
  const sql = await freshD1();
  return { sql, store: new D1WebSessionStore(sql) };
}

describe('D1WebSessionStore', () => {
  test('作成したIDで検証でき、IDは256bitの乱数をbase64urlにした文字列で期限は5日後', async () => {
    const { store } = await open();
    const first = await store.create('user-1', NOW);
    const second = await store.create('user-1', NOW);

    expect(first.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.id).not.toBe(second.id);
    expect(first.expiresAt).toBe(at(FIVE_DAYS_MS));
    expect(WEB_SESSION_MAX_AGE_SECONDS).toBe(432_000);
    await expect(store.verify(first.id, NOW)).resolves.toEqual({ uid: 'user-1' });
    await expect(store.verify(second.id, NOW)).resolves.toEqual({ uid: 'user-1' });
  });

  test('D1には平文のIDを保存せず、hashSessionIdのhashだけを保存する', async () => {
    const { sql, store } = await open();
    const { id } = await store.create('user-1', NOW);

    const rows = await sql.query<Record<string, unknown>>('SELECT * FROM web_sessions');
    expect(rows).toHaveLength(1);
    for (const value of Object.values(rows[0])) expect(String(value)).not.toContain(id);
    expect(rows[0]).toEqual({ id_hash: await hashSessionId(id), uid: 'user-1', created_at: NOW, expires_at: at(FIVE_DAYS_MS), revoked_at: null });
    expect(rows[0].id_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('hashSessionIdはIDのUTF-8のSHA-256を小文字hexにする', async () => {
    // echo -n abc | sha256sum
    await expect(hashSessionId('abc')).resolves.toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  test('期限切れのsessionはnullになる', async () => {
    const { store } = await open();
    const { id } = await store.create('user-1', NOW);
    await expect(store.verify(id, at(FIVE_DAYS_MS - 1))).resolves.toEqual({ uid: 'user-1' });
    await expect(store.verify(id, at(FIVE_DAYS_MS))).resolves.toBeNull();
    await expect(store.revoke(id, at(FIVE_DAYS_MS))).resolves.toBe(false);
  });

  test('失効後はnullになり、失効は1回だけ成功する', async () => {
    const { sql, store } = await open();
    const { id } = await store.create('user-1', NOW);
    await expect(store.revoke(id, at(1000))).resolves.toBe(true);
    await expect(store.verify(id, at(2000))).resolves.toBeNull();
    await expect(store.revoke(id, at(3000))).resolves.toBe(false);
    await expect(sql.query('SELECT revoked_at FROM web_sessions')).resolves.toEqual([{ revoked_at: at(1000) }]);
  });

  test('未知・不正な形式のIDは検証も失効もできない', async () => {
    const { store } = await open();
    await store.create('user-1', NOW);
    const unknown = 'A'.repeat(43);
    await expect(store.verify(unknown, NOW)).resolves.toBeNull();
    await expect(store.revoke(unknown, NOW)).resolves.toBe(false);
    for (const malformed of ['', 'short', `${'A'.repeat(43)}=`, 'A'.repeat(44), `${'A'.repeat(42)}+`]) {
      await expect(store.verify(malformed, NOW)).resolves.toBeNull();
      await expect(store.revoke(malformed, NOW)).resolves.toBe(false);
    }
  });

  test('revokeAllForUserは本人の有効なsessionだけを失効し、件数を返す', async () => {
    const { store } = await open();
    const mine = [await store.create('user-1', NOW), await store.create('user-1', NOW)];
    const revokedEarlier = await store.create('user-1', NOW);
    await store.revoke(revokedEarlier.id, NOW);
    const theirs = await store.create('user-2', NOW);

    await expect(store.revokeAllForUser('user-1', at(1000))).resolves.toBe(2);
    for (const session of [...mine, revokedEarlier]) await expect(store.verify(session.id, at(2000))).resolves.toBeNull();
    await expect(store.verify(theirs.id, at(2000))).resolves.toEqual({ uid: 'user-2' });
    await expect(store.revokeAllForUser('user-1', at(3000))).resolves.toBe(0);
  });
});
