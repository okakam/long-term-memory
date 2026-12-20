import { describe, expect, test } from 'vitest';

import { FirestoreCurationStore } from '@/lib/curation/firestore-store';
import type { FirestoreGateway, MemoryIndexRecord } from '@/lib/storage/firestore-metadata';
import { FirestoreDataError, FirestoreMetadataStore, type TombstoneRecord } from '@/lib/storage/firestore-metadata';

/** 元は`tests/storage/firestore-metadata.test.ts`。ルート(FakeFirestore)とworkerd(DoDocumentGateway)で実行する。 */
export type FirestoreGatewayRunner = (fn: (gateway: FirestoreGateway) => Promise<void>) => Promise<void>;

function record(overrides: Partial<MemoryIndexRecord> = {}): MemoryIndexRecord {
  return {
    id: 'memory-1',
    project_id: 'demo',
    name: 'note',
    type: 'reference',
    description: '説明',
    body_chars: 3,
    content_key: 'projects/demo/memories/note/hash.md',
    content_hash: 'a'.repeat(64),
    tags: ['tag'],
    links: [],
    supersedes: [],
    entities: [],
    triples: [],
    created_at: '2026-09-19T00:00:00.000Z',
    updated_at: '2026-09-19T00:00:00.000Z',
    ...overrides,
  };
}

