import { describe, expect, test } from 'vitest';

import { hashOpaqueSecret } from '@/lib/oauth/crypto';

import { client, defineOAuthStoreContract, tokenSet } from '../../tests/contracts/oauth-store.contract';
import { D1OAuthStore } from '../src/storage/d1-oauth-store';
import type { D1Sql } from '../src/storage/d1-sql';
import { freshD1 } from './d1-helpers';

defineOAuthStoreContract('D1', async () => new D1OAuthStore(await freshD1()));

/** 最初の`batch`(rotationが旧tokenを確保したあとの書き込み)の直前に`interrupt`を割り込ませる。 */
function interruptBeforeBatch(sql: D1Sql, interrupt: () => Promise<unknown>): D1Sql {
  let pending = true;
  return new Proxy(sql, {
    get(target, key) {
      if (key === 'batch') {
        return async (statements: Parameters<D1Sql['batch']>[0]) => {
          if (pending) {
            pending = false;
            await interrupt();
          }
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('D1 OAuth storeのrotationと失効の競合', () => {
  const first = tokenSet();
  test.each<[string, (store: D1OAuthStore) => Promise<unknown>]>([
    ['Settingsからの失効', (store) => store.revokeGrant('user-1', 'grant-1', '2026-09-21T00:02:00.000Z')],
    ['再利用検知の失効', (store) => store.revokeRefreshTokenFamilyByHash(first.refreshToken.token_hash, '2026-09-21T00:02:00.000Z')],
  ])('旧tokenの確保後に%sが割り込むと、新tokenを発行しない', async (_name, revoke) => {
    const sql = await freshD1();
    const store = new D1OAuthStore(sql);
    await store.registerClient(client());
    await store.createTokenSet(first);
    const next = tokenSet({
      accessToken: { ...first.accessToken, id: 'access-2', token_hash: hashOpaqueSecret('access-next') },
      refreshToken: { ...first.refreshToken, id: 'refresh-2', token_hash: hashOpaqueSecret('refresh-next') },
    });

    const interrupted = new D1OAuthStore(interruptBeforeBatch(sql, () => revoke(store)));
    await expect(interrupted.rotateRefreshToken({
      refreshTokenHash: first.refreshToken.token_hash, clientId: 'client-1', resource: null, now: '2026-09-21T00:02:00.000Z', next,
    })).resolves.toBeNull();

    // storeの読み取りはgrantの失効も反映するので、行そのものがないことを直接確かめる。
    await expect(sql.query('SELECT id FROM oauth_access_tokens WHERE id = ?', ['access-2'])).resolves.toEqual([]);
    await expect(sql.query('SELECT id FROM oauth_refresh_tokens WHERE id = ?', ['refresh-2'])).resolves.toEqual([]);
  });
});
