import { describe, expect, test } from 'vitest';

import type { IndexStore } from '@/lib/storage/contracts';

export interface OpenedIndexStore {
  store: IndexStore;
  close(): Promise<void>;
}

/**
 * IndexStoreの契約。ルート(better-sqlite3のLocalIndexStore)とworkerd(DO SQLite)の両方で実行する。
 * `withStore`はstoreを開いてfnを実行し、最後に閉じる(workerdではDOの中で実行する)。
 */
export function defineIndexStoreContract(name: string, withStore: (fn: (store: IndexStore) => Promise<void>) => Promise<void>): void {
  describe(`IndexStore契約: ${name}`, () => {
    test('execとqueryでパラメータ付きの行を読み書きできる', () => withStore(async (store) => {
      await store.exec('CREATE TABLE contract_items (id TEXT PRIMARY KEY, n INTEGER, note TEXT)');
      await store.exec('INSERT INTO contract_items (id, n, note) VALUES (?, ?, ?)', ['a', 1, 'first']);
      await store.exec('INSERT INTO contract_items (id, n, note) VALUES (?, ?, ?)', ['b', BigInt(5), null]);
      expect(await store.query('SELECT id, n, note FROM contract_items ORDER BY id')).toEqual([
        { id: 'a', n: 1, note: 'first' },
        { id: 'b', n: 5, note: null },
      ]);
      expect(await store.query('SELECT id FROM contract_items WHERE id = ?', ['missing'])).toEqual([]);
    }));

    test('transactionは戻り値を返し、書き込みを確定する', () => withStore(async (store) => {
      await store.exec('CREATE TABLE contract_tx (id TEXT PRIMARY KEY)');
      const result = await store.transaction(async (tx) => {
        await tx.exec('INSERT INTO contract_tx (id) VALUES (?)', ['kept']);
        return (await tx.query<{ id: string }>('SELECT id FROM contract_tx')).length;
      });
      expect(result).toBe(1);
      expect(await store.query('SELECT id FROM contract_tx')).toEqual([{ id: 'kept' }]);
    }));

    test('transaction中の例外で、その中の書き込みをすべて戻す', () => withStore(async (store) => {
      await store.exec('CREATE TABLE contract_rollback (id TEXT PRIMARY KEY)');
      await store.exec('INSERT INTO contract_rollback (id) VALUES (?)', ['before']);
      await expect(store.transaction(async (tx) => {
        await tx.exec('INSERT INTO contract_rollback (id) VALUES (?)', ['inside-1']);
        await Promise.resolve();
        await tx.exec('INSERT INTO contract_rollback (id) VALUES (?)', ['inside-2']);
        throw new Error('boom');
      })).rejects.toThrow('boom');
      expect(await store.query('SELECT id FROM contract_rollback')).toEqual([{ id: 'before' }]);
    }));

    test('制約違反はtransactionを失敗させ、先行する書き込みも戻す', () => withStore(async (store) => {
      await store.exec('CREATE TABLE contract_unique (id TEXT PRIMARY KEY)');
      await store.exec('INSERT INTO contract_unique (id) VALUES (?)', ['dup']);
      await expect(store.transaction(async (tx) => {
        await tx.exec('INSERT INTO contract_unique (id) VALUES (?)', ['new']);
        await tx.exec('INSERT INTO contract_unique (id) VALUES (?)', ['dup']);
      })).rejects.toThrow();
      expect(await store.query('SELECT id FROM contract_unique ORDER BY id')).toEqual([{ id: 'dup' }]);
    }));

    test('入れ子のtransactionは内側の例外で内側の書き込みだけを戻す', () => withStore(async (store) => {
      await store.exec('CREATE TABLE contract_nested (id TEXT PRIMARY KEY)');
      await store.transaction(async (tx) => {
        await tx.exec('INSERT INTO contract_nested (id) VALUES (?)', ['outer']);
        await expect(tx.transaction(async (inner) => {
          await inner.exec('INSERT INTO contract_nested (id) VALUES (?)', ['inner-failed']);
          throw new Error('inner failure');
        })).rejects.toThrow('inner failure');
        await tx.transaction(async (inner) => {
          await inner.exec('INSERT INTO contract_nested (id) VALUES (?)', ['inner-ok']);
        });
      });
      expect(await store.query('SELECT id FROM contract_nested ORDER BY id')).toEqual([{ id: 'inner-ok' }, { id: 'outer' }]);
    }));

    test('contentlessのFTS5 trigramで日本語3文字以上の語を検索できる', () => withStore(async (store) => {
      await store.exec("CREATE VIRTUAL TABLE contract_fts USING fts5(name, body, content='', contentless_delete=1, tokenize='trigram')");
      await store.exec('INSERT INTO contract_fts (rowid, name, body) VALUES (?, ?, ?)', [1, 'deploy', '長期記憶サービスの本番デプロイ']);
      await store.exec('INSERT INTO contract_fts (rowid, name, body) VALUES (?, ?, ?)', [2, 'other', '関係のない内容']);
      expect(await store.query('SELECT rowid AS id FROM contract_fts WHERE contract_fts MATCH ?', ['"長期記憶"'])).toEqual([{ id: 1 }]);
      await store.exec('DELETE FROM contract_fts WHERE rowid = ?', [1]);
      expect(await store.query('SELECT rowid AS id FROM contract_fts WHERE contract_fts MATCH ?', ['"長期記憶"'])).toEqual([]);
    }));
  });
}
