import { afterEach, describe, expect, test, vi } from 'vitest';

import { computeHash } from '@/lib/markdown/hash';
import { DEFAULT_MAINTENANCE_SETTINGS } from '@/lib/maintenance/policy';
import { serializeMemory } from '@/lib/markdown/frontmatter';
import type { Memory } from '@/lib/memory/types';
import { KeyedMutex } from '@/lib/memory/mutex';
import { FirestoreMetadataStore } from '@/lib/storage/firestore-metadata';
import { CloudMemoryService } from '@/lib/memory/cloud-service';
import type { IndexStore } from '@/lib/storage/contracts';

import { FailingTransactionIndex, FailOnceGateway, FailOnceTransactionIndex, FakeMarkdownStore } from './fakes';

export interface CloudMemoryServiceDeps {
  /** schemaを適用済みの検索index。 */
  newIndex(): Promise<IndexStore>;
  /** metadataの文書gateway。`failNextTransaction`で次のtransactionを失敗させられる。 */
  newGateway(): FailOnceGateway;
}

export interface CloudMemoryServiceContractEnv {
  run(fn: (deps: CloudMemoryServiceDeps) => Promise<void>): Promise<void>;
  /** indexが揮発する環境(Cloud Runの/tmp)か。DO SQLiteは永続なのでfalse。 */
  ephemeralIndex: boolean;
}

