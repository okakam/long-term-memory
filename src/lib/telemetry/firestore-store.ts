import { getFirestore, type Firestore } from 'firebase-admin/firestore';

import { getFirebaseAdminApp } from '@/lib/auth/firebase';

import {
  connectFields,
  telemetryExpiresAt,
  toolCallFields,
  withTelemetryTimeout,
  type ConnectEvent,
  type TelemetryFields,
  type TelemetryRow,
  type TelemetryStoreLike,
  type ToolCallEvent,
} from './store-core';

export { TELEMETRY_RETENTION_DAYS } from './store-core';

export const TELEMETRY_COLLECTION = 'telemetryEvents';

/** Firestore TTL deletes expired events (`expires_at`). */
type TelemetryDocument = TelemetryFields & { expires_at: Date };

export interface TelemetryEventsBackend {
  add(data: TelemetryDocument): Promise<void>;
  list(options: { from?: Date; to?: Date }): Promise<Record<string, unknown>[]>;
}

function adminBackend(firestore: Firestore): TelemetryEventsBackend {
  const collection = firestore.collection(TELEMETRY_COLLECTION);
  return {
    add: async (data) => { await collection.add(data); },
    list: async ({ from, to }) => {
      let query = collection.orderBy('ts', 'asc');
      if (from) query = query.where('ts', '>=', from.toISOString());
      if (to) query = query.where('ts', '<', to.toISOString());
      return (await query.get()).docs.map((document) => document.data());
    },
  };
}

/**
 * Durable, best-effort telemetry. A failed or slow write must never fail the MCP
 * call being measured, so writes time out and only log. Only aggregate fields are
 * stored; memory bodies and tool inputs never reach this store.
 */
export class FirestoreTelemetryStore implements TelemetryStoreLike {
  constructor(private readonly backend: TelemetryEventsBackend) {}

  async recordToolCall(event: ToolCallEvent): Promise<void> {
    const fields = toolCallFields(event);
    await this.write({ ...fields, expires_at: telemetryExpiresAt(fields.ts) });
  }

  async recordConnect(event: ConnectEvent): Promise<void> {
    const fields = connectFields(event);
    await this.write({ ...fields, expires_at: telemetryExpiresAt(fields.ts) });
  }

  async rows(options: { from?: Date; to?: Date; projectId?: string } = {}): Promise<TelemetryRow[]> {
    const documents = await this.backend.list({ from: options.from, to: options.to });
    return documents
      .filter((document) => !options.projectId || document.project_id === options.projectId)
      .map((document, index) => {
        const { expires_at: _expiresAt, ...row } = document;
        void _expiresAt;
        return { ...row, id: index + 1 } as TelemetryRow;
      });
  }

  close(): void {}

  private async write(data: TelemetryDocument): Promise<void> {
    try {
      await withTelemetryTimeout(this.backend.add(data));
    } catch (error) {
      console.warn(`telemetry write failed: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown'}`);
    }
  }
}

export function createFirestoreTelemetryStore(firestore: Firestore = getFirestore(getFirebaseAdminApp())): FirestoreTelemetryStore {
  return new FirestoreTelemetryStore(adminBackend(firestore));
}