export function defineFirestoreMetadataContract(name: string, run: FirestoreGatewayRunner): void {
  describe(`FirestoreMetadataStore契約: ${name}`, () => {
    test('shared restore requests persist only audit metadata and complete once', () => run(async (gateway) => {
      const store = new FirestoreCurationStore(gateway);
      const request = await store.createRestoreRequest({
        memory_id: 'memory-1', revision_id: 'revision-1', expected_hash: 'a'.repeat(64),
        requested_by: 'curator-uid', requested_at: '2026-10-12T00:00:00.000Z',
      });
      expect(await gateway.list('projects/_shared/sharedRestoreRequests')).toHaveLength(1);
      await expect(store.listRestoreRequests()).resolves.toEqual([request]);
      await expect(store.completeRestoreRequest(request.id, {
        state: 'succeeded', completed_at: '2026-10-12T01:00:00.000Z',
      })).resolves.toMatchObject({ state: 'succeeded' });
      await expect(store.completeRestoreRequest(request.id, {
        state: 'failed', completed_at: '2026-10-12T02:00:00.000Z', failure_reason: 'restore_conflict',
      })).resolves.toMatchObject({ state: 'succeeded', completed_at: '2026-10-12T01:00:00.000Z' });
    }));

    test('共有projectのmemory indexをFirestore予約IDを避けて保存する', () => run(async (gateway) => {
      const store = new FirestoreMetadataStore(gateway);
      await expect(store.listMemoryIndexes('__shared__')).resolves.toEqual([]);
      await store.putMemoryIndex('__shared__', record({ project_id: '__shared__', content_key: 'projects/__shared__/memories/note/hash.md' }));
      await expect(store.listMemoryIndexes('__shared__')).resolves.toMatchObject([{ id: 'memory-1', project_id: '__shared__' }]);
      expect((await gateway.get('projects/_shared/memories/memory-1')).exists).toBe(true);
    }));

    test('pages_all_records_with_same_timestamp', () => run(async (gateway) => {
      const store = new FirestoreMetadataStore(gateway);
      await store.createProject('demo', 'owner');
      for (let index = 0; index < 501; index += 1) {
        const suffix = String(index).padStart(4, '0');
        await store.putMemoryIndex('demo', record({
          id: `memory-${suffix}`,
          name: `memory-${suffix}`,
          content_key: `projects/demo/memories/memory-${suffix}.md`,
          created_at: '2026-09-19T00:00:00.000Z',
        }));
      }
      const all: string[] = [];
      let after: { created_at: string; id: string } | null = null;
      do {
        const page = await store.listMemoryIndexPage('demo', {
          from: '2026-09-19T00:00:00.000Z', to: '2026-09-20T00:00:00.000Z', after, limit: 25,
        });
        all.push(...page.items.map((item) => item.id));
        after = page.next;
      } while (after !== null);
      expect(all).toHaveLength(501);
      expect(new Set(all).size).toBe(501);
      expect(all).toEqual([...all].sort());
    }));

    test('save transactionはmemoryとname indexを同時に作成する', () => run(async (gateway) => {
      const store = new FirestoreMetadataStore(gateway);
      await store.createProject('demo', 'owner');
      await store.putMemoryIndex('demo', record());

      expect(await store.getMemoryIndex('demo', 'memory-1')).toEqual({ ...record(), status: 'active' });
      expect(await store.getNameIndex('demo', 'note')).toMatchObject({ memory_id: 'memory-1' });
      expect((await store.getProject('demo'))?.revision).toBe(1);
    }));

    test('triplesはnested arrayを避けたobjectで保存し、配列として読み戻す', () => run(async (gateway) => {
      const store = new FirestoreMetadataStore(gateway);
      await store.createProject('demo', 'owner');
      const triples: MemoryIndexRecord['triples'] = [['Firestore', 'rejects', 'nested arrays']];
      await store.putMemoryIndex('demo', record({ triples }));

      expect((await gateway.get('projects/demo/memories/memory-1')).data()?.triples).toStrictEqual([
        { subject: 'Firestore', predicate: 'rejects', object: 'nested arrays' },
      ]);
      expect((await store.getMemoryIndex('demo', 'memory-1'))?.triples).toStrictEqual(triples);
    }));

    test('同一projectのname重複はMemoryConflictErrorになる', () => run(async (gateway) => {
      const store = new FirestoreMetadataStore(gateway);
      await store.createProject('demo', 'owner');
      await store.putMemoryIndex('demo', record());
      await expect(store.putMemoryIndex('demo', record({ id: 'memory-2' })))
        .rejects.toThrow('memory name already exists');
    }));

    test('削除transactionはtombstoneを残しmemory/nameを削除する', () => run(async (gateway) => {
      const store = new FirestoreMetadataStore(gateway);
      await store.createProject('demo', 'owner');
      await store.putMemoryIndex('demo', record());
      const tombstone: TombstoneRecord = {
        project_id: 'demo',
        memory_id: 'memory-1',
        content_key: 'projects/demo/memories/note/hash.md',
        deleted_at: '2026-09-19T00:00:01.000Z',
      };

      await store.deleteMemoryIndex('demo', 'memory-1', tombstone);
      expect(await store.getMemoryIndex('demo', 'memory-1')).toBeNull();
      expect(await store.getNameIndex('demo', 'note')).toBeNull();
      expect(await store.isTombstoned('demo', tombstone.content_key)).toBe(true);
    }));

    test('不正なmetadata型をFirestoreDataErrorとして拒否する', () => run(async (gateway) => {
      const store = new FirestoreMetadataStore(gateway);
      await gateway.set('projects/demo', {
        project_id: 'demo',
        owner_user_id: 'owner',
        created_at: '2026-09-19T00:00:00.000Z',
        updated_at: '2026-09-19T00:00:00.000Z',
        revision: 'not-a-number',
      });
      await expect(store.getProject('demo')).rejects.toBeInstanceOf(FirestoreDataError);
    }));

    test('Firebase UIDをFirestore member document IDとして安全にencodeする', () => run(async (gateway) => {
      const store = new FirestoreMetadataStore(gateway);
      await store.createProject('demo', 'uid/with/slash');

      expect((await gateway.get('projects/demo/members/uid%2Fwith%2Fslash')).exists).toBe(true);
      await expect(store.getMembership('demo', 'uid/with/slash')).resolves.toMatchObject({
        project_id: 'demo',
        user_id: 'uid/with/slash',
        role: 'owner',
      });
    }));
  });
}
