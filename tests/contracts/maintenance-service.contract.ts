import { createHash } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { encodeMaintenanceEventCursor } from '@/lib/maintenance/cursor';
import { DEFAULT_MAINTENANCE_SETTINGS } from '@/lib/maintenance/policy';
import { MaintenanceServiceCore, type MaintenanceServiceOptions } from '@/lib/maintenance/service-core';
import type { CloudMemoryService } from '@/lib/memory/cloud-service';
import type { Memory } from '@/lib/memory/types';

import type { CloudMemoryServiceContractEnv, CloudMemoryServiceDeps } from './cloud-memory-service.contract';
import { hashOf, openMemoryService } from './memory-fixture';

const NOW = '2026-10-12T00:00:00.000Z';
const refuseFetch = async (): Promise<never> => { throw new Error('fetchSource must not be called'); };

async function setup(deps: CloudMemoryServiceDeps, fetchSource: MaintenanceServiceOptions['fetchSource'] = refuseFetch) {
  const { service: memories } = await openMemoryService(deps);
  return { memories, maintenance: new MaintenanceServiceCore(memories, { now: () => NOW, fetchSource }) };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** 自動棚卸しを有効にする。`days`は、projectの見直し日数とsessionの保管日数。 */
async function enable(memories: CloudMemoryService, days = 30) {
  return memories.maintenanceStore.saveSettings('project', {
    ...DEFAULT_MAINTENANCE_SETTINGS,
    enabled: true,
    review_days: { ...DEFAULT_MAINTENANCE_SETTINGS.review_days, project: days },
    session_archive_days: days,
  }, 0);
}

function saveNote(context: Setup, name: string, body: string, options: { supersedes?: string[]; type?: 'project' | 'session' | 'feedback' } = {}): Promise<Memory> {
  return context.memories.save('project', {
    name, description: name, type: options.type ?? 'project', body, supersedes: options.supersedes,
  });
}

/** 記憶の全文を引用する根拠。 */
async function cite(context: Setup, memory: Memory) {
  return { memory_id: memory.id, content_hash: await hashOf(context.memories, memory), start: 0, end: memory.body.length };
}

async function applyArchive(
  context: Setup,
  target: Memory,
  reason: 'superseded' | 'session_aged' | 'completed' | 'expired',
  cited: Memory[],
  overrides: Record<string, unknown> = {},
) {
  const settings = await context.memories.maintenanceStore.getSettings('project');
  return context.maintenance.apply('project', {
    operation_id: `archive-${target.name}`, settings_version: settings.version,
    expected_hashes: { [target.id]: await hashOf(context.memories, target) },
    action: { type: 'archive', memory_id: target.id, archive_reason: reason },
    reason_code: reason, confidence: 0.95,
    evidence: await Promise.all(cited.map((memory) => cite(context, memory))),
    ...overrides,
  });
}

/** 通常棚卸しの反映条件と記憶の変更。ルート(SQLite + FakeFirestore)とworkerd(DO SQLite)で実行する。 */
export function defineMaintenanceServiceContract(name: string, env: CloudMemoryServiceContractEnv): void {
  describe(`通常棚卸しの契約: ${name}`, () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    test('archives_sessions_after_configured_age', () => env.run(async (deps) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-09-12T00:00:00.000Z'));
      const { memories, maintenance } = await setup(deps);
      const saved = await memories.save('project', { name: 'old-session', description: 'handoff', type: 'session', body: 'Temporary handoff details.' });
      const settings = await enable(memories);
      const hash = await hashOf(memories, saved);
      const before30 = await maintenance.snapshot('project', '2026-10-11T00:00:00.000Z');
      expect(before30.memories.find((item) => item.memory.id === saved.id)?.due).toBe(false);

      const at30 = await maintenance.snapshot('project', '2026-10-12T00:00:00.000Z');
      expect(at30.memories.find((item) => item.memory.id === saved.id)?.due).toBe(true);
      const result = await maintenance.apply('project', {
        operation_id: 'archive-aged-session', settings_version: settings.version,
        expected_hashes: { [saved.id]: hash },
        action: { type: 'archive', memory_id: saved.id, archive_reason: 'session_aged' },
        reason_code: 'session_aged',
        evidence: [{ memory_id: saved.id, content_hash: hash, start: 0, end: saved.body.length }],
      });
      expect(result.outcome).toBe('applied');
      expect((await memories.get('project', saved.id)).status).toBe('archived');
    }));

    test('removes_links_after_30_days_missing', () => env.run(async (deps) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-09-12T00:00:00.000Z'));
      const { memories, maintenance } = await setup(deps);
      const saved = await memories.save('project', {
        name: 'link-owner', description: 'future reference', type: 'project', body: 'A future link should remain.',
        links: ['future-memory', 'archived-memory'],
      });
      const settings = await enable(memories);
      await maintenance.snapshot('project', '2026-09-12T00:00:00.000Z');
      const archivedTarget = await memories.save('project', {
        name: 'archived-memory', description: 'retained target', type: 'project', body: 'Archived memories still resolve links.',
      });
      const targetHash = await hashOf(memories, archivedTarget);
      await memories.applyMutationAsync({
        operation_id: 'archive-link-target', project_id: 'project', expected_hashes: { [archivedTarget.id]: targetHash },
        expected_settings_version: settings.version,
        action: { type: 'archive', memory_id: archivedTarget.id, archive_reason: 'completed' },
        reason_code: 'completed', now: '2026-09-12T00:01:00.000Z',
      });
      await memories.reindex('project');
      const before30 = await maintenance.snapshot('project', '2026-10-11T00:00:00.000Z');
      expect(before30.memories.find((item) => item.memory.id === saved.id)?.missing_links).toEqual([]);
      expect((await memories.get('project', saved.id)).links).toEqual(['future-memory', 'archived-memory']);

      const after30 = await maintenance.snapshot('project', '2026-10-12T00:00:00.000Z');
      expect(after30.memories.find((item) => item.memory.id === saved.id)?.missing_links).toContain('future-memory');
      expect(after30.memories.find((item) => item.memory.id === saved.id)?.missing_links).not.toContain('archived-memory');
      const hash = await hashOf(memories, saved);
      const result = await maintenance.apply('project', {
        operation_id: 'remove-old-missing-link', settings_version: settings.version,
        expected_hashes: { [saved.id]: hash },
        action: { type: 'prune_links', memory_id: saved.id, names: ['future-memory'] },
        reason_code: 'missing_link',
        evidence: [{ memory_id: saved.id, content_hash: hash, start: 0, end: saved.body.length }],
      });
      expect(result.outcome).toBe('applied');
      expect((await memories.get('project', saved.id)).links).not.toContain('future-memory');
    }));

    test('有効な記憶が置き換え先に指定していて、それを引用した提案だけをアーカイブする', () => env.run(async (deps) => {
      const context = await setup(deps);
      const old = await saveNote(context, 'stage-code', '段階1のコードを実装した。', { type: 'session' });
      const replacement = await saveNote(context, 'stage-released', '段階1をリリースした。', { type: 'session', supersedes: ['stage-code'] });
      await enable(context.memories);

      expect((await applyArchive(context, old, 'superseded', [old], { operation_id: 'without-replacement' })).outcome).toBe('conflict');
      expect((await applyArchive(context, old, 'superseded', [replacement], { operation_id: 'without-target' })).outcome).toBe('conflict');
      expect((await context.memories.get('project', old.id)).status).toBe('active');

      expect((await applyArchive(context, old, 'superseded', [old, replacement])).outcome).toBe('applied');
      expect(await context.memories.get('project', old.id)).toMatchObject({ status: 'archived', archive_reason: 'superseded' });
      expect((await context.memories.get('project', replacement.id)).status).toBe('active');
    }));

    test('置き換え先の指定がなければ、引用文に置き換えの語があってもアーカイブしない', () => env.run(async (deps) => {
      const context = await setup(deps);
      const old = await saveNote(context, 'current-rule', '旧方式はこの方式に置き換え済み。superseded by this rule.');
      const unrelated = await saveNote(context, 'other-rule', 'current-ruleは後継に置き換えた。');
      await enable(context.memories);
      expect((await applyArchive(context, old, 'superseded', [old], { operation_id: 'words-only' })).outcome).toBe('conflict');
      expect((await applyArchive(context, old, 'superseded', [old, unrelated])).outcome).toBe('conflict');
      expect((await context.memories.get('project', old.id)).status).toBe('active');
    }));

    test('置き換え先が古いhash・アーカイブ済み・互いに置き換え指定のときはアーカイブしない', () => env.run(async (deps) => {
      const context = await setup(deps);
      const a = await saveNote(context, 'note-a', 'Aの内容。', { supersedes: ['note-b'] });
      const b = await saveNote(context, 'note-b', 'Bの内容。', { supersedes: ['note-a'] });
      const old = await saveNote(context, 'note-old', '古い内容。');
      const middle = await saveNote(context, 'note-middle', '途中の内容。', { supersedes: ['note-old'] });
      const settings = await enable(context.memories);

      expect((await applyArchive(context, a, 'superseded', [a, b])).outcome).toBe('conflict');
      expect((await applyArchive(context, old, 'superseded', [old, middle], {
        operation_id: 'stale-replacement',
        evidence: [
          { memory_id: old.id, content_hash: await hashOf(context.memories, old), start: 0, end: old.body.length },
          { memory_id: middle.id, content_hash: 'f'.repeat(64), start: 0, end: middle.body.length },
        ],
      })).outcome).toBe('conflict');
      await context.memories.applyMutationAsync({
        operation_id: 'archive-middle', project_id: 'project', expected_hashes: { [middle.id]: await hashOf(context.memories, middle) },
        expected_settings_version: settings.version,
        action: { type: 'archive', memory_id: middle.id, archive_reason: 'superseded' },
        reason_code: 'superseded', now: '2026-10-12T00:00:00.000Z',
      });
      expect((await applyArchive(context, old, 'superseded', [old, middle])).outcome).toBe('conflict');
      expect((await context.memories.get('project', old.id)).status).toBe('active');
    }));

    test('置き換え以外の理由では、変更対象でない記憶の引用を認めない', () => env.run(async (deps) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-01T00:00:00.000Z'));
      const context = await setup(deps);
      const aged = await saveNote(context, 'aged-session', '古い記録。', { type: 'session' });
      const other = await saveNote(context, 'other-note', '別の記録。', { type: 'session' });
      await enable(context.memories);
      expect((await applyArchive(context, aged, 'session_aged', [aged, other], { operation_id: 'with-other' })).outcome).toBe('conflict');
      expect((await applyArchive(context, aged, 'session_aged', [aged])).outcome).toBe('applied');
    }));

    test('本文の修正・統合・完了・期限切れは、根拠があっても自動では反映しない', () => env.run(async (deps) => {
      const context = await setup(deps);
      const done = await saveNote(context, 'done', '移行作業は2026-10-01に完了した。');
      const expired = await saveNote(context, 'expired', 'この手順の期限は2026-09-30。');
      const first = await saveNote(context, 'copy-a', '同じ内容。\n2行目。');
      const second = await saveNote(context, 'copy-b', '同じ内容。\n2行目。');
      const settings = await enable(context.memories);
      expect((await applyArchive(context, done, 'completed', [done])).outcome).toBe('conflict');
      expect((await applyArchive(context, expired, 'expired', [expired])).outcome).toBe('conflict');
      expect((await context.maintenance.apply('project', {
        operation_id: 'patch', settings_version: settings.version, expected_hashes: { [first.id]: await hashOf(context.memories, first) },
        action: { type: 'patch', memory_id: first.id, patch: { body: '同じ内容。' } },
        reason_code: 'confirmed', confidence: 0.99, evidence: [await cite(context, first)],
      })).outcome).toBe('conflict');
      expect((await context.maintenance.apply('project', {
        operation_id: 'merge', settings_version: settings.version,
        expected_hashes: { [first.id]: await hashOf(context.memories, first), [second.id]: await hashOf(context.memories, second) },
        action: { type: 'merge', target_id: first.id, source_id: second.id, patch: { body: first.body } },
        reason_code: 'exact_duplicate', confidence: 0.99, evidence: [await cite(context, first), await cite(context, second)],
      })).outcome).toBe('conflict');
      for (const memory of [done, expired, first, second]) {
        expect(await context.memories.get('project', memory.id)).toMatchObject({ status: 'active', body: memory.body });
      }
    }));

    test('sessionの記録を、session以外の記憶の置き換え先にしない', () => env.run(async (deps) => {
      const context = await setup(deps);
      const rule = await saveNote(context, 'rule', 'callbackはhostとpathを一致させる。', { type: 'feedback' });
      const session = await saveNote(context, 'release', 'リリースした。', { type: 'session', supersedes: ['rule'] });
      const newRule = await saveNote(context, 'new-rule', 'callbackはhostとpathを一致させ、port差を許す。', { supersedes: ['rule'] });
      await enable(context.memories);
      expect((await applyArchive(context, rule, 'superseded', [rule, session], { operation_id: 'by-session' })).outcome).toBe('conflict');
      expect((await applyArchive(context, rule, 'superseded', [rule, newRule])).outcome).toBe('applied');
    }));

    test('置き換えは、confidenceが0.9以上で、対象が置き換え先より後に更新されていないときだけ認める', () => env.run(async (deps) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
      const context = await setup(deps);
      const old = await saveNote(context, 'steps', '手順v1。');
      vi.setSystemTime(new Date('2026-10-02T00:00:00.000Z'));
      const replacement = await saveNote(context, 'steps-v2', '手順v2。', { supersedes: ['steps'] });
      await enable(context.memories);
      expect((await applyArchive(context, old, 'superseded', [old, replacement], { operation_id: 'unsure', confidence: 0.89 })).outcome).toBe('conflict');
      expect((await applyArchive(context, old, 'superseded', [old, replacement], { operation_id: 'no-confidence', confidence: undefined })).outcome).toBe('conflict');
      vi.setSystemTime(new Date('2026-10-03T00:00:00.000Z'));
      const rewritten = await context.memories.update('project', old.id, { body: 'v2は撤回した。現在の手順。' });
      expect((await applyArchive(context, rewritten, 'superseded', [rewritten, replacement], { operation_id: 'rewritten' })).outcome).toBe('conflict');
      vi.setSystemTime(new Date('2026-10-04T00:00:00.000Z'));
      const confirmed = await context.memories.update('project', replacement.id, { body: '手順v3。' });
      expect((await applyArchive(context, rewritten, 'superseded', [rewritten, confirmed])).outcome).toBe('applied');
    }));

    test('置き換えの連鎖は、まだ有効な古い記憶が残る間は途中の記憶をアーカイブしない', () => env.run(async (deps) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-01T00:00:00.000Z'));
      const context = await setup(deps);
      const old = await saveNote(context, 'chain-old', '1段目。', { type: 'session' });
      const middle = await saveNote(context, 'chain-middle', '2段目。', { type: 'session', supersedes: ['chain-old'] });
      const latest = await saveNote(context, 'chain-latest', '3段目。', { type: 'session', supersedes: ['chain-middle'] });
      await enable(context.memories);
      expect((await applyArchive(context, middle, 'superseded', [middle, latest], { operation_id: 'middle-first' })).outcome).toBe('conflict');
      expect((await applyArchive(context, middle, 'session_aged', [middle], { operation_id: 'middle-aged' })).outcome).toBe('conflict');
      expect((await applyArchive(context, old, 'superseded', [old, middle])).outcome).toBe('applied');
      expect((await applyArchive(context, middle, 'superseded', [middle, latest])).outcome).toBe('applied');
    }));

    test('ownerが復元した記憶は、同じ条件でも再びアーカイブしない', () => env.run(async (deps) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-01T00:00:00.000Z'));
      const context = await setup(deps);
      const old = await saveNote(context, 'kept', '残したい記録。', { type: 'session' });
      const replacement = await saveNote(context, 'newer', '新しい記録。', { type: 'session', supersedes: ['kept'] });
      await enable(context.memories);
      expect((await applyArchive(context, old, 'session_aged', [old])).outcome).toBe('applied');
      const [revision] = await context.memories.listRevisionsAsync('project', old.id);
      expect((await context.memories.applyMutationAsync({
        operation_id: 'owner-restore', project_id: 'project', expected_hashes: { [old.id]: await hashOf(context.memories, old) },
        action: { type: 'restore', memory_id: old.id, revision_id: revision!.id },
        reason_code: 'restored', now: '2026-10-12T01:00:00.000Z',
      })).outcome).toBe('applied');
      expect((await applyArchive(context, old, 'session_aged', [old], { operation_id: 'aged-again' })).outcome).toBe('conflict');
      vi.setSystemTime(new Date('2026-10-13T00:00:00.000Z'));
      const touched = await context.memories.update('project', replacement.id, { body: '新しい記録。追記。' });
      expect((await applyArchive(context, old, 'superseded', [old, touched], { operation_id: 'superseded-again' })).outcome).toBe('conflict');
      expect((await context.memories.get('project', old.id)).status).toBe('active');
    }));

    test('出典ページに置き換えの語があっても、置き換え先の記憶がなければアーカイブしない', () => env.run(async (deps) => {
      const text = 'This API is obsolete.';
      const context = await setup(deps, async () => ({ status: 'ok', text, content_hash: 'c'.repeat(64), checked_at: NOW }));
      const old = await context.memories.save('project', {
        name: 'old-api', description: 'old api', type: 'project', body: '旧APIを使う。\nURL: https://docs.example.com/api',
      });
      await enable(context.memories);
      const result = await applyArchive(context, old, 'superseded', [old], {
        evidence: [{ memory_id: old.id, content_hash: await hashOf(context.memories, old), start: 0, end: text.length, source_index: 0, source_content_hash: 'c'.repeat(64) }],
      });
      expect(result.outcome).toBe('conflict');
      expect((await context.memories.get('project', old.id)).status).toBe('active');
    }));

    test('preserves_revision_and_rejects_stale_hash', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      const saved = await service.save('project', { name: 'mutable-memory', description: 'before', type: 'project', body: 'before body' });
      const settings = await enable(service);
      const originalHash = await hashOf(service, saved);
      const applied = await service.applyMutationAsync({
        operation_id: 'patch-before-manual-edit', project_id: 'project',
        expected_hashes: { [saved.id]: originalHash }, expected_settings_version: settings.version,
        action: { type: 'patch', memory_id: saved.id, patch: { body: 'automated body' } },
        reason_code: 'confirmed', now: '2026-10-12T00:00:00.000Z',
      });
      expect(applied.outcome).toBe('applied');
      expect((await service.get('project', saved.id)).body).toBe('automated body');
      expect(await service.listRevisionsAsync('project', saved.id)).toMatchObject([
        { content_hash: originalHash, operation_id: 'patch-before-manual-edit', reason_code: 'confirmed' },
      ]);

      const automatedHash = await hashOf(service, saved);
      await service.update('project', saved.id, { body: 'manual edit' });
      const stale = await service.applyMutationAsync({
        operation_id: 'stale-automated-patch', project_id: 'project',
        expected_hashes: { [saved.id]: automatedHash }, expected_settings_version: settings.version,
        action: { type: 'patch', memory_id: saved.id, patch: { body: 'must not overwrite manual edit' } },
        reason_code: 'confirmed', now: '2026-10-12T00:01:00.000Z',
      });
      expect(stale.outcome).toBe('conflict');
      expect((await service.get('project', saved.id)).body).toBe('manual edit');
      expect(await service.listRevisionsAsync('project', saved.id)).toHaveLength(1);
    }));

    test('retry_does_not_duplicate_revision', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      const saved = await service.save('project', { name: 'idempotent-memory', description: 'before', type: 'project', body: 'before body' });
      const settings = await enable(service);
      const hash = await hashOf(service, saved);
      const request = {
        operation_id: 'same-operation', project_id: 'project', expected_hashes: { [saved.id]: hash },
        expected_settings_version: settings.version,
        action: { type: 'patch' as const, memory_id: saved.id, patch: { body: 'after body' } },
        reason_code: 'confirmed' as const, now: '2026-10-12T00:00:00.000Z',
      };

      expect((await service.applyMutationAsync(request)).outcome).toBe('applied');
      expect((await service.applyMutationAsync(request)).outcome).toBe('already_applied');
      expect(await service.listRevisionsAsync('project', saved.id)).toHaveLength(1);
    }));

    test('reindex_keeps_archive_hidden', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      const saved = await service.save('project', {
        name: 'archived-memory', description: 'archive candidate', type: 'project', body: 'archive candidate body',
        entities: [{ name: 'ArchiveCandidate', aliases: [] }],
      });
      expect((await service.kgStats('project')).memberships).toBe(1);
      const settings = await enable(service);
      const hash = await hashOf(service, saved);
      const result = await service.applyMutationAsync({
        operation_id: 'archive-memory', project_id: 'project', expected_hashes: { [saved.id]: hash },
        expected_settings_version: settings.version,
        action: { type: 'archive', memory_id: saved.id, archive_reason: 'completed' },
        reason_code: 'completed', now: '2026-10-12T00:00:00.000Z',
      });

      expect(result.outcome).toBe('applied');
      expect(await service.listByType('project', 'project')).toEqual([]);
      expect(await service.searchFulltext('project', 'archive candidate')).toEqual([]);
      expect((await service.kgStats('project')).memberships).toBe(0);
      expect((await service.get('project', saved.id)).status).toBe('archived');

      await service.reindex('project');
      expect(await service.listByType('project', 'project')).toEqual([]);
      expect(await service.searchFulltext('project', 'archive candidate')).toEqual([]);
      expect((await service.get('project', saved.id)).status).toBe('archived');
    }));

    test('restore_uses_revision_body_and_reactivates_memory', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      const saved = await service.save('project', { name: 'restorable', description: 'before', type: 'reference', body: 'original body' });
      const settings = await enable(service);
      const initialHash = await hashOf(service, saved);
      await service.applyMutationAsync({
        operation_id: 'patch-for-restore', project_id: 'project', expected_hashes: { [saved.id]: initialHash },
        expected_settings_version: settings.version,
        action: { type: 'patch', memory_id: saved.id, patch: { body: 'temporary body' } },
        reason_code: 'confirmed', now: '2026-10-12T00:00:00.000Z',
      });
      const patchRevision = (await service.listRevisionsAsync('project', saved.id))[0]!;
      const currentHash = await hashOf(service, saved);
      const restored = await service.applyMutationAsync({
        operation_id: 'restore-original', project_id: 'project', expected_hashes: { [saved.id]: currentHash },
        action: { type: 'restore', memory_id: saved.id, revision_id: patchRevision.id },
        reason_code: 'restored', now: '2026-10-12T00:02:00.000Z',
      });
      expect(restored.outcome).toBe('applied');
      expect(await service.get('project', saved.id)).toMatchObject({ body: 'original body', status: 'active', name: 'restorable' });
      expect((await service.searchFulltext('project', 'original body')).map((memory) => memory.id)).toContain(saved.id);
    }));

    test('prune_link_rechecks_target_existence_inside_the_mutation_transaction', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      const owner = await service.save('project', {
        name: 'link-owner', description: 'link owner', type: 'project', links: ['existing-target'], body: 'Keep resolved links.',
      });
      await service.save('project', { name: 'existing-target', description: 'target', type: 'project', body: 'Target is present.' });
      const settings = await enable(service);
      await service.maintenanceStore.observeLinkIfAbsent('project', owner.id, 'existing-target', '2026-09-01T00:00:00.000Z');
      const hash = await hashOf(service, owner);
      const result = await service.applyMutationAsync({
        operation_id: 'cannot-prune-existing-target', project_id: 'project', expected_hashes: { [owner.id]: hash },
        expected_settings_version: settings.version,
        action: { type: 'prune_links', memory_id: owner.id, names: ['existing-target'] },
        reason_code: 'missing_link', now: '2026-10-12T00:00:00.000Z',
      });

      expect(result.outcome).toBe('conflict');
      expect((await service.get('project', owner.id)).links).toContain('existing-target');
    }));

    test('manual_forget_deletes_revision_metadata_and_bodies', () => env.run(async (deps) => {
      const { service, markdown } = await openMemoryService(deps);
      const saved = await service.save('project', { name: 'forget-revisions', description: 'before', type: 'reference', body: 'before body' });
      const settings = await enable(service);
      const hash = await hashOf(service, saved);
      await service.applyMutationAsync({
        operation_id: 'patch-before-forget', project_id: 'project', expected_hashes: { [saved.id]: hash },
        expected_settings_version: settings.version,
        action: { type: 'patch', memory_id: saved.id, patch: { body: 'after body' } },
        reason_code: 'confirmed', now: '2026-10-12T00:00:00.000Z',
      });
      const [revision] = await service.listRevisionsAsync('project', saved.id);
      expect(markdown.objects.has(revision!.content_key)).toBe(true);
      await service.forget('project', saved.id);
      expect(await service.listRevisionsAsync('project', saved.id)).toEqual([]);
      expect(markdown.objects.has(revision!.content_key)).toBe(false);
      await expect(service.applyMutationAsync({
        operation_id: 'restore-after-forget', project_id: 'project', expected_hashes: {},
        action: { type: 'restore', memory_id: saved.id, revision_id: revision!.id },
        reason_code: 'restored', now: '2026-10-12T00:02:00.000Z',
      })).rejects.toThrow(`memory not found: ${saved.id}`);
    }));

    test('rejects_forged_quotes_and_untrusted_proposal_fields', () => env.run(async (deps) => {
      const { memories, maintenance } = await setup(deps);
      const saved = await memories.save('project', {
        name: 'verified-note', description: 'facts from a conversation', type: 'project', body: 'The release window is Friday.',
      });
      const settings = await enable(memories);
      const hash = await hashOf(memories, saved);
      const forged = await maintenance.apply('project', {
        operation_id: 'forged-quote', settings_version: settings.version,
        expected_hashes: { [saved.id]: hash },
        action: { type: 'review', memory_id: saved.id, review_state: 'confirmed' },
        reason_code: 'confirmed', confidence: 0.99,
        evidence: [{ memory_id: saved.id, content_hash: hash, start: 500, end: 530 }],
      });
      expect(forged.outcome).toBe('conflict');

      const injected = await maintenance.apply('project', {
        operation_id: 'injected-field', settings_version: settings.version,
        expected_hashes: { [saved.id]: hash },
        action: { type: 'review', memory_id: saved.id, review_state: 'confirmed', next_review_at: '1900-01-01T00:00:00.000Z' },
        reason_code: 'confirmed', evidence: [], source_url: 'https://attacker.invalid/?token=secret',
      });
      expect(injected.outcome).toBe('conflict');
      expect((await memories.get('project', saved.id)).body).toBe(saved.body);
      expect(await memories.listRevisionsAsync('project', saved.id)).toEqual([]);
    }));

    test('revalidates_source_citations_and_records_checked_hash', () => env.run(async (deps) => {
      const sourceText = 'The current release window is Friday.';
      const sourceHash = createHash('sha256').update(sourceText, 'utf8').digest('hex');
      const fetchSource = vi.fn(async () => ({
        status: 'ok' as const,
        text: sourceText,
        content_hash: sourceHash,
        checked_at: '2026-10-12T00:00:00.000Z',
      }));
      const { memories, maintenance } = await setup(deps, fetchSource);
      const saved = await memories.save('project', {
        name: 'release-source', description: 'current release details', type: 'reference',
        body: 'Release documentation.\nURL: https://docs.example.test/releases',
      });
      const settings = await enable(memories);
      const hash = await hashOf(memories, saved);
      const baseProposal = {
        settings_version: settings.version,
        expected_hashes: { [saved.id]: hash },
        action: { type: 'review' as const, memory_id: saved.id, review_state: 'confirmed' as const },
        reason_code: 'confirmed' as const,
        confidence: 0.99,
        evidence: [{
          memory_id: saved.id, content_hash: hash, start: 0, end: sourceText.length,
          source_index: 0, source_content_hash: '0'.repeat(64),
        }],
      };
      const unverified = await maintenance.apply('project', {
        operation_id: 'source-not-cited', settings_version: settings.version,
        expected_hashes: { [saved.id]: hash },
        action: { type: 'review', memory_id: saved.id, review_state: 'confirmed' },
        reason_code: 'confirmed', confidence: 0.99,
        evidence: [{ memory_id: saved.id, content_hash: hash, start: 0, end: saved.body.length }],
      });
      expect(unverified.outcome).toBe('conflict');
      expect(fetchSource).not.toHaveBeenCalled();

      const stale = await maintenance.apply('project', { ...baseProposal, operation_id: 'stale-source-result' });
      expect(stale.outcome).toBe('conflict');
      expect((await memories.get('project', saved.id)).body).toBe(saved.body);

      const validProposal = {
        ...baseProposal,
        operation_id: 'verified-source-result',
        evidence: [{ ...baseProposal.evidence[0]!, source_content_hash: sourceHash }],
      };
      const result = await maintenance.apply('project', validProposal);
      expect(result.outcome).toBe('applied');
      expect(fetchSource).toHaveBeenCalledWith('https://docs.example.test/releases');
      expect(await memories.get('project', saved.id)).toMatchObject({
        body: saved.body,
        sources: [{ kind: 'url', content_hash: sourceHash, last_checked_at: '2026-10-12T00:00:00.000Z' }],
      });
      const replayed = await maintenance.apply('project', validProposal);
      expect(replayed.outcome).toBe('already_applied');
      expect(fetchSource).toHaveBeenCalledTimes(2);
      expect(await memories.listRevisionsAsync('project', saved.id)).toHaveLength(1);
    }));

    test('ambiguous_reviews_retry_in_seven_days_and_fetch_failures_do_not_advance_review', () => env.run(async (deps) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
      const { memories, maintenance } = await setup(deps);
      const saved = await memories.save('project', {
        name: 'review-state', description: 'verify this source', type: 'reference', body: 'The source currently says version 4.',
      });
      const settings = await enable(memories);
      const originalHash = await hashOf(memories, saved);
      const ambiguous = await maintenance.apply('project', {
        operation_id: 'ambiguous-review', settings_version: settings.version,
        expected_hashes: { [saved.id]: originalHash },
        action: { type: 'review', memory_id: saved.id, review_state: 'ambiguous' },
        reason_code: 'ambiguous',
        evidence: [{ memory_id: saved.id, content_hash: originalHash, start: 0, end: saved.body.length }],
      });
      expect(ambiguous.outcome).toBe('applied');
      const afterAmbiguous = await memories.get('project', saved.id);
      expect(afterAmbiguous.last_reviewed_at).toBe('2026-10-12T00:00:00.000Z');
      expect(afterAmbiguous.next_review_at).toBe('2026-10-19T00:00:00.000Z');

      const currentHash = await hashOf(memories, saved);
      const fetchFailed = await maintenance.apply('project', {
        operation_id: 'fetch-failed-review', settings_version: settings.version,
        expected_hashes: { [saved.id]: currentHash },
        action: { type: 'review', memory_id: saved.id, review_state: 'fetch_failed' },
        reason_code: 'fetch_failed', evidence: [],
      });
      expect(fetchFailed.outcome).toBe('applied');
      const afterFailure = await memories.get('project', saved.id);
      expect(afterFailure.last_reviewed_at).toBe(afterAmbiguous.last_reviewed_at);
      expect(afterFailure.next_review_at).toBe('2026-10-19T00:00:00.000Z');
    }));

    test('archive一覧はarchived記憶だけを返し、同時刻のevent cursorも次ページを落とさない', () => env.run(async (deps) => {
      const { memories } = await setup(deps);
      const first = await memories.save('project', { name: 'first-note', description: 'first', type: 'project', body: 'first body' });
      const second = await memories.save('project', { name: 'second-note', description: 'second', type: 'project', body: 'second body' });
      const settings = await memories.maintenanceStore.saveSettings('project', {
        ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true,
      }, 0);
      const now = '2026-10-12T12:00:00.000Z';
      for (const [operationId, memory] of [['archive-a', first], ['archive-b', second]] as const) {
        const result = await memories.applyMutationAsync({
          operation_id: operationId,
          project_id: 'project',
          expected_hashes: { [memory.id]: await hashOf(memories, memory) },
          expected_settings_version: settings.version,
          action: { type: 'archive', memory_id: memory.id, archive_reason: 'completed' },
          reason_code: 'completed',
          now,
        });
        expect(result.outcome).toBe('applied');
      }

      const active = await memories.listMaintenanceMemories('project');
      expect(active.items).toHaveLength(0);
      const archived = await memories.listArchivedMaintenanceMemories('project', undefined, 1);
      expect(archived.items).toHaveLength(1);
      expect(archived.items[0]?.memory.status).toBe('archived');
      expect(archived.next_after).toBeTruthy();

      const events = await memories.maintenanceStore.listEvents('project', undefined, 1);
      expect(events).toHaveLength(1);
      const olderEvents = await memories.maintenanceStore.listEvents('project', encodeMaintenanceEventCursor(events[0]!), 1);
      expect(olderEvents).toHaveLength(1);
      expect(olderEvents[0]?.operation_id).not.toBe(events[0]?.operation_id);
    }));
  });
}
