import { afterEach, beforeEach, expect, test } from 'vitest';

import { createPat, requirePatPrincipal, revokePat } from '@/lib/auth/pat-core';
import { AuthStore } from '@/lib/auth/sql-store';
import type { LocalIndexStore } from '../../support/local-index';
import { openAuthDb } from '../../support/auth-db';

let db: LocalIndexStore;
let store: AuthStore;

beforeEach(() => {
  db = openAuthDb();
  store = new AuthStore(db);
});

afterEach(() => { db.close(); });

function withAuthorization(authorization: string): Request {
  return new Request('https://example.test', { headers: { authorization } });
}

test('PAT は発行時だけ平文を返し、DB には hash だけ保存する', async () => {
  const created = await createPat('user-1', 'CLI', undefined, store);
  expect(created.token).toMatch(/^ltm_[A-Za-z0-9_-]+$/);
  expect(created.tokenId).toBeTruthy();
  const row = (await store.rawQuery('SELECT token_hash, token_prefix FROM mcp_tokens'))[0] as { token_hash: string; token_prefix: string };
  expect(row.token_hash).not.toContain(created.token);
  expect(row.token_prefix).toBe(created.token.slice(0, 12));
  await expect(requirePatPrincipal(withAuthorization('Bearer ' + created.token), store))
    .resolves.toMatchObject({ userId: 'user-1', tokenId: created.tokenId });
});

test('PAT は不正 scheme、期限切れ、失効を常に 401 として拒否する', async () => {
  await expect(requirePatPrincipal(withAuthorization('Basic ltm_bad'), store)).rejects.toMatchObject({ status: 401 });
  const expired = await createPat('user-1', 'expired', undefined, store);
  await store.db.exec('UPDATE mcp_tokens SET expires_at = ? WHERE id = ?', [new Date(Date.now() - 1000).toISOString(), expired.tokenId]);
  await expect(requirePatPrincipal(withAuthorization('Bearer ' + expired.token), store)).rejects.toMatchObject({ status: 401 });
  const valid = await createPat('user-1', 'valid', undefined, store);
  await revokePat('user-1', valid.tokenId, store);
  await expect(requirePatPrincipal(withAuthorization('Bearer ' + valid.token), store)).rejects.toMatchObject({ status: 401 });
});
