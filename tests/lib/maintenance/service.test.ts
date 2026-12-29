import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

import { computeHash } from '@/lib/markdown/file-io';
import { MemoryService } from '@/lib/memory/service';
import { DEFAULT_MAINTENANCE_SETTINGS } from '@/lib/maintenance/policy';
import { MaintenanceService } from '@/lib/maintenance/service';
import type { SourceFetchResult } from '@/lib/maintenance/source-policy';
import { openDb } from '@/lib/db/connection';
import { resolveStorage } from '@/lib/paths';

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(now = '2026-10-12T00:00:00.000Z') {
  const root = mkdtempSync(join('/tmp', 'ltm-maintenance-service-'));
  roots.push(root);
  process.env.LTM_HOME = root;
  const storage = resolveStorage();
  const db = openDb(storage.indexDb);
  const memories = MemoryService.open(db, storage);
  const maintenance = new MaintenanceService(memories, { now: () => now });
  return { storage, db, memories, maintenance };
}

async function enable(memories: MemoryService, projectId = 'project', days = 30) {
  return memories.maintenanceStore.saveSettings(projectId, {
    ...DEFAULT_MAINTENANCE_SETTINGS,
    enabled: true,
    review_days: { ...DEFAULT_MAINTENANCE_SETTINGS.review_days, project: days },
    session_archive_days: days,
  }, 0);
}

test('merges_only_compatible_memories', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
  const { storage, db, memories, maintenance } = setup();
  try {
    const conflictOld = memories.save('project', {
      name: 'conflict-old', description: 'UTC timestamp policy', type: 'project',
      body: 'The application stores timestamps in UTC.',
    });
    vi.setSystemTime(new Date('2026-09-30T00:00:00.000Z'));
    const conflictNew = memories.save('project', {
      name: 'conflict-new', description: 'local timestamp policy', type: 'project',
      body: 'The application stores timestamps in local time.',
    });
    vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
    const oldest = memories.save('project', {
      name: 'oldest-note', description: 'Older description', type: 'project',
      body: 'We keep system timestamps in UTC.', tags: ['old'], links: ['old-link'],
      entities: [{ name: 'SystemClock', aliases: ['clock'] }],
      source_refs: [{ project_id: 'origin-a', memory: 'source-a' }],
    });
    vi.setSystemTime(new Date('2026-10-02T00:00:00.000Z'));
    const duplicate = memories.save('project', {
      name: 'newer-note', description: 'Newer description', type: 'project',
      body: 'We   keep system timestamps in UTC.', tags: ['new'], links: ['new-link'],
      entities: [{ name: 'ClockServer', aliases: ['server'] }],
      source_refs: [{ project_id: 'origin-b', memory: 'source-b' }],
    });
    const settings = await enable(memories);
    const conflictOldHash = computeHash(readFileSync(storage.memoryFile('project', conflictOld.name), 'utf8'));
    const conflictNewHash = computeHash(readFileSync(storage.memoryFile('project', conflictNew.name), 'utf8'));
    const latestSettings = await memories.maintenanceStore.getSettings('project');
    const conflict = await maintenance.apply('project', {
      operation_id: 'merge-conflicting-claims', settings_version: latestSettings.version,
      expected_hashes: { [conflictOld.id]: conflictOldHash, [conflictNew.id]: conflictNewHash },
      action: { type: 'merge', target_id: conflictOld.id, source_id: conflictNew.id, patch: { body: conflictOld.body } },
      reason_code: 'semantic_duplicate', confidence: 0.99,
      evidence: [
        { memory_id: conflictOld.id, content_hash: conflictOldHash, start: 0, end: conflictOld.body.length },
        { memory_id: conflictNew.id, content_hash: conflictNewHash, start: 0, end: conflictNew.body.length },
      ],
    });
    expect(conflict.outcome).toBe('conflict');
    expect(memories.get('project', conflictOld.id).status).toBe('active');
    const oldestHash = computeHash(readFileSync(storage.memoryFile('project', oldest.name), 'utf8'));
    const duplicateHash = computeHash(readFileSync(storage.memoryFile('project', duplicate.name), 'utf8'));
    const result = await maintenance.apply('project', {
      operation_id: 'merge-duplicates', settings_version: settings.version,
      expected_hashes: { [oldest.id]: oldestHash, [duplicate.id]: duplicateHash },
      action: {
        type: 'merge', target_id: duplicate.id, source_id: oldest.id,
        patch: { body: oldest.body },
      },
      reason_code: 'exact_duplicate',
      evidence: [
        { memory_id: oldest.id, content_hash: oldestHash, start: 0, end: oldest.body.length },
        { memory_id: duplicate.id, content_hash: duplicateHash, start: 0, end: duplicate.body.length },
      ],
    });
    expect(result.outcome).toBe('applied');
    expect(result.memory_ids).toEqual([oldest.id, duplicate.id]);
    expect(memories.get('project', oldest.id)).toMatchObject({
      name: oldest.name,
      tags: ['old', 'new'],
      links: ['old-link', 'new-link'],
      source_refs: [
        { project_id: 'origin-a', memory: 'source-a' },
        { project_id: 'origin-b', memory: 'source-b' },
      ],
      entities: [
        { name: 'SystemClock', aliases: ['clock'] },
        { name: 'ClockServer', aliases: ['server'] },
      ],
    });
    expect(memories.get('project', duplicate.id)).toMatchObject({
      status: 'archived', archive_reason: `merged:${oldest.id}:exact_duplicate`,
    });

  } finally { db.close(); }
});

