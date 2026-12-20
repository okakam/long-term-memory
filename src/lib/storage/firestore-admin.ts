import { FieldPath, getFirestore, type Firestore, type Transaction } from 'firebase-admin/firestore';

import { getFirebaseAdminApp } from '@/lib/auth/firebase';
import {
  FirestoreMetadataStore,
  withoutUndefined,
  type FirestoreDocument,
  type FirestoreGateway,
  type FirestoreTransaction,
} from '@/lib/storage/firestore-metadata';

// Cloud Run専用。firebase-admin(Node専用)に依存するため、Workersから読むfirestore-metadata.tsとは分ける。
export class AdminFirestoreGateway implements FirestoreGateway {
  constructor(private readonly firestore: Firestore) {}

  async get(path: string): Promise<FirestoreDocument> {
    return this.snapshot(await this.firestore.doc(path).get());
  }

  async list(collectionPath: string): Promise<FirestoreDocument[]> {
    const snapshot = await this.firestore.collection(collectionPath).get();
    return snapshot.docs.map((doc) => this.snapshot(doc));
  }

  async listMemoryPage(collectionPath: string, options: {
    from: string | null;
    to: string;
    after: { created_at: string; id: string } | null;
    limit: number;
  }): Promise<FirestoreDocument[]> {
    let query = this.firestore.collection(collectionPath)
      .where('created_at', '<', options.to)
      .orderBy('created_at', 'asc')
      .orderBy(FieldPath.documentId(), 'asc');
    if (options.from !== null) query = query.where('created_at', '>=', options.from);
    if (options.after) query = query.startAfter(options.after.created_at, options.after.id);
    const snapshot = await query.limit(options.limit).get();
    return snapshot.docs.map((document) => this.snapshot(document));
  }

  async set(path: string, data: Record<string, unknown>, merge = false): Promise<void> {
    await this.firestore.doc(path).set(withoutUndefined(data), { merge });
  }

  async update(path: string, data: Record<string, unknown>): Promise<void> {
    await this.firestore.doc(path).update(withoutUndefined(data));
  }

  async delete(path: string): Promise<void> {
    await this.firestore.doc(path).delete();
  }

  async runTransaction<T>(fn: (transaction: FirestoreTransaction) => Promise<T>): Promise<T> {
    return this.firestore.runTransaction(async (transaction) => fn(new AdminFirestoreTransaction(transaction, this.firestore)));
  }

  private snapshot(document: { id: string; ref: { path: string }; exists: boolean; data(): Record<string, unknown> | undefined }): FirestoreDocument {
    return {
      id: document.id,
      path: document.ref.path,
      exists: document.exists,
      data: () => document.data(),
    };
  }
}

class AdminFirestoreTransaction implements FirestoreTransaction {
  constructor(private readonly transaction: Transaction, private readonly firestore: Firestore) {}

  async get(path: string): Promise<FirestoreDocument> {
    const document = await this.transaction.get(this.firestore.doc(path));
    return {
      id: document.id,
      path: document.ref.path,
      exists: document.exists,
      data: () => document.data(),
    };
  }

  async list(collectionPath: string): Promise<FirestoreDocument[]> {
    const snapshot = await this.transaction.get(this.firestore.collection(collectionPath));
    return snapshot.docs.map((document) => ({
      id: document.id,
      path: document.ref.path,
      exists: document.exists,
      data: () => document.data(),
    }));
  }

  set(path: string, data: Record<string, unknown>, merge = false): void {
    this.transaction.set(this.firestore.doc(path), withoutUndefined(data), { merge });
  }

  update(path: string, data: Record<string, unknown>): void {
    this.transaction.update(this.firestore.doc(path), withoutUndefined(data));
  }

  delete(path: string): void {
    this.transaction.delete(this.firestore.doc(path));
  }
}

export function createFirestoreMetadataStore(firestore: Firestore = getFirestore(getFirebaseAdminApp())): FirestoreMetadataStore {
  return new FirestoreMetadataStore(createFirestoreGateway(firestore));
}

export function createFirestoreGateway(firestore: Firestore = getFirestore(getFirebaseAdminApp())): FirestoreGateway {
  return new AdminFirestoreGateway(firestore);
}
