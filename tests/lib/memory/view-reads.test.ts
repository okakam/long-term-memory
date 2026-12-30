import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

import { openDb } from '@/lib/db/connection';
import { DEFAULT_MAINTENANCE_SETTINGS } from '@/lib/maintenance/policy';
import { MemoryService } from '@/lib/memory/service';
import { resolveStorage } from '@/lib/paths';

const roots: string[] = [];
const databases: Array<ReturnType<typeof openDb>> = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function openService() {
  const root = mkdtempSync(join('/tmp', 'ltm-view-reads-'));
  roots.push(root);
  process.env.LTM_HOME = root;
  const storage = resolveStorage();
  const db = openDb(storage.indexDb);
  databases.push(db);
  return { service: MemoryService.open(db, storage), storage, db };
}

/** 本文のfileを消し、以後の読み取りが本文に触れれば失敗するようにする。 */
function removeBodies(storage: ReturnType<typeof resolveStorage>) {
  rmSync(join(storage.home, 'projects'), { recursive: true, force: true });
}

test('searchSummaries は searchFulltext と同じ順で、本文を含めずに返す', () => {
  const { service, storage } = openService();
  // old-designはSQLの関連度では先頭になるが、置き換え済みなのでrerankで後ろへ下がる。
  service.save('project', { name: 'old-design', description: 'architecture architecture', type: 'reference', body: 'architecture' });
  service.save('project', {
    name: 'current-design', description: 'architecture decisions of the current service', type: 'reference',
    body: 'Current decisions.', supersedes: ['old-design'],
  });
  service.save('project', { name: 'body-only', description: 'unrelated', type: 'reference', body: 'Notes about the architecture.' });
  const finished = service.save('project', { name: 'finished-design', description: 'architecture', type: 'project', body: 'Done.' });
  service.forget('project', finished.id);

  const full = service.searchFulltext('project', 'architecture', { limit: 50 });
  const limited = service.searchFulltext('project', 'architecture', { limit: 2 });
  const unranked = service.searchFulltextIds('project', 'architecture', { limit: 50 });
  removeBodies(storage);
  const summaries = service.searchSummaries('project', 'architecture', { limit: 50 });

  expect(full).toHaveLength(3);
  expect(summaries.map((item) => item.name)).toEqual(full.map((item) => item.name));
  expect(summaries.map((item) => item.id)).not.toEqual(unranked.map((item) => item.id));
  for (const item of summaries) expect(item).not.toHaveProperty('body');
  expect(service.searchSummaries('project', 'architecture', { limit: 2 }).map((item) => item.name))
    .toEqual(limited.map((item) => item.name));
});

test('一覧はtags・linksを記憶ごとに問い合わせず、保存した順と空配列を保つ', () => {
  const { service, db } = openService();
  for (let i = 0; i < 30; i += 1) {
    service.save('project', {
      name: `note-${String(i).padStart(2, '0')}`, description: 'note', type: 'reference', body: 'Note.',
      tags: ['zeta', 'alpha'].slice(0, i % 3), links: ['target-b', 'target-a'].slice(0, i % 3),
    });
  }
  const prepare = vi.spyOn(db, 'prepare');
  const summaries = service.listSummaries('project');
  const statements = prepare.mock.calls.length;
  prepare.mockRestore();

  const byName = new Map(summaries.map((item) => [item.name, item]));
  expect(byName.size).toBe(30);
  expect(byName.get('note-00')).toMatchObject({ tags: [], links: [] });
  expect(byName.get('note-01')).toMatchObject({ tags: ['zeta'], links: ['target-b'] });
  expect(byName.get('note-02')).toMatchObject({ tags: ['zeta', 'alpha'], links: ['target-b', 'target-a'] });
  expect(statements).toBeLessThanOrEqual(3);
  expect(service.listSummaries('empty-project')).toEqual([]);
});

test('置き換え済みの対応表は、記憶同士の総当たりをせずに読む', () => {
  const { service, db } = openService();
  service.save('project', { name: 'old-note', description: 'old', type: 'reference', body: 'Old.' });
  service.save('project', { name: 'new-note', description: 'new', type: 'reference', body: 'New.', supersedes: ['old-note'] });
  const prepare = vi.spyOn(db, 'prepare');
  expect(service.supersededByMap('project')).toEqual(new Map([['old-note', 'new-note']]));
  const [sql] = prepare.mock.calls[0];
  prepare.mockRestore();
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('project') as Array<{ detail: string }>).map((step) => step.detail);
  expect(plan.filter((detail) => detail.includes('project_id=? AND status=?'))).toEqual([]);
});

test('countByType は active の記憶だけを数え、0件の種別も返す', async () => {
  const { service, storage } = openService();
  service.save('project', { name: 'active-fact', description: 'active', type: 'project', body: 'Active fact.' });
  const archived = service.save('project', { name: 'finished-fact', description: 'finished', type: 'project', body: 'Finished fact.' });
  service.save('project', { name: 'working-rule', description: 'rule', type: 'feedback', body: 'Working rule.' });
  service.save('other-project', { name: 'other-fact', description: 'other', type: 'user', body: 'Other fact.' });
  const settings = await service.maintenanceStore.saveSettings('project', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);
  const current = (await service.getMaintenanceMemory('project', archived.id))!;
  const result = await service.applyMutationAsync({
    operation_id: 'count-archive', project_id: 'project', expected_hashes: { [archived.id]: current.content_hash },
    expected_settings_version: settings.version,
    action: { type: 'archive', memory_id: archived.id, archive_reason: 'completed' },
    reason_code: 'completed', now: '2026-10-12T00:00:00.000Z',
  });
  expect(result.outcome).toBe('applied');
  removeBodies(storage);

  expect(service.countByType('project')).toEqual({ user: 0, feedback: 1, project: 1, reference: 0, session: 0 });
});

test('listProjects は only があればそのIDだけを返し、省略時は全projectを返す', () => {
  const { service } = openService();
  service.save('project', { name: 'project-fact', description: 'fact', type: 'project', body: 'Fact.' });
  service.save('other-project', { name: 'other-fact', description: 'fact', type: 'project', body: 'Fact.' });

  expect(service.listProjects().map((item) => item.id).sort()).toEqual(['other-project', 'project']);
  expect(service.listProjects({ only: ['project', 'missing'] }))
    .toEqual([{ id: 'project', count: 1, updated_at: expect.any(String), shared: false }]);
  expect(service.listProjects({ only: [] })).toEqual([]);
});
