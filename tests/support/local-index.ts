// test専用のSQLite。本番の検索indexはDO SQLite(`cloudflare/src/storage/do-sql-index.ts`)である。
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { splitStatements } from '@/lib/db/migrate-core';
import type { IndexStore, SqlValue } from '@/lib/storage/contracts';

export const INDEX_SCHEMA_SQL = readFileSync(resolve(import.meta.dirname, '../../src/lib/db/schema.sql'), 'utf8');

/** transactionの中でfnへ渡すstore。入れ子のtransactionはSAVEPOINTにし、内側の例外では内側の書き込みだけを戻す。 */
class LocalTransactionStore implements IndexStore {
  private savepointId = 0;

  constructor(private readonly db: Database.Database) {}

  async exec(sql: string, args: readonly SqlValue[] = []): Promise<void> {
    this.db.prepare(sql).run(...args);
  }

  async query<T extends object>(sql: string, args: readonly SqlValue[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...args) as T[];
  }

  async transaction<T>(fn: (store: IndexStore) => Promise<T>): Promise<T> {
    const savepoint = 'ltm_nested_' + this.savepointId++;
    this.db.exec('SAVEPOINT ' + savepoint);
    try {
      const result = await fn(this);
      this.db.exec('RELEASE SAVEPOINT ' + savepoint);
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO SAVEPOINT ' + savepoint);
      this.db.exec('RELEASE SAVEPOINT ' + savepoint);
      throw error;
    }
  }
}

export class LocalIndexStore implements IndexStore {
  /** 同じconnectionで同時に開いたtransactionが混ざらないよう、top-levelのtransactionを直列化する。 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(public readonly db: Database.Database) {}

  async exec(sql: string, args: readonly SqlValue[] = []): Promise<void> {
    this.db.prepare(sql).run(...args);
  }

  async query<T extends object>(sql: string, args: readonly SqlValue[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...args) as T[];
  }

  /** fnの中では渡されたstoreを使う。fnの中から外側のstoreの`transaction`を呼ぶと待ち続ける。 */
  transaction<T>(fn: (store: IndexStore) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.db.exec('BEGIN');
      try {
        const result = await fn(new LocalTransactionStore(this.db));
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  close(): void {
    this.db.close();
  }
}

/** `src/lib/db/schema.sql`を適用した空のDBを開く。版の移行は`migrateIndexStore`が行う(`tests/lib/db/migrate.test.ts`)。 */
export function openLocalDb(path = ':memory:'): LocalIndexStore {
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  for (const statement of splitStatements(INDEX_SCHEMA_SQL)) db.exec(statement);
  return new LocalIndexStore(db);
}
