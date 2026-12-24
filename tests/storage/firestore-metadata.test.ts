import { describe, expect, test } from 'vitest';

import type { FirestoreDocument, FirestoreGateway, FirestoreTransaction } from '@/lib/storage/firestore-metadata';
import { AdminFirestoreGateway } from '@/lib/storage/firestore-admin';
import { withoutUndefined } from '@/lib/storage/firestore-metadata';

import { defineFirestoreMetadataContract } from '../contracts/firestore-metadata.contract';

// Mirror the Firestore constraint the Admin gateway does not normalize.
function assertNoNestedArrays(value: unknown, insideArray = false): void {
  if (Array.isArray(value)) {
    if (insideArray) throw new Error('Nested arrays are not allowed');
    for (const item of value) assertNoNestedArrays(item, true);
  } else if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    for (const item of Object.values(value)) assertNoNestedArrays(item);
  }
}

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

class FakeFirestore implements FirestoreGateway {
  readonly documents = new Map<string, Record<string, unknown>>();
  private transactionDepth = 0;

  async get(path: string): Promise<FirestoreDocument> {
    assertFirestorePath(path, 'document');
    return this.snapshot(path);
  }

  async list(collectionPath: string): Promise<FirestoreDocument[]> {
    assertFirestorePath(collectionPath, 'collection');
    const prefix = `${collectionPath}/`;
    return [...this.documents.entries()]
      .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
      .map(([path]) => this.snapshot(path));
  }

  async set(path: string, data: Record<string, unknown>, merge = false): Promise<void> {
    assertFirestorePath(path, 'document');
    assertNoNestedArrays(data);
    const previous = this.documents.get(path);
    this.documents.set(path, merge && previous ? { ...previous, ...data } : { ...data });
  }

  async update(path: string, data: Record<string, unknown>): Promise<void> {
    if (!this.documents.has(path)) throw new Error(`missing document: ${path}`);
    await this.set(path, data, true);
  }

  async delete(path: string): Promise<void> {
    assertFirestorePath(path, 'document');
    this.documents.delete(path);
  }

  async runTransaction<T>(fn: (transaction: FirestoreTransaction) => Promise<T>): Promise<T> {
    if (this.transactionDepth > 0) throw new Error('nested transaction');
    this.transactionDepth += 1;
    try {
      const transaction: FirestoreTransaction = {
        get: (path) => this.get(path),
        list: (collectionPath) => this.list(collectionPath),
        set: (path, data, merge) => this.set(path, data, merge),
        update: (path, data) => this.update(path, data),
        delete: (path) => this.delete(path),
      };
      return await fn(transaction);
    } finally {
      this.transactionDepth -= 1;
    }
  }

  private snapshot(path: string): FirestoreDocument {
    const data = this.documents.get(path);
    return {
      id: path.split('/').at(-1)!,
      path,
      exists: data !== undefined,
      data: () => data,
    };
  }
}

defineFirestoreMetadataContract('FakeFirestore', (fn) => fn(new FakeFirestore()));

describe('AdminFirestoreGateway', () => {
  test('optional fieldのundefinedを除いてFirestoreへ書き込む', async () => {
    const writes: Array<{ path: string; data: Record<string, unknown> }> = [];
    const firestore = {
      doc: (path: string) => ({
        set: async (data: Record<string, unknown>) => { writes.push({ path, data }); },
        update: async (data: Record<string, unknown>) => { writes.push({ path, data }); },
      }),
    };
    const gateway = new AdminFirestoreGateway(firestore as never);
    await gateway.set('projects/p/memories/m', {
      name: 'memory', status: 'active', archived_at: undefined, archived_by: undefined, tags: ['a'],
    });
    await gateway.update('projects/p/members/u', { role: 'member', note: undefined });
    expect(writes).toStrictEqual([
      { path: 'projects/p/memories/m', data: { name: 'memory', status: 'active', tags: ['a'] } },
      { path: 'projects/p/members/u', data: { role: 'member' } },
    ]);
  });

  test('withoutUndefinedはnested plain objectも処理しclass instanceと配列は保つ', () => {
    const date = new Date('2026-10-21T00:00:00.000Z');
    expect(withoutUndefined({ event: { reason: undefined, at: date }, ids: ['x'], empty: null })).toStrictEqual({
      event: { at: date }, ids: ['x'], empty: null,
    });
  });
});
