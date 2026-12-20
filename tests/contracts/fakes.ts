// 契約テストで使うin-memoryのfakeと失敗注入wrapper。ルート(Node)とworkerdの両方で読む。
import type { FirestoreDocument, FirestoreGateway, FirestoreTransaction } from '@/lib/storage/firestore-metadata';
import type { IndexStore, MarkdownStore, SqlValue, StoredObject } from '@/lib/storage/contracts';

// Firestore rejects IDs matching __.*__ as reserved (INVALID_ARGUMENT), and
// documents need an even number of path segments while collections need an odd one.
function assertFirestorePath(path: string, kind: 'document' | 'collection'): void {
  const segments = path.split('/');
  if (segments.some((segment) => /^__.*__$/.test(segment))) {
    throw new Error(`Resource id in "${path}" is invalid because it is reserved.`);
  }
  if ((segments.length % 2 === 0) !== (kind === 'document')) {
    throw new Error(`Value for ${kind}Path must point to a ${kind}: ${path}`);
  }
}

export class FakeFirestore implements FirestoreGateway {
  readonly documents = new Map<string, Record<string, unknown>>();
  async get(path: string): Promise<FirestoreDocument> { assertFirestorePath(path, 'document'); return this.snapshot(path); }
  async list(collectionPath: string): Promise<FirestoreDocument[]> {
    assertFirestorePath(collectionPath, 'collection');
    const prefix = `${collectionPath}/`;
    return [...this.documents.keys()].filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/')).map((path) => this.snapshot(path));
  }
  async set(path: string, data: Record<string, unknown>, merge = false): Promise<void> {
    assertFirestorePath(path, 'document');
    this.documents.set(path, merge && this.documents.has(path) ? { ...this.documents.get(path), ...data } : { ...data });
  }
  async update(path: string, data: Record<string, unknown>): Promise<void> { await this.set(path, data, true); }
  async delete(path: string): Promise<void> { assertFirestorePath(path, 'document'); this.documents.delete(path); }
  async runTransaction<T>(fn: (transaction: FirestoreTransaction) => Promise<T>): Promise<T> {
    return fn({
      get: (path) => this.get(path),
      list: (collectionPath) => this.list(collectionPath),
      set: (path, data, merge) => this.set(path, data, merge),
      update: (path, data) => this.update(path, data),
      delete: (path) => this.delete(path),
    });
  }
  private snapshot(path: string): FirestoreDocument {
    const data = this.documents.get(path);
    return { id: path.split('/').at(-1)!, path, exists: data !== undefined, data: () => data };
  }
}

export class FakeMarkdownStore implements MarkdownStore {
  readonly objects = new Map<string, { text: string; updatedAt: Date }>();
  readonly removeFailures = new Set<string>();
  removeAllFailures = false;
  failAfterWrites: number | null = null;
  async read(key: string): Promise<string> {
    const object = this.objects.get(key);
    if (!object) throw new Error(`missing object: ${key}`);
    return object.text;
  }
  async write(key: string, text: string): Promise<StoredObject> {
    if (this.failAfterWrites !== null) {
      if (this.failAfterWrites === 0) throw new Error(`write failed: ${key}`);
      this.failAfterWrites -= 1;
    }
    const updatedAt = new Date();
    this.objects.set(key, { text, updatedAt });
    return { key, size: new TextEncoder().encode(text).byteLength, updatedAt };
  }
  async remove(key: string): Promise<void> {
    if (this.removeAllFailures || this.removeFailures.has(key)) throw new Error(`remove failed: ${key}`);
    this.objects.delete(key);
  }
  async list(prefix: string): Promise<StoredObject[]> {
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, object]) => ({ key, size: new TextEncoder().encode(object.text).byteLength, updatedAt: object.updatedAt }));
  }
}

export class FailingTransactionIndex implements IndexStore {
  constructor(private readonly delegate: IndexStore) {}

  exec(sql: string, args?: readonly SqlValue[]): Promise<void> {
    return this.delegate.exec(sql, args);
  }

  query<T extends object>(sql: string, args?: readonly SqlValue[]): Promise<T[]> {
    return this.delegate.query<T>(sql, args);
  }

  async transaction<T>(): Promise<T> {
    throw new Error('cache transaction failed');
  }

  close(): void | Promise<void> {
    return this.delegate.close?.();
  }
}

export class FailOnceTransactionIndex implements IndexStore {
  failNextTransaction = false;
  constructor(private readonly delegate: IndexStore) {}
  exec(sql: string, args?: readonly SqlValue[]): Promise<void> { return this.delegate.exec(sql, args); }
  query<T extends object>(sql: string, args?: readonly SqlValue[]): Promise<T[]> { return this.delegate.query<T>(sql, args); }
  async transaction<T>(fn: (store: IndexStore) => Promise<T>): Promise<T> {
    if (this.failNextTransaction) {
      this.failNextTransaction = false;
      throw new Error('cache transaction failed once');
    }
    return this.delegate.transaction(fn);
  }
  close(): void | Promise<void> { return this.delegate.close?.(); }
}

/** 任意のgatewayを包み、`failNextTransaction`で次のrunTransactionを1回だけ失敗させる。 */
export class FailOnceGateway implements FirestoreGateway {
  failNextTransaction = false;
  constructor(readonly delegate: FirestoreGateway) {}
  get(path: string): Promise<FirestoreDocument> { return this.delegate.get(path); }
  list(collectionPath: string): Promise<FirestoreDocument[]> { return this.delegate.list(collectionPath); }
  set(path: string, data: Record<string, unknown>, merge?: boolean): Promise<void> { return this.delegate.set(path, data, merge); }
  update(path: string, data: Record<string, unknown>): Promise<void> { return this.delegate.update(path, data); }
  delete(path: string): Promise<void> { return this.delegate.delete(path); }
  async runTransaction<T>(fn: (transaction: FirestoreTransaction) => Promise<T>): Promise<T> {
    if (this.failNextTransaction) {
      this.failNextTransaction = false;
      throw new Error('firestore transaction failed');
    }
    return this.delegate.runTransaction(fn);
  }
}