test('archives_sessions_after_configured_age', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-12T00:00:00.000Z'));
  const { storage, db, memories, maintenance } = setup();
  try {
    const saved = memories.save('project', { name: 'old-session', description: 'handoff', type: 'session', body: 'Temporary handoff details.' });
    const settings = await enable(memories, 'project', 30);
    const hash = computeHash(readFileSync(storage.memoryFile('project', saved.name), 'utf8'));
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
    expect(memories.get('project', saved.id).status).toBe('archived');
  } finally { db.close(); }
});

test('removes_links_after_30_days_missing', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-12T00:00:00.000Z'));
  const { storage, db, memories, maintenance } = setup();
  try {
    const saved = memories.save('project', {
      name: 'link-owner', description: 'future reference', type: 'project', body: 'A future link should remain.',
      links: ['future-memory', 'archived-memory'],
    });
    const settings = await enable(memories);
    await maintenance.snapshot('project', '2026-09-12T00:00:00.000Z');
    const archivedTarget = memories.save('project', {
      name: 'archived-memory', description: 'retained target', type: 'project', body: 'Archived memories still resolve links.',
    });
    const targetHash = computeHash(readFileSync(storage.memoryFile('project', archivedTarget.name), 'utf8'));
    await memories.applyMutationAsync({
      operation_id: 'archive-link-target', project_id: 'project', expected_hashes: { [archivedTarget.id]: targetHash },
      expected_settings_version: settings.version,
      action: { type: 'archive', memory_id: archivedTarget.id, archive_reason: 'completed' },
      reason_code: 'completed', now: '2026-09-12T00:01:00.000Z',
    });
    memories.reindex('project');
    const before30 = await maintenance.snapshot('project', '2026-10-11T00:00:00.000Z');
    expect(before30.memories.find((item) => item.memory.id === saved.id)?.missing_links).toEqual([]);
    expect(memories.get('project', saved.id).links).toEqual(['future-memory', 'archived-memory']);

    const after30 = await maintenance.snapshot('project', '2026-10-12T00:00:00.000Z');
    expect(after30.memories.find((item) => item.memory.id === saved.id)?.missing_links).toContain('future-memory');
    expect(after30.memories.find((item) => item.memory.id === saved.id)?.missing_links).not.toContain('archived-memory');
    const hash = computeHash(readFileSync(storage.memoryFile('project', saved.name), 'utf8'));
    const result = await maintenance.apply('project', {
      operation_id: 'remove-old-missing-link', settings_version: settings.version,
      expected_hashes: { [saved.id]: hash },
      action: { type: 'prune_links', memory_id: saved.id, names: ['future-memory'] },
      reason_code: 'missing_link',
      evidence: [{ memory_id: saved.id, content_hash: hash, start: 0, end: saved.body.length }],
    });
    expect(result.outcome).toBe('applied');
    expect(memories.get('project', saved.id).links).not.toContain('future-memory');
  } finally { db.close(); }
});

