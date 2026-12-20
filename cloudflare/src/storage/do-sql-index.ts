import type { IndexStore, SqlValue } from '@/lib/storage/contracts';

function toBinding(value: SqlValue): SqlStorageValue {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new RangeError(`bigint parameter is outside the safe integer range: ${value}`);
    }
    return Number(value);
  }
  if (value instanceof Uint8Array) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  return value;
}

function run(storage: DurableObjectStorage, sql: string, args: readonly SqlValue[]): Record<string, SqlStorageValue>[] {
  return storage.sql.exec(sql, ...args.map(toBinding)).toArray();
}

/** transactionの中でfnへ渡すstore。入れ子のtransactionは`storage.transaction`の入れ子(savepoint)にする。 */
class DoSqlTransactionStore implements IndexStore {
  constructor(private readonly storage: DurableObjectStorage) {}

  async exec(sql: string, args: readonly SqlValue[] = []): Promise<void> {
    run(this.storage, sql, args);
  }

  async query<T extends object>(sql: string, args: readonly SqlValue[] = []): Promise<T[]> {
    return run(this.storage, sql, args) as T[];
  }

  transaction<T>(fn: (store: IndexStore) => Promise<T>): Promise<T> {
    return this.storage.transaction(() => fn(this));
  }
}

/**
 * Durable ObjectのSQLite(`ctx.storage.sql`)によるIndexStore。
 * DOのSQLiteでは`BEGIN`/`SAVEPOINT`が使えないため、`storage.transaction()`で包む。
 * その中で例外が出ると、SQLの書き込みはすべてrollbackされる(2026-12-20にworkerdで確認)。
 * transactionの中で外部I/O(R2、fetch)をawaitしてはならない。
 */
export class DoSqlIndexStore implements IndexStore {
  constructor(private readonly storage: DurableObjectStorage) {}

  async exec(sql: string, args: readonly SqlValue[] = []): Promise<void> {
    run(this.storage, sql, args);
  }

  async query<T extends object>(sql: string, args: readonly SqlValue[] = []): Promise<T[]> {
    return run(this.storage, sql, args) as T[];
  }

  transaction<T>(fn: (store: IndexStore) => Promise<T>): Promise<T> {
    return this.storage.transaction(() => fn(new DoSqlTransactionStore(this.storage)));
  }
}