/** 元は`tests/lib/memory/cloud-service.test.ts`。ルート(SQLite + FakeFirestore)とworkerd(DO SQLite)で実行する。 */
export function defineCloudMemoryServiceContract(name: string, env: CloudMemoryServiceContractEnv): void {
  describe(`CloudMemoryService契約: ${name}`, () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    test('CloudMemoryService save はURL出典を構造化しsource_refsと分離して保存する', () => env.run(async (deps) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');

    const saved = await service.save('demo', {
      name: 'source-note', description: 'External source', type: 'reference',
      body: 'Reference text\n\nURL: https://example.test/doc?version=2',
      source_refs: [{ project_id: 'origin', memory: 'source-memory' }],
    });

    expect(saved).toMatchObject({
      sources: [{ kind: 'url', url: 'https://example.test/doc?version=2', captured_at: '2026-10-01T00:00:00.000Z' }],
      source_refs: [{ project_id: 'origin', memory: 'source-memory' }],
      last_reviewed_at: '2026-10-01T00:00:00.000Z',
      next_review_at: '2027-03-30T00:00:00.000Z',
    });
    expect(await service.get('demo', saved.id)).toMatchObject({ sources: saved.sources, source_refs: saved.source_refs });
    }));

    test('確認日時のないURL出典を持つ記憶を、本文を変えずに更新・link・renameできる', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), new FakeMarkdownStore(), metadata, new KeyedMutex(), 'projects');
    const saved = await service.save('demo', {
      name: 'source-note', description: 'before', type: 'reference', body: 'URL: https://example.test/doc',
    });

    await service.update('demo', saved.id, { description: 'after' });
    await service.linkMemories('demo', 'source-note', 'other-note');
    await service.rename('demo', 'source-note', 'renamed-note');

    expect(await service.get('demo', saved.id)).toMatchObject({
      name: 'renamed-note', description: 'after', links: ['other-note'], sources: saved.sources,
    });
    }));

    test('maintenance cloud pages use canonical active records and Firestore link observations persist', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const firestore = deps.newGateway();
    const metadata = new FirestoreMetadataStore(firestore);
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');
    const first = await service.save('demo', { name: 'first-memory', description: 'first', type: 'project', body: 'First fact.' });
    const second = await service.save('demo', { name: 'second-memory', description: 'second', type: 'project', body: 'Second fact.' });
    const settings = await service.maintenanceStore.saveSettings('demo', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);

    const firstPage = await service.listMaintenanceMemories('demo', undefined, 1);
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.next_after).toBe(firstPage.items[0]!.memory.id);
    const secondPage = await service.listMaintenanceMemories('demo', firstPage.next_after ?? undefined, 1);
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.next_after).toBeNull();

    const secondRecord = await metadata.getMemoryIndex('demo', second.id);
    const archived = await service.applyMutationAsync({
      operation_id: 'archive-cloud-page-memory', project_id: 'demo',
      expected_hashes: { [second.id]: secondRecord!.content_hash }, expected_settings_version: settings.version,
      action: { type: 'archive', memory_id: second.id, archive_reason: 'completed' },
      reason_code: 'completed', now: '2026-10-12T00:00:00.000Z',
    });
    expect(archived.outcome).toBe('applied');
    expect((await service.listMaintenanceMemories('demo')).items.map((item) => item.memory.id)).toEqual([first.id]);
    await expect(service.getMaintenanceMemory('demo', second.id)).resolves.toMatchObject({ memory: { status: 'archived' } });
    await expect(service.maintenanceNameExists('demo', second.name)).resolves.toBe(true);

    const observation = await metadata.observeMaintenanceLinkIfAbsent('demo', first.id, 'future-memory', '2026-09-01T00:00:00.000Z');
    await expect(metadata.observeMaintenanceLinkIfAbsent('demo', first.id, 'future-memory', '2026-10-01T00:00:00.000Z'))
      .resolves.toEqual(observation);
    await metadata.clearMaintenanceLinkObservation('demo', first.id, 'future-memory');
    await expect(metadata.getMaintenanceLinkObservation('demo', first.id, 'future-memory')).resolves.toBeNull();

    const linkOwner = await service.save('demo', {
      name: 'link-owner', description: 'link owner', type: 'project', links: ['existing-target'], body: 'Keep resolved links.',
    });
    await service.save('demo', { name: 'existing-target', description: 'target', type: 'project', body: 'Target is present.' });
    await service.maintenanceStore.observeLinkIfAbsent('demo', linkOwner.id, 'existing-target', '2026-09-01T00:00:00.000Z');
    const linkOwnerRecord = await metadata.getMemoryIndex('demo', linkOwner.id);
    const prune = await service.applyMutationAsync({
      operation_id: 'cloud-cannot-prune-existing-target', project_id: 'demo',
      expected_hashes: { [linkOwner.id]: linkOwnerRecord!.content_hash }, expected_settings_version: settings.version,
      action: { type: 'prune_links', memory_id: linkOwner.id, names: ['existing-target'] },
      reason_code: 'missing_link', now: '2026-10-12T00:00:00.000Z',
    });
    expect(prune.outcome).toBe('conflict');
    await expect(service.get('demo', linkOwner.id)).resolves.toMatchObject({ links: ['existing-target'] });
    }));

    test('shared昇格はFirestore予約IDを避けて共有projectを作成し、maintenance pageで読み戻せる', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const firestore = deps.newGateway();
    const metadata = new FirestoreMetadataStore(firestore);
    const service = new CloudMemoryService(Promise.resolve(index), new FakeMarkdownStore(), metadata, new KeyedMutex(), 'projects');
    await expect(service.listMaintenanceMemories('__shared__')).resolves.toEqual({ items: [], next_after: null });

    const created = await service.applyMutationAsync({
      operation_id: 'promote-shared-memory', project_id: '__shared__', expected_hashes: {}, max_active_memories: 10,
      action: { type: 'create', input: { name: 'shared-fact', description: 'shared', type: 'reference', body: 'Shared fact.' } },
      reason_code: 'shared_promoted', now: '2026-10-26T00:00:00.000Z',
    });

    expect(created.outcome).toBe('applied');
    expect((await service.listMaintenanceMemories('__shared__')).items.map((item) => item.memory.name)).toEqual(['shared-fact']);
    expect((await firestore.get('projects/_shared')).data()).toMatchObject({ project_id: '__shared__', revision: 1 });
    }));

    test('CloudMemoryService mutation は旧GCS本文をrevisionへ保持し、current metadataを更新する', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');
    const saved = await service.save('demo', {
      name: 'revision-note', description: 'before', type: 'reference', body: 'before body',
    });
    const originalRecord = await metadata.getMemoryIndex('demo', saved.id);
    const settings = await service.maintenanceStore.saveSettings('demo', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);

    const request = {
      operation_id: 'cloud-patch', project_id: 'demo',
      expected_hashes: { [saved.id]: originalRecord!.content_hash }, expected_settings_version: settings.version,
      action: { type: 'patch' as const, memory_id: saved.id, patch: { body: 'after body' } },
      reason_code: 'confirmed' as const, now: '2026-10-12T00:00:00.000Z',
    };
    const result = await service.applyMutationAsync(request);

    expect(result.outcome).toBe('applied');
    expect(await service.get('demo', saved.id)).toMatchObject({ body: 'after body', status: 'active' });
    expect(await metadata.getMemoryIndex('demo', saved.id)).toMatchObject({ status: 'active', content_hash: expect.not.stringMatching(originalRecord!.content_hash) });
    expect(await service.listRevisionsAsync('demo', saved.id)).toMatchObject([
      { content_hash: originalRecord!.content_hash, operation_id: 'cloud-patch' },
    ]);
    expect(markdown.objects.get(originalRecord!.content_key)?.text).toContain('before body');

    expect((await service.applyMutationAsync(request)).outcome).toBe('already_applied');
    expect((await service.applyMutationAsync({ ...request, action: { ...request.action, patch: { body: 'different payload' } } })).outcome).toBe('conflict');

    const updatedRecord = await metadata.getMemoryIndex('demo', saved.id);
    const archived = await service.applyMutationAsync({
      operation_id: 'cloud-archive', project_id: 'demo', expected_hashes: { [saved.id]: updatedRecord!.content_hash },
      expected_settings_version: settings.version,
      action: { type: 'archive', memory_id: saved.id, archive_reason: 'completed' },
      reason_code: 'completed', now: '2026-10-12T00:01:00.000Z',
    });
    expect(archived.outcome).toBe('applied');
    expect(await service.listByType('demo', 'reference')).toEqual([]);
    expect(await service.searchFulltext('demo', 'after body')).toEqual([]);
    await service.reindex('demo');
    expect(await service.get('demo', saved.id)).toMatchObject({ status: 'archived' });
    expect(await service.listByType('demo', 'reference')).toEqual([]);
    const patchRevision = (await service.listRevisionsAsync('demo', saved.id)).find((revision) => revision.operation_id === 'cloud-patch')!;
    const archivedRecord = await metadata.getMemoryIndex('demo', saved.id);
    const restored = await service.applyMutationAsync({
      operation_id: 'cloud-restore', project_id: 'demo', expected_hashes: { [saved.id]: archivedRecord!.content_hash },
      action: { type: 'restore', memory_id: saved.id, revision_id: patchRevision.id },
      reason_code: 'restored', now: '2026-10-12T00:02:00.000Z',
    });
    expect(restored.outcome).toBe('applied');
    expect(await service.get('demo', saved.id)).toMatchObject({ status: 'active', body: 'before body' });
    const revisionKeys = (await service.listRevisionsAsync('demo', saved.id)).map((revision) => revision.content_key);
    await service.forget('demo', saved.id);
    expect(await service.listRevisionsAsync('demo', saved.id)).toEqual([]);
    expect(revisionKeys.every((key) => !markdown.objects.has(key))).toBe(true);
    await expect(service.applyMutationAsync({
      operation_id: 'cloud-restore-after-forget', project_id: 'demo', expected_hashes: {},
      action: { type: 'restore', memory_id: saved.id, revision_id: patchRevision.id },
      reason_code: 'restored', now: '2026-10-12T00:03:00.000Z',
    })).rejects.toThrow(`memory not found: ${saved.id}`);
    }));

    test('Cloud mutation のGCS/Firestore失敗ではcurrent pointerを変えず未参照objectをcleanupする', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const firestore = deps.newGateway();
    const metadata = new FirestoreMetadataStore(firestore);
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');
    const saved = await service.save('demo', { name: 'failure-note', description: 'before', type: 'reference', body: 'before body' });
    const original = await metadata.getMemoryIndex('demo', saved.id);
    const settings = await service.maintenanceStore.saveSettings('demo', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);
    const request = {
      operation_id: 'failed-gcs-write', project_id: 'demo', expected_hashes: { [saved.id]: original!.content_hash },
      expected_settings_version: settings.version,
      action: { type: 'patch' as const, memory_id: saved.id, patch: { body: 'new body' } },
      reason_code: 'confirmed' as const, now: '2026-10-12T00:00:00.000Z',
    };

    markdown.failAfterWrites = 0;
    await expect(service.applyMutationAsync(request)).rejects.toThrow('write failed');
    expect((await metadata.getMemoryIndex('demo', saved.id))?.content_hash).toBe(original!.content_hash);
    expect(await service.listRevisionsAsync('demo', saved.id)).toEqual([]);

    markdown.failAfterWrites = null;
    firestore.failNextTransaction = true;
    await expect(service.applyMutationAsync({ ...request, operation_id: 'failed-firestore-commit' })).rejects.toThrow('firestore transaction failed');
    expect((await metadata.getMemoryIndex('demo', saved.id))?.content_hash).toBe(original!.content_hash);
    expect(await service.listRevisionsAsync('demo', saved.id)).toEqual([]);
    expect(markdown.objects.size).toBe(1);
    expect(await service.get('demo', saved.id)).toMatchObject({ body: 'before body' });
    }));

    test('Cloud cache transaction failure rebuilds from committed Firestore current pointers', () => env.run(async (deps) => {
    const delegate = await deps.newIndex();
    const index = new FailOnceTransactionIndex(delegate);
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');
    const saved = await service.save('demo', { name: 'cache-failure', description: 'before', type: 'reference', body: 'before body' });
    const original = await metadata.getMemoryIndex('demo', saved.id);
    const settings = await service.maintenanceStore.saveSettings('demo', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);
    index.failNextTransaction = true;
    const result = await service.applyMutationAsync({
      operation_id: 'cache-commit-rebuild', project_id: 'demo', expected_hashes: { [saved.id]: original!.content_hash },
      expected_settings_version: settings.version,
      action: { type: 'patch', memory_id: saved.id, patch: { body: 'after body' } },
      reason_code: 'confirmed', now: '2026-10-12T00:00:00.000Z',
    });
    expect(result.outcome).toBe('applied');
    expect(await service.get('demo', saved.id)).toMatchObject({ body: 'after body' });
    expect(await service.listRevisionsAsync('demo', saved.id)).toHaveLength(1);
    }));

    test('GCS本文とFirestore metadataからsave/get/reindexを行いSQLite cacheを再構築できる', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');

    const saved = await service.save('demo', {
      name: 'cloud-note',
      description: 'Cloud Run本文',
      type: 'reference',
      body: 'GCS本文',
      tags: ['cloud'],
    });
    expect(await service.get('demo', saved.id)).toMatchObject({ id: saved.id, body: 'GCS本文' });
    expect((await metadata.listMemoryIndexes('demo'))).toHaveLength(1);

    await index.exec('DELETE FROM memories');
    await index.exec('DELETE FROM tags');
    await index.exec('DELETE FROM links');
    await index.exec('DELETE FROM supersedes');
    await index.exec('DELETE FROM entities');
    await index.exec('DELETE FROM memories_fts');
    await service.reindex('demo');

    await expect(service.get('demo', 'cloud-note')).resolves.toMatchObject({ body: 'GCS本文' });
    await expect(service.searchFulltext('demo', 'Cloud')).resolves.toHaveLength(1);
    }));

    test('設定したGCS prefixを本文キーに使う', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'custom-prefix');

    await service.save('demo', {
      name: 'prefixed-note',
      description: 'prefix',
      type: 'reference',
      body: '本文',
    });

    expect([...markdown.objects.keys()]).toHaveLength(1);
    expect([...markdown.objects.keys()][0]).toMatch(/^custom-prefix\/demo\/memories\/prefixed-note\/[a-f0-9]{64}\.md$/);
    }));

    test.each([
      ['projects', 'projects/demo/'],
      // R2(ProjectStore DO)はprefixなしで、keyを`<project>/`から始める。先頭に`/`を付けない。
      ['', 'demo/'],
    ])('棚卸しのrevision本文keyもprefix(%j)とprojectの配下に置く', (prefix, base) => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), prefix);
    const saved = await service.save('demo', { name: 'revised-note', description: 'before', type: 'project', body: 'before body' });
    const settings = await service.maintenanceStore.saveSettings('demo', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);
    const current = (await service.getMaintenanceMemory('demo', saved.id))!;

    const result = await service.applyMutationAsync({
      operation_id: 'revision-key', project_id: 'demo', expected_hashes: { [saved.id]: current.content_hash },
      expected_settings_version: settings.version,
      action: { type: 'patch', memory_id: saved.id, patch: { body: 'after body' } },
      reason_code: 'confirmed', now: '2026-10-12T00:00:00.000Z',
    });

    expect(result.outcome).toBe('applied');
    const [revision] = await service.listRevisionsAsync('demo', saved.id);
    expect(revision!.content_key.startsWith(`${base}maintenance/revisions/`)).toBe(true);
    expect(revision!.content_key).toMatch(/\/[a-f0-9]{64}\/[^/]+-[a-f0-9]{64}\.md$/);
    for (const key of markdown.objects.keys()) expect(key.startsWith(base), key).toBe(true);
    }));

    test('SQLite cache更新に失敗したsaveはFirestore metadataを残さない', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(new FailingTransactionIndex(index)), markdown, metadata, new KeyedMutex(), 'projects');

    await expect(service.save('demo', {
      name: 'cache-failure',
      description: 'rollback',
      type: 'reference',
      body: '保存失敗',
    })).rejects.toThrow('cache transaction failed');

    await expect(metadata.listMemoryIndexes('demo')).resolves.toHaveLength(0);
    expect(markdown.objects.size).toBe(0);
    }));

    test('entitiesにない主語・目的語のtripleを持つsaveは拒否し、本文・metadata・cacheを残さない', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');

    for (const triple of [['Declared', 'relates', 'Missing'], ['Missing', 'relates', 'Declared']] as [string, string, string][]) {
      await expect(service.save('demo', {
        name: 'invalid-kg', description: 'description', type: 'project', body: 'body',
        entities: [{ name: 'Declared', aliases: [] }], triples: [triple],
      })).rejects.toThrow('triple references unknown entity');
    }

    expect(markdown.objects.size).toBe(0);
    await expect(metadata.listMemoryIndexes('demo')).resolves.toHaveLength(0);
    await expect(service.listSummaries('demo')).resolves.toEqual([]);
    }));

    test('reindexはSQLite登録に失敗したmemoryのFirestore metadataを作成しない', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const invalidMemory: Memory = {
      id: '01J00000000000000000000001',
      name: 'invalid-reindex',
      description: '不正なKGを含むmemory',
      type: 'reference',
      tags: [],
      links: [],
      entities: [],
      triples: [['missing-subject', 'relates-to', 'missing-object']],
      supersedes: [],
      body: '本文',
      created_at: '2026-09-19T00:00:00.000Z',
      updated_at: '2026-09-19T00:00:00.000Z',
    };
    const raw = serializeMemory(invalidMemory);
    const key = `projects/demo/memories/${invalidMemory.name}/${computeHash(raw)}.md`;
    markdown.objects.set(key, { text: raw, updatedAt: new Date() });
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');

    await service.reindex('demo');

    await expect(metadata.listMemoryIndexes('demo')).resolves.toHaveLength(0);
    await expect(index.query('SELECT id FROM memories WHERE project_id = ?', ['demo'])).resolves.toHaveLength(0);
    }));

    test('SQLite cache更新に失敗したupdateはFirestore metadataを旧本文へ戻す', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const firstService = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');
    const saved = await firstService.save('demo', {
      name: 'update-rollback',
      description: 'before',
      type: 'reference',
      body: '旧本文',
    });
    const oldKey = [...markdown.objects.keys()][0];

    const failingService = new CloudMemoryService(Promise.resolve(new FailingTransactionIndex(index)), markdown, metadata, new KeyedMutex(), 'projects');
    await expect(failingService.update('demo', saved.id, { body: '新本文' })).rejects.toThrow('cache transaction failed');

    await expect(metadata.getMemoryIndex('demo', saved.id)).resolves.toMatchObject({ content_key: oldKey, content_hash: expect.any(String) });
    expect([...markdown.objects.keys()]).toEqual([oldKey]);
    }));

    test('SQLite cache削除に失敗したforgetはFirestore metadataを復元する', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const firstService = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');
    const saved = await firstService.save('demo', {
      name: 'forget-rollback',
      description: 'before',
      type: 'reference',
      body: '削除前',
    });
    const oldKey = [...markdown.objects.keys()][0];

    const failingService = new CloudMemoryService(Promise.resolve(new FailingTransactionIndex(index)), markdown, metadata, new KeyedMutex(), 'projects');
    await expect(failingService.forget('demo', saved.id)).rejects.toThrow('cache transaction failed');

    await expect(metadata.getMemoryIndex('demo', saved.id)).resolves.toMatchObject({ content_key: oldKey });
    await expect(metadata.isTombstoned('demo', oldKey)).resolves.toBe(false);
    await expect(failingService.get('demo', saved.id)).resolves.toMatchObject({ body: '削除前' });
    expect(markdown.objects.has(oldKey)).toBe(true);
    }));

    test('SQLite cache更新に失敗したrenameはFirestore metadataを旧nameへ戻す', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const firstService = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');
    const saved = await firstService.save('demo', {
      name: 'rename-rollback',
      description: 'before',
      type: 'reference',
      body: 'rename前',
    });
    const reference = await firstService.save('demo', {
      name: 'rename-reference',
      description: 'reference',
      type: 'reference',
      links: ['rename-rollback'],
      body: '参照元',
    });
    const oldKeys = [...markdown.objects.keys()];

    const failingService = new CloudMemoryService(Promise.resolve(new FailingTransactionIndex(index)), markdown, metadata, new KeyedMutex(), 'projects');
    await expect(failingService.rename('demo', 'rename-rollback', 'renamed')).rejects.toThrow('cache transaction failed');

    await expect(metadata.getNameIndex('demo', 'rename-rollback')).resolves.toMatchObject({ memory_id: saved.id });
    await expect(metadata.getNameIndex('demo', 'renamed')).resolves.toBeNull();
    await expect(metadata.isTombstoned('demo', oldKeys[0])).resolves.toBe(false);
    await expect(metadata.getMemoryIndex('demo', reference.id)).resolves.toMatchObject({ name: 'rename-reference', content_key: oldKeys[1] });
    await expect(failingService.get('demo', saved.id)).resolves.toMatchObject({ name: 'rename-rollback', body: 'rename前' });
    await expect(failingService.get('demo', reference.id)).resolves.toMatchObject({ links: ['rename-rollback'] });
    expect([...markdown.objects.keys()]).toEqual(oldKeys);
    }));

    test('renameの部分書き込みとcleanup失敗は新objectへtombstoneを残す', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');
    await service.save('demo', { name: 'partial-rename', description: 'target', type: 'reference', body: '対象' });
    await service.save('demo', { name: 'partial-reference', description: 'ref', type: 'reference', links: ['partial-rename'], body: '参照' });
    const oldKeys = [...markdown.objects.keys()];
    markdown.failAfterWrites = 1;
    markdown.removeAllFailures = true;

    await expect(service.rename('demo', 'partial-rename', 'partial-renamed')).rejects.toThrow('write failed');

    const newKey = [...markdown.objects.keys()].find((key) => !oldKeys.includes(key));
    expect(newKey).toBeDefined();
    await expect(metadata.isTombstoned('demo', newKey!)).resolves.toBe(true);
    }));

    test.skipIf(!env.ephemeralIndex)('新しいCloud Run instanceは最初のread前にGCSからSQLite cacheを再構築する', () => env.run(async (deps) => {
    const firstIndex = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const firstService = new CloudMemoryService(Promise.resolve(firstIndex), markdown, metadata, new KeyedMutex(), 'projects');
    const saved = await firstService.save('demo', {
      name: 'restart-note',
      description: 'restart',
      type: 'reference',
      body: '再起動後も取得',
    });

    const secondIndex = await deps.newIndex();
    let resolveIndex!: (store: IndexStore) => void;
    const indexPromise = new Promise<IndexStore>((resolve) => { resolveIndex = resolve; });
    const secondService = new CloudMemoryService(indexPromise, markdown, metadata, new KeyedMutex(), 'projects', true);
    const reindex = secondService.reindex('demo').then(() => true);
    resolveIndex(secondIndex);
    await expect(Promise.race([
      reindex,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('startup reindex deadlocked')), 100)),
    ])).resolves.toBe(true);
    await expect(secondService.get('demo', saved.id)).resolves.toMatchObject({ name: 'restart-note', body: '再起動後も取得' });
    await expect(secondService.searchFulltext('demo', '再起動後')).resolves.toHaveLength(1);
    }));

    test('renameはFirestore name indexと参照先を更新する', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');

    await service.save('demo', {
      name: 'old-name',
      description: 'old',
      type: 'reference',
      body: '対象',
    });
    const reference = await service.save('demo', {
      name: 'reference',
      description: 'ref',
      type: 'reference',
      links: ['old-name'],
      body: '参照',
    });

    await service.rename('demo', 'old-name', 'new-name');

    await expect(metadata.getNameIndex('demo', 'old-name')).resolves.toBeNull();
    await expect(metadata.getNameIndex('demo', 'new-name')).resolves.toMatchObject({ name: 'new-name' });
    await expect(service.get('demo', reference.id)).resolves.toMatchObject({ links: ['new-name'] });
    }));

    test('renameで旧GCS objectの削除に失敗した場合もFirestore tombstoneを残す', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');

    await service.save('demo', { name: 'old-name', description: 'old', type: 'reference', body: '対象' });
    const oldKey = [...markdown.objects.keys()][0];
    markdown.removeFailures.add(oldKey);

    await service.rename('demo', 'old-name', 'new-name');

    await expect(metadata.isTombstoned('demo', oldKey)).resolves.toBe(true);
    }));

    test('renameで旧GCS objectの削除に成功した場合はFirestore tombstoneを消す', () => env.run(async (deps) => {
    const index = await deps.newIndex();
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), markdown, metadata, new KeyedMutex(), 'projects');

    await service.save('demo', { name: 'old-name', description: 'old', type: 'reference', body: '対象' });
    const oldKey = [...markdown.objects.keys()][0];
    await service.rename('demo', 'old-name', 'new-name');

    await expect(metadata.isTombstoned('demo', oldKey)).resolves.toBe(false);
    }));

    test('searchSummaries は searchFulltext と同じ順で、本文を含めずに返す', () => env.run(async (deps) => {
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    const service = new CloudMemoryService(Promise.resolve(await deps.newIndex()), markdown, metadata, new KeyedMutex(), 'projects');
    // old-designはSQLの関連度では先頭になるが、置き換え済みなのでrerankで後ろへ下がる。
    await service.save('demo', { name: 'old-design', description: 'architecture architecture', type: 'reference', body: 'architecture' });
    await service.save('demo', {
      name: 'current-design', description: 'architecture decisions of the current service', type: 'reference',
      body: 'Current decisions.', supersedes: ['old-design'],
    });
    await service.save('demo', { name: 'body-only', description: 'unrelated', type: 'reference', body: 'Notes about the architecture.' });

    const full = await service.searchFulltext('demo', 'architecture', { limit: 50 });
    const limited = await service.searchFulltext('demo', 'architecture', { limit: 2 });
    const unranked = await service.searchFulltextIds('demo', 'architecture', { limit: 50 });
    // 本文のobjectを消しても返せる(本文を読まない)。
    markdown.objects.clear();
    const summaries = await service.searchSummaries('demo', 'architecture', { limit: 50 });

    expect(full).toHaveLength(3);
    expect(summaries.map((item) => item.name)).toEqual(full.map((item) => item.name));
    expect(summaries.map((item) => item.id)).not.toEqual(unranked.map((item) => item.id));
    for (const item of summaries) expect(item).not.toHaveProperty('body');
    expect((await service.searchSummaries('demo', 'architecture', { limit: 2 })).map((item) => item.name))
      .toEqual(limited.map((item) => item.name));
    }));

    test('一覧はtags・linksを記憶ごとに問い合わせず、並び順と空配列を保つ', () => env.run(async (deps) => {
    vi.useFakeTimers();
    const index = await deps.newIndex();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    await metadata.createProject('empty-project', 'owner');
    const service = new CloudMemoryService(Promise.resolve(index), new FakeMarkdownStore(), metadata, new KeyedMutex(), 'projects');
    // iを3で割った余りごとに、タグ・リンクを0件・1件・2件にする。
    const names = Array.from({ length: 30 }, (_, i) => `note-${String(i).padStart(2, '0')}`);
    for (const [i, name] of names.entries()) {
      vi.setSystemTime(new Date(Date.UTC(2026, 9, 1, 0, i)));
      await service.save('demo', {
        name, description: 'architecture', type: 'reference', body: 'Note.',
        tags: ['zeta', 'alpha'].slice(0, i % 3), links: ['target-b', 'target-a'].slice(0, i % 3),
      });
    }
    const newestFirst = [...names].reverse();
    const query = vi.spyOn(index, 'query');
    const counted = async <T>(read: () => Promise<T>): Promise<{ result: T; queries: number }> => {
      query.mockClear();
      const result = await read();
      return { result, queries: query.mock.calls.length };
    };

    const listed = await counted(() => service.listSummaries('demo'));
    expect(listed.result.map((item) => item.name)).toEqual(newestFirst);
    const byName = new Map(listed.result.map((item) => [item.name, item]));
    expect(byName.get('note-00')).toMatchObject({ tags: [], links: [] });
    expect(byName.get('note-01')).toMatchObject({ tags: ['zeta'], links: ['target-b'] });
    expect(byName.get('note-02')).toMatchObject({ tags: ['zeta', 'alpha'], links: ['target-b', 'target-a'] });
    expect(listed.queries).toBeLessThanOrEqual(3);

    const tagged = await counted(() => service.searchByTagSummaries('demo', ['alpha']));
    expect(tagged.result.map((item) => item.name)).toEqual(newestFirst.filter((_, i) => (29 - i) % 3 === 2));
    for (const item of tagged.result) expect(item.tags).toEqual(['zeta', 'alpha']);
    expect(tagged.queries).toBeLessThanOrEqual(3);

    const graph = await counted(() => service.readKgGraph('demo'));
    expect(graph.result.memories.map((item) => item.name)).toEqual(names);
    expect(graph.queries).toBeLessThanOrEqual(7);

    expect(await service.listSummaries('empty-project')).toEqual([]);
    }));

    test('置き換え済みの対応表は、記憶同士の総当たりをせずに読む', () => env.run(async (deps) => {
      const index = await deps.newIndex();
      const metadata = new FirestoreMetadataStore(deps.newGateway());
      await metadata.createProject('demo', 'owner');
      const service = new CloudMemoryService(Promise.resolve(index), new FakeMarkdownStore(), metadata, new KeyedMutex(), 'projects');
      await service.save('demo', { name: 'old-note', description: 'old', type: 'reference', body: 'Old.' });
      await service.save('demo', { name: 'new-note', description: 'new', type: 'reference', body: 'New.', supersedes: ['old-note'] });
      const query = vi.spyOn(index, 'query');
      expect(await service.supersededByMap('demo')).toEqual(new Map([['old-note', 'new-note']]));
      expect(query).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[0];
      const plan = (await index.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params)).map((step) => step.detail);
      // project_id・statusだけの索引で引くと、projectの全記憶を2重に回す(記憶2,500件で約625万組)。
      expect(plan.filter((detail) => detail.includes('project_id=? AND status=?'))).toEqual([]);
    }));

    test('countByType は active の記憶だけを数え、0件の種別も返す', () => env.run(async (deps) => {
    const markdown = new FakeMarkdownStore();
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    await metadata.createProject('other', 'owner');
    const service = new CloudMemoryService(Promise.resolve(await deps.newIndex()), markdown, metadata, new KeyedMutex(), 'projects');
    await service.save('demo', { name: 'active-fact', description: 'active', type: 'project', body: 'Active fact.' });
    const archived = await service.save('demo', { name: 'finished-fact', description: 'finished', type: 'project', body: 'Finished fact.' });
    await service.save('demo', { name: 'working-rule', description: 'rule', type: 'feedback', body: 'Working rule.' });
    await service.save('other', { name: 'other-fact', description: 'other', type: 'user', body: 'Other fact.' });
    const settings = await service.maintenanceStore.saveSettings('demo', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);
    const current = (await service.getMaintenanceMemory('demo', archived.id))!;
    const result = await service.applyMutationAsync({
      operation_id: 'count-archive', project_id: 'demo', expected_hashes: { [archived.id]: current.content_hash },
      expected_settings_version: settings.version,
      action: { type: 'archive', memory_id: archived.id, archive_reason: 'completed' },
      reason_code: 'completed', now: '2026-10-12T00:00:00.000Z',
    });
    expect(result.outcome).toBe('applied');
    markdown.objects.clear();

    expect(await service.countByType('demo')).toEqual({ user: 0, feedback: 1, project: 1, reference: 0, session: 0 });
    }));

    test('listProjects は only があればそのIDだけを返し、省略時は全projectを返す', () => env.run(async (deps) => {
    const metadata = new FirestoreMetadataStore(deps.newGateway());
    await metadata.createProject('demo', 'owner');
    await metadata.createProject('other', 'owner');
    const service = new CloudMemoryService(Promise.resolve(await deps.newIndex()), new FakeMarkdownStore(), metadata, new KeyedMutex(), 'projects');
    await service.save('demo', { name: 'demo-fact', description: 'demo', type: 'project', body: 'Demo fact.' });
    await service.save('other', { name: 'other-fact', description: 'other', type: 'project', body: 'Other fact.' });

    expect((await service.listProjects()).map((item) => item.id).sort()).toEqual(['demo', 'other']);
    expect(await service.listProjects({ only: ['demo', 'missing'] }))
      .toEqual([{ id: 'demo', count: 1, updated_at: expect.any(String), shared: false }]);
    expect(await service.listProjects({ only: [] })).toEqual([]);
    }));
  });
}
