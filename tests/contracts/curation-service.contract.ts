import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { Memory } from '@/lib/memory/types';
import type { CloudMemoryService } from '@/lib/memory/cloud-service';
import type { MemoryServicePort } from '@/lib/memory/port';
import { CurationService } from '@/lib/curation/service';
import type { CurationStore } from '@/lib/curation/store';
import type { CurationMemoryCursor, SharedProposal } from '@/lib/curation/types';
import { applySharedRestore, requestSharedRestore } from '@/lib/curation/restore';
import { parseCurationWindow } from '@/lib/curation/window';

import type { CloudMemoryServiceContractEnv } from './cloud-memory-service.contract';
import { hashOf, openMemoryService } from './memory-fixture';

const now = '2026-10-12T00:00:00.000Z';

function memory(id: string, createdAt = '2026-10-01T00:00:00.000Z'): Memory {
  return {
    id, name: id, description: 'Shared knowledge candidate', type: 'session', tags: [], links: [], entities: [], triples: [],
    supersedes: [], body: `Durable fact ${id}`, created_at: createdAt, updated_at: createdAt,
  };
}

function setup(curationStore: CurationStore, total: number) {
  const records = Array.from({ length: total }, (_, index) => ({
    memory: memory(`memory-${String(index).padStart(4, '0')}`),
    content_hash: index.toString(16).padStart(64, '0'),
  }));
  const listCurationMemories = vi.fn(async (
    _projectId: string,
    window: { from: string | null; to: string },
    after: CurationMemoryCursor | null,
    limit: number,
  ) => {
    const filtered = records.filter(({ memory: item }) => Date.parse(item.created_at) < Date.parse(window.to)
      && (window.from === null || Date.parse(item.created_at) >= Date.parse(window.from))
      && (after === null || item.created_at > after.created_at || (item.created_at === after.created_at && item.id > after.id)));
    const selected = filtered.slice(0, limit);
    const last = selected.at(-1)?.memory;
    return {
      items: selected,
      next_after: filtered.length > limit && last ? { created_at: last.created_at, id: last.id } : null,
    };
  });
  const source = {
    curationStore,
    listCurationMemories,
    listMaintenanceMemories: vi.fn(async (projectId: string, after: string | undefined, limit = 25) => ({
      items: records.filter(({ memory: item }) => projectId === '__shared__' && (after === undefined || item.id > after)).slice(0, limit),
      next_after: null,
    })),
    getMaintenanceMemory: vi.fn(async (_projectId: string, memoryId: string) =>
      records.find(({ memory: item }) => item.id === memoryId) ?? null),
  } as unknown as MemoryServicePort;
  const service = new CurationService(source, () => now);
  return { service, curationStore, listCurationMemories, records, source };
}

const memoryId = 'memory-1';
const hash = 'a'.repeat(64);
const revision = { id: 'revision-1', memory_id: memoryId, content_key: 'private/key', content_hash: 'b'.repeat(64), created_at: '2026-10-01T00:00:00.000Z', operation_id: 'op-1', reason_code: 'completed' as const };

/** 復元の対象になるarchived記憶を1件持つservice。 */
function restoreFixture(store: CurationStore) {
  let currentHash = hash;
  let revisions = [revision];
  const service = {
    curationStore: store,
    getMaintenanceMemory: vi.fn(async () => ({
      memory: { id: memoryId, name: 'shared-note', status: 'archived' as const, body: 'private body' },
      content_hash: currentHash,
    })),
    listRevisionsAsync: vi.fn(async () => revisions),
    applyMutationAsync: vi.fn(async () => ({ operation_id: 'restore-operation', outcome: 'applied' as const, memory_ids: [memoryId], revision_ids: ['new-revision'] })),
  } as unknown as MemoryServicePort;
  return {
    service,
    setHash(value: string) { currentHash = value; },
    setRevisions(value: typeof revisions) { revisions = value; },
  };
}

/** ルート(FakeFirestore)とworkerd(DoDocumentGateway)の`FirestoreCurationStore`で実行する。 */
export type CurationStoreRunner = (fn: (store: CurationStore) => Promise<void>) => Promise<void>;

