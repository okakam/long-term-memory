import type { IndexStore, SqlValue } from '@/lib/storage/contracts';

export interface D1Statement {
  sql: string;
  args?: readonly SqlValue[];
}

function toBinding(value: SqlValue): unknown {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new RangeError(`bigint parameter is outside the safe integer range: ${value}`);
    }
    return Number(value);
  }
  if (value instanceof Uint8Array) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return value;
}

/**
 * D1によるIndexStore。D1には対話的なtransactionがないため`transaction`は使えない。
 * 原子性が必要な処理は、`batch`(全文が1つのtransactionで実行され、失敗時はすべて戻る)か、
 * 条件付きの`UPDATE … RETURNING`1文で表す。
 */
export class D1Sql implements IndexStore {
  constructor(private readonly db: D1Database) {}

  private prepare(sql: string, args: readonly SqlValue[] = []): D1PreparedStatement {
    return this.db.prepare(sql).bind(...args.map(toBinding));
  }

  async exec(sql: string, args: readonly SqlValue[] = []): Promise<void> {
    await this.prepare(sql, args).run();
  }

  async query<T extends object>(sql: string, args: readonly SqlValue[] = []): Promise<T[]> {
    return (await this.prepare(sql, args).all<T>()).results;
  }

  transaction<T>(): Promise<T> {
    throw new Error('D1 does not support interactive transactions');
  }

  /** 文ごとの結果行を、渡した順に返す(`RETURNING`のない書き込みは空配列)。 */
  async batch(statements: readonly D1Statement[]): Promise<object[][]> {
    if (statements.length === 0) return [];
    const results = await this.db.batch<object>(statements.map((statement) => this.prepare(statement.sql, statement.args)));
    return results.map((result) => result.results);
  }
}