type Setup = ReturnType<typeof setup>;
type SavedMemory = ReturnType<MemoryService['save']>;

function hashOf(context: Setup, memory: SavedMemory): string {
  return computeHash(readFileSync(context.storage.memoryFile('project', memory.name), 'utf8'));
}

function saveNote(context: Setup, name: string, body: string, options: { supersedes?: string[]; type?: 'project' | 'session' | 'feedback' } = {}): SavedMemory {
  return context.memories.save('project', {
    name, description: name, type: options.type ?? 'project', body, supersedes: options.supersedes,
  });
}

async function applyArchive(
  context: Setup,
  target: SavedMemory,
  reason: 'superseded' | 'completed',
  cited: SavedMemory[],
  overrides: Record<string, unknown> = {},
) {
  const settings = await context.memories.maintenanceStore.getSettings('project');
  return context.maintenance.apply('project', {
    operation_id: `archive-${target.name}`, settings_version: settings.version,
    expected_hashes: { [target.id]: hashOf(context, target) },
    action: { type: 'archive', memory_id: target.id, archive_reason: reason },
    reason_code: reason, confidence: 0.95,
    evidence: cited.map((memory) => ({
      memory_id: memory.id, content_hash: hashOf(context, memory), start: 0, end: memory.body.length,
    })),
    ...overrides,
  });
}

test('有効な記憶が置き換え先に指定していて、それを引用した提案だけをアーカイブする', async () => {
  const context = setup();
  try {
    const old = saveNote(context, 'stage-code', '段階1のコードを実装した。', { type: 'session' });
    const replacement = saveNote(context, 'stage-released', '段階1をリリースした。', { type: 'session', supersedes: ['stage-code'] });
    await enable(context.memories);

    expect((await applyArchive(context, old, 'superseded', [old], { operation_id: 'without-replacement' })).outcome).toBe('conflict');
    expect((await applyArchive(context, old, 'superseded', [replacement], { operation_id: 'without-target' })).outcome).toBe('conflict');
    expect(context.memories.get('project', old.id).status).toBe('active');

    expect((await applyArchive(context, old, 'superseded', [old, replacement])).outcome).toBe('applied');
    expect(context.memories.get('project', old.id)).toMatchObject({ status: 'archived', archive_reason: 'superseded' });
    expect(context.memories.get('project', replacement.id).status).toBe('active');
  } finally { context.db.close(); }
});

test('置き換え先の指定がなければ、引用文に置き換えの語があってもアーカイブしない', async () => {
  const context = setup();
  try {
    const old = saveNote(context, 'current-rule', '旧方式はこの方式に置き換え済み。superseded by this rule.');
    const unrelated = saveNote(context, 'other-rule', 'current-ruleは後継に置き換えた。');
    await enable(context.memories);
    expect((await applyArchive(context, old, 'superseded', [old], { operation_id: 'words-only' })).outcome).toBe('conflict');
    expect((await applyArchive(context, old, 'superseded', [old, unrelated])).outcome).toBe('conflict');
    expect(context.memories.get('project', old.id).status).toBe('active');
  } finally { context.db.close(); }
});

