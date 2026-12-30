import { AsyncLocalStorage } from 'node:async_hooks';

import {
  FirestoreDataError,
  withoutUndefined,
  type FirestoreDocument,
  type FirestoreGateway,
  type FirestoreTransaction,
} from '@/lib/storage/firestore-metadata';

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS ltm_documents (path TEXT PRIMARY KEY, parent TEXT NOT NULL, data TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS ltm_documents_parent ON ltm_documents (parent, path)',
];

// Cloud Run(Firestore)と同じpath規則を守る。予約ID(__.*__)を拒否し、
// documentは偶数・collectionは奇数のsegment数とする。本番のFirestoreへ戻す場合もpathがそのまま使える。
function assertPath(path: string, kind: 'document' | 'collection'): void {
  const segments = path.split('/');
  if (segments.some((segment) => segment.length === 0)) throw new FirestoreDataError(`empty path segment: ${path}`);
  if (segments.some((segment) => /^__.*__$/.test(segment))) {
    throw new FirestoreDataError(`Resource id in "${path}" is invalid because it is reserved.`);
  }
  if ((segments.length % 2 === 0) !== (kind === 'document')) {
    throw new FirestoreDataError(`Value for ${kind}Path must point to a ${kind}: ${path}`);
  }
}

// Firestoreは配列の中の配列を保存できない。同じ制約を課して、Firestore前提のコードとの差をなくす。
function assertNoNestedArrays(value: unknown, insideArray = false): void {
  if (Array.isArray(value)) {
    if (insideArray) throw new FirestoreDataError('Nested arrays are not allowed');
    for (const item of value) assertNoNestedArrays(item, true);
  } else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) assertNoNestedArrays(item);
  }
}

function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}

/**
 * Durable ObjectのSQLiteに置く文書store。`FirestoreGateway`を実装し、
 * FirestoreMetadataStore・FirestoreMaintenanceStore・FirestoreCurationStoreをDOでそのまま動かす。
 * `set(…, merge)`はFirestore(及び既存テストのFakeFirestore)と同じく最上位fieldを置き換えるmergeとする。
 * `runTransaction`は`storage.transaction()`で包み、例外で書き込みをすべて戻す。
 */
export class DoDocumentGateway implements FirestoreGateway {
  /** 同時に開いたtop-levelのtransactionを順に実行する。 */
  private queue: Promise<unknown> = Promise.resolve();
  /** 実行中のtransactionのcallbackの中かどうか。同時実行と入れ子を区別する。 */
  private readonly inTransaction = new AsyncLocalStorage<true>();

  constructor(private readonly storage: DurableObjectStorage) {
    for (const statement of SCHEMA) storage.sql.exec(statement);
  }

  async get(path: string): Promise<FirestoreDocument> {
    return this.read(path);
  }

  async list(collectionPath: string): Promise<FirestoreDocument[]> {
    return this.readCollection(collectionPath);
  }

  async set(path: string, data: Record<string, unknown>, merge = false): Promise<void> {
    this.write(path, data, merge);
  }

  async update(path: string, data: Record<string, unknown>): Promise<void> {
    this.updateExisting(path, data);
  }

  async delete(path: string): Promise<void> {
    this.remove(path);
  }

  /**
   * Firestoreと同じく、同時に開いた別々のtransactionはどちらも成功させる(DOでは順に実行する)。
   * callbackの中から呼んだ入れ子のtransactionだけを拒否する。
   */
  runTransaction<T>(fn: (transaction: FirestoreTransaction) => Promise<T>): Promise<T> {
    if (this.inTransaction.getStore()) return Promise.reject(new FirestoreDataError('nested transaction'));
    const run = (): Promise<T> => this.inTransaction.run(true, () => this.storage.transaction(() => fn({
      get: async (path) => this.read(path),
      list: async (collectionPath) => this.readCollection(collectionPath),
      set: (path, data, merge) => this.write(path, data, merge),
      update: (path, data) => this.updateExisting(path, data),
      delete: (path) => this.remove(path),
    })));
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /**
   * 全文書の`content_key`(記憶・name・tombstone・棚卸しrevisionの本文key)。Cronの孤立object削除が使う。
   * collectionを指定せずに全文書を見るので、親の記憶が消えたあとに残ったrevision等も参照中として数える。
   */
  contentKeys(): string[] {
    return this.storage.sql
      .exec<{ content_key: SqlStorageValue }>(
        "SELECT DISTINCT json_extract(data, '$.content_key') AS content_key FROM ltm_documents " +
        "WHERE json_extract(data, '$.content_key') IS NOT NULL",
      )
      .toArray()
      .map((row) => row.content_key)
      .filter((key): key is string => typeof key === 'string');
  }

  /** 全文書をpath順に、`after`の次から`limit`件返す(データ移行の照合用)。 */
  page(after: string, limit: number): Array<{ path: string; data: Record<string, unknown> }> {
    return this.storage.sql
      .exec<{ path: string; data: string }>('SELECT path, data FROM ltm_documents WHERE path > ? ORDER BY path LIMIT ?', after, limit)
      .toArray()
      .map((row) => ({ path: row.path, data: JSON.parse(row.data) as Record<string, unknown> }));
  }

  private read(path: string): FirestoreDocument {
    assertPath(path, 'document');
    const row = this.storage.sql.exec<{ data: string }>('SELECT data FROM ltm_documents WHERE path = ?', path).toArray()[0];
    return snapshot(path, row?.data);
  }

  private readCollection(collectionPath: string): FirestoreDocument[] {
    assertPath(collectionPath, 'collection');
    return this.storage.sql
      .exec<{ path: string; data: string }>('SELECT path, data FROM ltm_documents WHERE parent = ? ORDER BY path', collectionPath)
      .toArray()
      .map((row) => snapshot(row.path, row.data));
  }

  private write(path: string, data: Record<string, unknown>, merge = false): void {
    assertPath(path, 'document');
    const clean = withoutUndefined(data);
    assertNoNestedArrays(clean);
    const previous = merge ? this.read(path).data() : undefined;
    const next = previous ? { ...previous, ...clean } : clean;
    this.storage.sql.exec(
      'INSERT INTO ltm_documents (path, parent, data) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data',
      path, parentOf(path), JSON.stringify(next),
    );
  }

  private updateExisting(path: string, data: Record<string, unknown>): void {
    if (!this.read(path).exists) throw new FirestoreDataError(`missing document: ${path}`);
    this.write(path, data, true);
  }

  private remove(path: string): void {
    assertPath(path, 'document');
    this.storage.sql.exec('DELETE FROM ltm_documents WHERE path = ?', path);
  }
}

function snapshot(path: string, raw: string | undefined): FirestoreDocument {
  return {
    id: path.slice(path.lastIndexOf('/') + 1),
    path,
    exists: raw !== undefined,
    // 呼び出し側が結果を書き換えても保存値に影響しないよう、毎回parseし直す。
    data: () => (raw === undefined ? undefined : JSON.parse(raw) as Record<string, unknown>),
  };
}