export function defineCurationServiceContract(name: string, run: CurationStoreRunner): void {
  describe(`CurationService契約: ${name}`, () => {
    beforeEach(() => {
      vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'test-curation-signing-secret');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    test('shared source snapshot covers all pages and cursor advances only after every outcome', () => run(async (store) => {
      const { service, curationStore, records } = setup(store, 501);
      const processedIds: string[] = [];
      let page = await service.sourceSnapshot({ project_id: 'alpha', window: { mode: 'schedule', dry_run: false } });
      while (true) {
        processedIds.push(...page.memories.map(({ memory: item }) => item.id));
        await service.recordOutcomes('alpha', page.run_id, page.page_index, page.memories.map(({ memory: item }) => ({
          source_memory_id: item.id, outcome: 'skipped', reason_code: 'not_generalizable',
        })));
        if (!page.next_page) break;
        page = await service.sourceSnapshot({ project_id: 'alpha', after: page.next_page });
      }
      expect(processedIds).toHaveLength(501);
      expect(new Set(processedIds).size).toBe(501);
      await expect(service.complete('alpha', page.run_id)).resolves.toMatchObject({ advanced: true, cursor: now });
      expect(await curationStore.getCursor('alpha')).toBe(now);
      expect(processedIds).toEqual(records.map(({ memory: item }) => item.id));
    }));

    test('manual dry-run pages use signed tokens and do not persist a run or cursor', () => run(async (store) => {
      const { service, curationStore } = setup(store, 30);
      const first = await service.sourceSnapshot({
        project_id: 'alpha', window: { mode: 'manual', dry_run: true, from_date: '2026-10-01', to_date: '2026-10-02' },
      });
      expect(first.memories).toHaveLength(25);
      expect(first.next_page).toBeTruthy();
      const second = await service.sourceSnapshot({ project_id: 'alpha', after: first.next_page! });
      expect(second.memories).toHaveLength(5);
      expect(second.complete).toBe(true);
      expect(await curationStore.getRun(first.run_id)).toBeNull();
      expect(await curationStore.getCursor('alpha')).toBeNull();
    }));

    test('dry-run without explicit dates starts from the current per-project cursor', () => run(async (store) => {
      const { service, curationStore } = setup(store, 0);
      const run = await curationStore.begin('alpha', {
        from: null, to: '2026-10-05T00:00:00.000Z', mode: 'schedule', dry_run: false,
      }, '2026-10-05T00:00:00.000Z');
      await curationStore.savePage(run.run_id, {
        page_index: 0, after: null, next_after: null, snapshot_complete: true, items: [],
      });
      await curationStore.recordOutcomes(run.run_id, 0, []);
      await curationStore.complete(run.run_id, '2026-10-05T00:00:00.000Z');

      const page = await service.sourceSnapshot({ project_id: 'alpha', window: { mode: 'manual', dry_run: true } });
      expect(page.window.from).toBe('2026-10-05T00:00:00.000Z');
      expect(await curationStore.getRun(page.run_id)).toBeNull();
      expect(await curationStore.getCursor('alpha')).toBe('2026-10-05T00:00:00.000Z');
    }));

    test('changed sources from apply conflicts are queued with their current hash for re-evaluation', () => run(async (store) => {
      const { service, curationStore, records } = setup(store, 1);
      const page = await service.sourceSnapshot({ project_id: 'alpha', window: { mode: 'schedule', dry_run: false } });
      const currentHash = 'f'.repeat(64);
      records[0].content_hash = currentHash;
      records[0].memory.body = 'Changed after the curation snapshot.';

      await service.recordOutcomes('alpha', page.run_id, page.page_index, [{
        source_memory_id: records[0].memory.id, outcome: 'skipped', reason_code: 'apply_conflict',
      }]);

      await expect(curationStore.listDeferred('alpha')).resolves.toMatchObject([{
        source_memory_id: records[0].memory.id, content_hash: currentHash, reason_code: 'apply_conflict',
      }]);
    }));

    test('shared target snapshots reduce page size until the JSON limit is met', () => run(async (store) => {
      const { service, source } = setup(store, 0);
      const targets = Array.from({ length: 3 }, (_, index) => ({
        memory: { ...memory(`target-${index}`), body: 'x'.repeat(100 * 1024) },
        content_hash: String(index).padStart(64, 'a'),
      }));
      const requestedLimits: number[] = [];
      vi.mocked(source.listMaintenanceMemories).mockImplementation(async (_projectId, after, limit = 25) => {
        requestedLimits.push(limit);
        const offset = after ? targets.findIndex(({ memory: item }) => item.id === after) + 1 : 0;
        const selected = targets.slice(offset, offset + limit);
        return {
          items: selected,
          next_after: offset + selected.length < targets.length ? selected.at(-1)?.memory.id ?? null : null,
        };
      });
      const page = await service.targetSnapshot();
      expect(page.memories).toHaveLength(1);
      expect(page.memories[0].memory.id).toBe('target-0');
      expect(page.next_page).toBeTruthy();
      expect(requestedLimits).toEqual([25, 12, 6, 3, 1]);
    }));

    test('only curator can create a pending shared restore request', () => run(async (store) => {
      vi.stubEnv('LTM_CURATOR_USER_ID', 'curator');
      const { service } = restoreFixture(store);
      await expect(requestSharedRestore({ userId: 'member' }, {
        memory_id: memoryId, revision_id: revision.id, expected_hash: hash,
      }, service)).rejects.toMatchObject({ status: 403 });
      await expect(requestSharedRestore({ userId: 'curator' }, {
        memory_id: memoryId, revision_id: revision.id, expected_hash: hash,
      }, service, '2026-10-12T00:00:00.000Z')).resolves.toMatchObject({
        memory_id: memoryId, revision_id: revision.id, expected_hash: hash,
        requested_by: 'curator', state: 'pending', requested_at: '2026-10-12T00:00:00.000Z',
      });
      expect(await store.listRestoreRequests()).toHaveLength(1);
    }));

    test('restore worker rechecks current hash and revision and marks stale requests failed', () => run(async (store) => {
      const { service, setHash, setRevisions } = restoreFixture(store);
      const changed = await store.createRestoreRequest({
        memory_id: memoryId, revision_id: revision.id, expected_hash: hash, requested_by: 'curator', requested_at: '2026-10-12T00:00:00.000Z',
      });
      setHash('c'.repeat(64));
      await expect(applySharedRestore(changed.id, service, '2026-10-12T01:00:00.000Z')).resolves.toMatchObject({
        state: 'failed', failure_reason: 'memory_changed',
      });

      const missingRevision = await store.createRestoreRequest({
        memory_id: memoryId, revision_id: revision.id, expected_hash: 'c'.repeat(64), requested_by: 'curator', requested_at: '2026-10-12T00:00:00.000Z',
      });
      setRevisions([]);
      await expect(applySharedRestore(missingRevision.id, service, '2026-10-12T01:00:00.000Z')).resolves.toMatchObject({
        state: 'failed', failure_reason: 'revision_missing',
      });
      expect(service.applyMutationAsync).not.toHaveBeenCalled();
    }));

    test('restore request applies once with a stable mutation operation id', () => run(async (store) => {
      const { service } = restoreFixture(store);
      const request = await store.createRestoreRequest({
        memory_id: memoryId, revision_id: revision.id, expected_hash: hash, requested_by: 'curator', requested_at: '2026-10-12T00:00:00.000Z',
      });
      await expect(applySharedRestore(request.id, service, '2026-10-12T01:00:00.000Z')).resolves.toMatchObject({ state: 'succeeded' });
      await expect(applySharedRestore(request.id, service, '2026-10-12T02:00:00.000Z')).resolves.toMatchObject({ state: 'succeeded' });
      expect(service.applyMutationAsync).toHaveBeenCalledTimes(1);
      expect(service.applyMutationAsync).toHaveBeenCalledWith(expect.objectContaining({
        operation_id: `shared-restore-${request.id}`,
        project_id: '__shared__', expected_hashes: { [memoryId]: hash },
        action: { type: 'restore', memory_id: memoryId, revision_id: revision.id },
      }));
    }));

    test.each(['getMaintenanceMemory', 'listRevisionsAsync', 'applyMutationAsync'] as const)('transient %s errors keep the restore request pending for a later write run', (operation) => run(async (store) => {
      const { service } = restoreFixture(store);
      const request = await store.createRestoreRequest({
        memory_id: memoryId, revision_id: revision.id, expected_hash: hash, requested_by: 'curator', requested_at: '2026-10-12T00:00:00.000Z',
      });
      vi.mocked(service[operation]).mockRejectedValueOnce(new Error('temporary storage failure'));

      const pending = await applySharedRestore(request.id, service, '2026-10-12T01:00:00.000Z');
      expect(pending).toMatchObject({ id: request.id, state: 'pending' });
      expect(pending).not.toHaveProperty('completed_at');
      await expect(store.getRestoreRequest(request.id)).resolves.toMatchObject({ state: 'pending' });
      await expect(applySharedRestore(request.id, service, '2026-10-12T02:00:00.000Z')).resolves.toMatchObject({
        id: request.id, state: 'succeeded',
      });
    }));

    test('incomplete_run_cannot_advance_cursor', () => run(async (store) => {
      const window = parseCurationWindow({ mode: 'schedule', dry_run: false }, '2026-10-12T00:00:00.000Z');
      const started = await store.begin('alpha', window, '2026-10-12T00:00:00.000Z');
      await store.savePage(started.run_id, {
        page_index: 0,
        after: null,
        next_after: null,
        snapshot_complete: true,
        items: [{ memory_id: 'memory-1', content_hash: 'a'.repeat(64) }],
      });
      await expect(store.complete(started.run_id)).resolves.toMatchObject({ advanced: false });
      await expect(store.getCursor('alpha')).resolves.toBeNull();

      await store.recordOutcomes(started.run_id, 0, [{ source_memory_id: 'memory-1', outcome: 'skipped', reason_code: 'not_generalizable' }]);
      await expect(store.complete(started.run_id)).resolves.toMatchObject({ advanced: true });
      await expect(store.getCursor('alpha')).resolves.toBe('2026-10-12T00:00:00.000Z');
    }));
  });
}

/** 保存した直後の記憶も対象期間に入るよう、時計を1分進める。 */
function curationFor(service: CloudMemoryService): CurationService {
  return new CurationService(service, () => new Date(Date.now() + 60_000).toISOString());
}

async function sharedCount(service: CloudMemoryService): Promise<number> {
  return (await service.listProjects()).find((project) => project.id === '__shared__')?.count ?? 0;
}

async function proposalFor(service: CloudMemoryService, memoryName: string, target?: { id: string; hash: string }): Promise<SharedProposal> {
  const source = await service.get('alpha', memoryName);
  const sourceHash = await hashOf(service, source, 'alpha');
  const page = await curationFor(service).sourceSnapshot({ project_id: 'alpha', window: { mode: 'schedule', dry_run: false } });
  return {
    operation_id: 'model-generated-id',
    run_id: page.run_id,
    page_index: page.page_index,
    confidence: 0.97,
    ...(target ? { target_memory_id: target.id, expected_target_hash: target.hash } : {}),
    source_refs: [{ project_id: 'alpha', memory_id: source.id, memory: source.name, content_hash: sourceHash }],
    evidence: [{ project_id: 'alpha', memory_id: source.id, content_hash: sourceHash, start: 0, end: source.body.length }],
    memory: {
      name: 'workspace-guideline',
      description: 'A reusable workspace guideline',
      type: 'reference',
      body: 'Shared guidance: keep workspace job inputs versioned.',
      tags: ['workspace'],
    },
    reason_code: 'generalizable',
  };
}

/** 共有集約の提案を`__shared__`へ反映する条件。ルート(SQLite + FakeFirestore)とworkerd(DO SQLite)で実行する。 */
export function defineCurationApplyContract(name: string, env: CloudMemoryServiceContractEnv): void {
  describe(`共有集約の反映の契約: ${name}`, () => {
    beforeEach(() => {
      vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'shared-maintenance-secret');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    test('promotes only the cited active source and preserves source_refs without editing it', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['alpha']);
      const source = await service.save('alpha', {
        name: 'job-input-guideline', description: 'Reusable guideline', type: 'reference',
        body: 'Shared guidance: keep workspace job inputs versioned.',
      });
      const candidate = await proposalFor(service, source.name);
      const curation = curationFor(service);

      await expect(curation.applyProposal(candidate)).resolves.toMatchObject({ outcome: 'promoted' });
      expect(await service.get('alpha', source.id)).toMatchObject({ status: 'active', body: source.body });
      const shared = await service.get('__shared__', 'workspace-guideline');
      expect(shared.source_refs).toEqual([{ project_id: 'alpha', memory: source.name }]);
    }));

    test('rejects archived or changed source after snapshot', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['alpha']);
      const source = await service.save('alpha', {
        name: 'job-input-guideline', description: 'Reusable guideline', type: 'reference',
        body: 'Shared guidance: keep workspace job inputs versioned.',
      });
      const proposal = await proposalFor(service, source.name);
      await service.update('alpha', source.name, { body: 'The source changed after the snapshot.' });
      const curation = curationFor(service);
      await expect(curation.applyProposal(proposal)).resolves.toMatchObject({ outcome: 'conflict' });
      expect(await sharedCount(service)).toBe(0);
    }));

    test('shared cap defers new candidates and never calls permanent delete', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['alpha']);
      for (let index = 0; index < 40; index += 1) {
        await service.save('__shared__', {
          name: `shared-memory-${index}`,
          description: `Shared memory ${index}`,
          type: 'reference',
          body: `Reusable shared information ${index}.`,
        });
      }
      const source = await service.save('alpha', {
        name: 'job-input-guideline', description: 'Reusable guideline', type: 'reference',
        body: 'Shared guidance: keep workspace job inputs versioned.',
      });
      const candidate = await proposalFor(service, source.name);
      const forget = vi.spyOn(service, 'forget');
      const curation = curationFor(service);

      await expect(curation.applyProposal(candidate)).resolves.toMatchObject({ outcome: 'deferred' });
      expect((await service.listMaintenanceMemories('__shared__', undefined, 500)).items).toHaveLength(40);
      expect(await service.curationStore.listDeferred('alpha')).toHaveLength(1);
      expect(forget).not.toHaveBeenCalled();

      await service.forget('__shared__', 'shared-memory-0');
      forget.mockClear();
      const reconsidered = await proposalFor(service, source.name);
      await expect(curationFor(service).applyProposal(reconsidered))
        .resolves.toMatchObject({ outcome: 'promoted' });
      expect((await service.listMaintenanceMemories('__shared__', undefined, 500)).items).toHaveLength(40);
      expect(await service.curationStore.listDeferred('alpha')).toHaveLength(0);
      expect(forget).not.toHaveBeenCalled();
    }));

    test('candidate secrets and identifiers are skipped before shared storage', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['alpha']);
      const source = await service.save('alpha', {
        name: 'private-contact', description: 'Contact detail', type: 'reference',
        body: 'Reach the author at person@example.test for help.',
      });
      const candidate = await proposalFor(service, source.name);
      const curation = curationFor(service);
      await expect(curation.applyProposal(candidate)).resolves.toMatchObject({ outcome: 'no_op' });
      expect(await sharedCount(service)).toBe(0);
    }));

    test('a token at the start of a line is skipped before shared storage', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['alpha']);
      const source = await service.save('alpha', {
        name: 'token-note', description: 'Token note', type: 'reference',
        body: `Use this value:\n${['gh', 'p_', 'aB3dE5gH7j'.repeat(4)].join('')}`,
      });
      const candidate = await proposalFor(service, source.name);
      const curation = curationFor(service);
      await expect(curation.applyProposal(candidate)).resolves.toMatchObject({ outcome: 'no_op' });
      expect(await sharedCount(service)).toBe(0);
    }));

    test('source structured fields are checked before shared storage', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['alpha']);
      const source = await service.save('alpha', {
        name: 'structured-guideline', description: 'Reusable guideline', type: 'reference',
        body: 'Shared guidance: keep workspace job inputs versioned.',
        entities: [{ name: 'Maintainer', aliases: ['person@example.test'] }],
      });
      const candidate = await proposalFor(service, source.name);
      const curation = curationFor(service);

      await expect(curation.applyProposal(candidate)).resolves.toMatchObject({ outcome: 'no_op' });
      expect(await sharedCount(service)).toBe(0);
    }));

    test('proposal structured fields are checked before shared storage', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['alpha']);
      const source = await service.save('alpha', {
        name: 'structured-guideline', description: 'Reusable guideline', type: 'reference',
        body: 'Shared guidance: keep workspace job inputs versioned.',
      });
      const candidate = await proposalFor(service, source.name);
      candidate.memory = {
        ...candidate.memory,
        tags: ['workspace', 'access_token=private-value'],
        links: ['https://example.test/person@example.test'],
        entities: [
          { name: 'service', aliases: ['person@example.test'] },
          { name: 'api_key=private-value', aliases: [] },
        ],
        triples: [['service', 'uses', 'api_key=private-value']],
        supersedes: ['password=private-value'],
      };
      const curation = curationFor(service);

      await expect(curation.applyProposal(candidate)).resolves.toMatchObject({ outcome: 'no_op' });
      expect(await sharedCount(service)).toBe(0);
    }));
  });
}