test('置き換え先が古いhash・アーカイブ済み・互いに置き換え指定のときはアーカイブしない', async () => {
  const context = setup();
  try {
    const a = saveNote(context, 'note-a', 'Aの内容。', { supersedes: ['note-b'] });
    const b = saveNote(context, 'note-b', 'Bの内容。', { supersedes: ['note-a'] });
    const old = saveNote(context, 'note-old', '古い内容。');
    const middle = saveNote(context, 'note-middle', '途中の内容。', { supersedes: ['note-old'] });
    const latest = saveNote(context, 'note-latest', '最新の内容。', { supersedes: ['note-middle'] });
    await enable(context.memories);

    expect((await applyArchive(context, a, 'superseded', [a, b])).outcome).toBe('conflict');
    expect((await applyArchive(context, old, 'superseded', [old, middle], {
      operation_id: 'stale-replacement',
      evidence: [
        { memory_id: old.id, content_hash: hashOf(context, old), start: 0, end: old.body.length },
        { memory_id: middle.id, content_hash: 'f'.repeat(64), start: 0, end: middle.body.length },
      ],
    })).outcome).toBe('conflict');
    expect((await applyArchive(context, middle, 'superseded', [middle, latest])).outcome).toBe('applied');
    expect((await applyArchive(context, old, 'superseded', [old, middle])).outcome).toBe('conflict');
    expect(context.memories.get('project', old.id).status).toBe('active');
  } finally { context.db.close(); }
});

test('置き換え以外の理由では、変更対象でない記憶の引用を認めない', async () => {
  const context = setup();
  try {
    const task = saveNote(context, 'finished-task', '移行作業は完了した。');
    const other = saveNote(context, 'other-note', '別の作業も完了した。', { supersedes: ['finished-task'] });
    await enable(context.memories);
    expect((await applyArchive(context, task, 'completed', [task, other])).outcome).toBe('conflict');
  } finally { context.db.close(); }
});

test('完了を理由にできるのは、完了を明記し残作業のないproject記憶だけ', async () => {
  const context = setup();
  try {
    await enable(context.memories);
    const cases: Array<[string, string, 'project' | 'session' | 'feedback', 'applied' | 'conflict']> = [
      ['done-ja', '移行作業は2026-10-01に完了した。', 'project', 'applied'],
      ['done-en', 'The migration was completed on 2026-10-01.', 'project', 'applied'],
      ['done-session', 'リリースは完了した。', 'session', 'conflict'],
      ['done-feedback', '確認が完了した。', 'feedback', 'conflict'],
      ['not-done', '移行作業は未完了。', 'project', 'conflict'],
      ['not-yet', '移行は完了していない。', 'project', 'conflict'],
      ['condition', '移行が完了したら旧環境を消す。', 'project', 'conflict'],
      ['not-done-en', 'The migration is not completed.', 'project', 'conflict'],
      ['condition-en', 'Remove the old host once the migration is done.', 'project', 'conflict'],
      ['remaining', '実装は完了した。\n残り: リリースと確認。', 'project', 'conflict'],
    ];
    const outcomes: Array<[string, string]> = [];
    for (const [name, body, type] of cases) {
      const saved = saveNote(context, name, body, { type });
      outcomes.push([name, (await applyArchive(context, saved, 'completed', [saved])).outcome]);
    }
    expect(outcomes).toEqual(cases.map(([name, , , expected]) => [name, expected]));
    const unsure = saveNote(context, 'unsure', '移行作業は完了した。');
    expect((await applyArchive(context, unsure, 'completed', [unsure], { confidence: 0.8 })).outcome).toBe('conflict');
  } finally { context.db.close(); }
});

test('公開URLの出典が置き換えを明記していれば、置き換え先の記憶がなくてもアーカイブする', async () => {
  const context = setup();
  try {
    const text = 'This API is obsolete.';
    const old = context.memories.save('project', {
      name: 'old-api', description: 'old api', type: 'project', body: '旧APIを使う。\nURL: https://docs.example.com/api',
    });
    await enable(context.memories);
    const maintenance = new MaintenanceService(context.memories, {
      now: () => '2026-10-12T00:00:00.000Z',
      fetchSource: async () => ({ status: 'ok', text, content_hash: 'c'.repeat(64), checked_at: '2026-10-12T00:00:00.000Z' }) as SourceFetchResult,
    });
    const result = await applyArchive({ ...context, maintenance }, old, 'superseded', [old], {
      evidence: [{ memory_id: old.id, content_hash: hashOf(context, old), start: 0, end: text.length, source_index: 0, source_content_hash: 'c'.repeat(64) }],
    });
    expect(result.outcome).toBe('applied');
  } finally { context.db.close(); }
});
