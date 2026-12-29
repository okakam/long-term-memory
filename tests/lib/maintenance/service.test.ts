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
  reason: 'superseded' | 'session_aged' | 'completed' | 'expired',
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
    const settings = await enable(context.memories);

    expect((await applyArchive(context, a, 'superseded', [a, b])).outcome).toBe('conflict');
    expect((await applyArchive(context, old, 'superseded', [old, middle], {
      operation_id: 'stale-replacement',
      evidence: [
        { memory_id: old.id, content_hash: hashOf(context, old), start: 0, end: old.body.length },
        { memory_id: middle.id, content_hash: 'f'.repeat(64), start: 0, end: middle.body.length },
      ],
    })).outcome).toBe('conflict');
    await context.memories.applyMutationAsync({
      operation_id: 'archive-middle', project_id: 'project', expected_hashes: { [middle.id]: hashOf(context, middle) },
      expected_settings_version: settings.version,
      action: { type: 'archive', memory_id: middle.id, archive_reason: 'superseded' },
      reason_code: 'superseded', now: '2026-10-12T00:00:00.000Z',
    });
    expect((await applyArchive(context, old, 'superseded', [old, middle])).outcome).toBe('conflict');
    expect(context.memories.get('project', old.id).status).toBe('active');
  } finally { context.db.close(); }
});

test('置き換え以外の理由では、変更対象でない記憶の引用を認めない', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-01T00:00:00.000Z'));
  const context = setup();
  try {
    const aged = saveNote(context, 'aged-session', '古い記録。', { type: 'session' });
    const other = saveNote(context, 'other-note', '別の記録。', { type: 'session' });
    await enable(context.memories);
    expect((await applyArchive(context, aged, 'session_aged', [aged, other], { operation_id: 'with-other' })).outcome).toBe('conflict');
    expect((await applyArchive(context, aged, 'session_aged', [aged])).outcome).toBe('applied');
  } finally { context.db.close(); }
});

test('本文の修正・統合・完了・期限切れは、根拠があっても自動では反映しない', async () => {
  const context = setup();
  try {
    const done = saveNote(context, 'done', '移行作業は2026-10-01に完了した。');
    const expired = saveNote(context, 'expired', 'この手順の期限は2026-09-30。');
    const first = saveNote(context, 'copy-a', '同じ内容。\n2行目。');
    const second = saveNote(context, 'copy-b', '同じ内容。\n2行目。');
    const settings = await enable(context.memories);
    expect((await applyArchive(context, done, 'completed', [done])).outcome).toBe('conflict');
    expect((await applyArchive(context, expired, 'expired', [expired])).outcome).toBe('conflict');
    const cite = (memory: SavedMemory) => ({ memory_id: memory.id, content_hash: hashOf(context, memory), start: 0, end: memory.body.length });
    expect((await context.maintenance.apply('project', {
      operation_id: 'patch', settings_version: settings.version, expected_hashes: { [first.id]: hashOf(context, first) },
      action: { type: 'patch', memory_id: first.id, patch: { body: '同じ内容。' } },
      reason_code: 'confirmed', confidence: 0.99, evidence: [cite(first)],
    })).outcome).toBe('conflict');
    expect((await context.maintenance.apply('project', {
      operation_id: 'merge', settings_version: settings.version,
      expected_hashes: { [first.id]: hashOf(context, first), [second.id]: hashOf(context, second) },
      action: { type: 'merge', target_id: first.id, source_id: second.id, patch: { body: first.body } },
      reason_code: 'exact_duplicate', confidence: 0.99, evidence: [cite(first), cite(second)],
    })).outcome).toBe('conflict');
    for (const memory of [done, expired, first, second]) {
      expect(context.memories.get('project', memory.id)).toMatchObject({ status: 'active', body: memory.body });
    }
  } finally { context.db.close(); }
});

test('sessionの記録を、session以外の記憶の置き換え先にしない', async () => {
  const context = setup();
  try {
    const rule = saveNote(context, 'rule', 'callbackはhostとpathを一致させる。', { type: 'feedback' });
    const session = saveNote(context, 'release', 'リリースした。', { type: 'session', supersedes: ['rule'] });
    const newRule = saveNote(context, 'new-rule', 'callbackはhostとpathを一致させ、port差を許す。', { supersedes: ['rule'] });
    await enable(context.memories);
    expect((await applyArchive(context, rule, 'superseded', [rule, session], { operation_id: 'by-session' })).outcome).toBe('conflict');
    expect((await applyArchive(context, rule, 'superseded', [rule, newRule])).outcome).toBe('applied');
  } finally { context.db.close(); }
});

test('置き換えは、confidenceが0.9以上で、対象が置き換え先より後に更新されていないときだけ認める', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
  const context = setup();
  try {
    const old = saveNote(context, 'steps', '手順v1。');
    vi.setSystemTime(new Date('2026-10-02T00:00:00.000Z'));
    const replacement = saveNote(context, 'steps-v2', '手順v2。', { supersedes: ['steps'] });
    await enable(context.memories);
    expect((await applyArchive(context, old, 'superseded', [old, replacement], { operation_id: 'unsure', confidence: 0.89 })).outcome).toBe('conflict');
    expect((await applyArchive(context, old, 'superseded', [old, replacement], { operation_id: 'no-confidence', confidence: undefined })).outcome).toBe('conflict');
    vi.setSystemTime(new Date('2026-10-03T00:00:00.000Z'));
    const rewritten = context.memories.update('project', old.id, { body: 'v2は撤回した。現在の手順。' });
    expect((await applyArchive(context, rewritten, 'superseded', [rewritten, replacement], { operation_id: 'rewritten' })).outcome).toBe('conflict');
    vi.setSystemTime(new Date('2026-10-04T00:00:00.000Z'));
    const confirmed = context.memories.update('project', replacement.id, { body: '手順v3。' });
    expect((await applyArchive(context, rewritten, 'superseded', [rewritten, confirmed])).outcome).toBe('applied');
  } finally { context.db.close(); }
});

test('置き換えの連鎖は、まだ有効な古い記憶が残る間は途中の記憶をアーカイブしない', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-01T00:00:00.000Z'));
  const context = setup();
  try {
    const old = saveNote(context, 'chain-old', '1段目。', { type: 'session' });
    const middle = saveNote(context, 'chain-middle', '2段目。', { type: 'session', supersedes: ['chain-old'] });
    const latest = saveNote(context, 'chain-latest', '3段目。', { type: 'session', supersedes: ['chain-middle'] });
    await enable(context.memories);
    expect((await applyArchive(context, middle, 'superseded', [middle, latest], { operation_id: 'middle-first' })).outcome).toBe('conflict');
    expect((await applyArchive(context, middle, 'session_aged', [middle], { operation_id: 'middle-aged' })).outcome).toBe('conflict');
    expect((await applyArchive(context, old, 'superseded', [old, middle])).outcome).toBe('applied');
    expect((await applyArchive(context, middle, 'superseded', [middle, latest])).outcome).toBe('applied');
  } finally { context.db.close(); }
});

test('ownerが復元した記憶は、同じ条件でも再びアーカイブしない', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-01T00:00:00.000Z'));
  const context = setup();
  try {
    const old = saveNote(context, 'kept', '残したい記録。', { type: 'session' });
    const replacement = saveNote(context, 'newer', '新しい記録。', { type: 'session', supersedes: ['kept'] });
    await enable(context.memories);
    expect((await applyArchive(context, old, 'session_aged', [old])).outcome).toBe('applied');
    const [revision] = await context.memories.listRevisionsAsync('project', old.id);
    expect((await context.memories.applyMutationAsync({
      operation_id: 'owner-restore', project_id: 'project', expected_hashes: { [old.id]: hashOf(context, old) },
      action: { type: 'restore', memory_id: old.id, revision_id: revision!.id },
      reason_code: 'restored', now: '2026-10-12T01:00:00.000Z',
    })).outcome).toBe('applied');
    expect((await applyArchive(context, old, 'session_aged', [old], { operation_id: 'aged-again' })).outcome).toBe('conflict');
    vi.setSystemTime(new Date('2026-10-13T00:00:00.000Z'));
    const touched = context.memories.update('project', replacement.id, { body: '新しい記録。追記。' });
    expect((await applyArchive(context, old, 'superseded', [old, touched], { operation_id: 'superseded-again' })).outcome).toBe('conflict');
    expect(context.memories.get('project', old.id).status).toBe('active');
  } finally { context.db.close(); }
});

test('出典ページに置き換えの語があっても、置き換え先の記憶がなければアーカイブしない', async () => {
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
    expect(result.outcome).toBe('conflict');
    expect(context.memories.get('project', old.id).status).toBe('active');
  } finally { context.db.close(); }
});
