import { afterEach, describe, expect, test, vi } from 'vitest';

import { personalizedPageRank } from '@/lib/graph/ppr';
import { rankMemoriesByRemotePpr } from '@/lib/graph/remote-assoc';
import { MemoryConflictError } from '@/lib/memory/types';

import type { CloudMemoryServiceContractEnv } from './cloud-memory-service.contract';
import { openMemoryService } from './memory-fixture';

const names = (items: Array<{ name: string }>) => items.map((item) => item.name);

/** 保存・検索・link・KGの挙動。ルート(SQLite + FakeFirestore)とworkerd(DO SQLite)で実行する。 */
export function defineMemorySearchContract(name: string, env: CloudMemoryServiceContractEnv): void {
  describe(`記憶の保存と検索の契約: ${name}`, () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    test('searchFulltext は本文を検索し description を本文だけの一致より優先する', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      await service.save('project', { name: 'body-match', description: 'ordinary', type: 'project', body: 'architecture signal' });
      await service.save('project', { name: 'description-match', description: 'architecture signal', type: 'project', body: 'ordinary' });
      expect((await service.searchFulltext('project', 'architecture')).map((memory) => memory.name)).toEqual(['description-match', 'body-match']);
    }));

    test('searchFulltext は implicit AND が空なら OR へフォールバックする', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      await service.save('project', { name: 'first', description: 'alpha', type: 'project', body: '' });
      await service.save('project', { name: 'second', description: 'beta', type: 'project', body: '' });
      expect((await service.searchFulltext('project', 'alpha beta')).map((memory) => memory.name).sort()).toEqual(['first', 'second']);
    }));

    test('searchFulltext は FTS special character を含む query で throw しない', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      await service.save('project', { name: 'server-connect', description: 'better sqlite', type: 'project', body: 'Server.connect and better-sqlite3' });
      for (const query of ['better-sqlite3', 'Server.connect']) {
        expect((await service.searchFulltext('project', query)).map((memory) => memory.name)).toEqual(['server-connect']);
      }
      expect(await service.searchFulltext('project', '---...:::')).toEqual([]);
    }));

    test('語の検索が0件のときだけ、日本語を3文字ずつに分けて探す', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      await service.save('project', { name: 'cache-policy', description: 'キャッシュの保存期間', type: 'project', body: '' });
      await service.save('project', { name: 'other', description: '配色の決定', type: 'project', body: '' });
      const query = 'キャッシュはいつ消えますか';
      expect(await service.searchFulltext('project', query)).toEqual([]);
      expect(names(await service.searchAssociative('project', query))).toEqual(['cache-policy']);
      expect(names(await service.searchSummaries('project', query))).toEqual(['cache-policy']);
      expect(await service.searchAssociative('project', query, { type: 'user' })).toEqual([]);
      expect(await service.searchAssociative('project', query, { tags: ['none'] })).toEqual([]);

      // 語で見つかるときは、3文字検索なら当たる記憶を混ぜない。
      await service.save('project', { name: 'exact', description: `${query}の答え`, type: 'project', body: '' });
      expect(names(await service.searchAssociative('project', query))).toEqual(['exact']);
    }));

    test('3文字検索は20件までで、limitがそれより小さければ従う', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      for (let i = 0; i < 25; i += 1) {
        await service.save('project', { name: `cache-${i}`, description: 'キャッシュ設定', type: 'project', body: '' });
      }
      const query = 'キャッシュはいつ消えますか';
      expect(await service.searchAssociative('project', query)).toHaveLength(20);
      expect(await service.searchSummaries('project', query, { limit: 50 })).toHaveLength(20);
      expect(await service.searchAssociative('project', query, { limit: 3 })).toHaveLength(3);
    }));

    test('連想検索が0件のときも3文字検索を使い、その結果を起点にしない', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      await service.save('project', {
        name: 'cache-policy', description: 'キャッシュの保存期間', type: 'project', body: '', entities: [{ name: 'Edge', aliases: [] }],
      });
      await service.save('project', { name: 'connected', description: '配色', type: 'project', body: '', entities: [{ name: 'Edge', aliases: [] }] });
      const found = await service.searchAssociative('project', 'キャッシュはいつ消えますか', { queryEntities: ['unknown'] });
      expect(names(found)).toEqual(['cache-policy']);
    }));

    test('長い質問と記号だけの質問で例外にならない', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      await service.save('project', { name: 'cache-policy', description: 'キャッシュの保存期間', type: 'project', body: '' });
      const varied = Array.from({ length: 3000 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
      for (const query of ['あ漢'.repeat(1500), varied, '🎉'.repeat(2000), '---']) {
        expect(await service.searchAssociative('project', query)).toEqual([]);
      }
    }));

    test('searchFulltext は日本語と ASCII の3文字以上部分文字列に一致する', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      await service.save('project', { name: 'japanese', description: 'description', type: 'project', body: '削除のパターンを確認する' });
      await service.save('project', { name: 'sqlite-memory', description: 'description', type: 'project', body: 'better-sqlite3 stores data' });
      expect((await service.searchFulltext('project', 'パターン')).map((memory) => memory.name)).toContain('japanese');
      expect((await service.searchFulltext('project', 'sqlite')).map((memory) => memory.name)).toContain('sqlite-memory');
    }));

    test('2文字 token は name/description の LIKE fallback になり本文だけの一致を返さない', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      await service.save('project', { name: 'body-only', description: 'ordinary', type: 'project', body: '削除の本文' });
      await service.save('project', { name: 'description-hit', description: '削除', type: 'project', body: '' });
      expect((await service.searchFulltext('project', '削除')).map((memory) => memory.name)).toEqual(['description-hit']);
    }));

    test('searchAssociative は superseded を降格し type filter 後の候補で rerank する', () => env.run(async (deps) => {
      const { service, index } = await openMemoryService(deps);
      await service.save('project', { name: 'old-fact', description: 'architecture', type: 'project', body: 'architecture' });
      await service.save('project', { name: 'current-fact', description: 'architecture architecture', type: 'project', body: 'architecture', supersedes: ['old-fact'] });
      await index.exec('UPDATE memories SET updated_at = ? WHERE name = ?', ['2025-01-01T00:00:00.000Z', 'old-fact']);
      await index.exec('UPDATE memories SET updated_at = ? WHERE name = ?', ['2026-09-04T00:00:00.000Z', 'current-fact']);
      expect((await service.searchAssociative('project', 'architecture')).map((memory) => memory.name)[0]).toBe('current-fact');
      expect((await service.searchAssociative('project', 'architecture', { type: 'project' })).map((memory) => memory.name)[0]).toBe('current-fact');
    }));

    test('searchAssociative は FTS キーワードが無くても entity seed から memory を想起する', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      await service.save('project', {
        name: 'entity-memory', description: 'ordinary', type: 'project', body: 'unrelated body',
        entities: [{ name: 'SQLite', aliases: ['db'] }], triples: [],
      });
      expect((await service.searchAssociative('project', 'never-mentioned', { queryEntities: ['sqlite'] })).map((memory) => memory.name)).toContain('entity-memory');
      expect(await service.searchAssociative('project', 'never-mentioned', { queryEntities: ['unknown'] })).toEqual([]);
    }));

    test('entityの正規名とaliasを、大文字小文字を区別せずに検索の起点にする', () => env.run(async (deps) => {
      const { service, index } = await openMemoryService(deps);
      const saved = await service.save('project', {
        name: 'docker-note', description: 'ordinary', type: 'project', body: 'body', entities: [{ name: 'Docker', aliases: ['container'] }],
      });
      for (const seed of ['docker', 'CONTAINER']) {
        expect((await rankMemoriesByRemotePpr(index, 'project', [], [seed])).map((item) => item.id)).toEqual([saved.id]);
      }
    }));

    test('連想検索のgraphは、手動link(重み2)・triple(重み1)・所属(重み1)の無向辺で作り、自分へのtripleを除く', () => env.run(async (deps) => {
      const { service, index } = await openMemoryService(deps);
      const seed = await service.save('project', {
        name: 'seed', description: 'seed', type: 'project', body: '', links: ['linked'],
        entities: [{ name: 'SQLite', aliases: [] }, { name: 'Markdown', aliases: [] }],
        triples: [['SQLite', 'indexes', 'Markdown'], ['SQLite', 'self', 'SQLite']],
      });
      const linked = await service.save('project', { name: 'linked', description: 'linked', type: 'project', body: '' });
      const viaEntity = await service.save('project', {
        name: 'via-entity', description: 'entity', type: 'project', body: '', entities: [{ name: 'Markdown', aliases: [] }],
      });
      const isolated = await service.save('project', { name: 'isolated', description: 'isolated', type: 'project', body: '' });

      const expected = personalizedPageRank({
        nodes: [seed.id, linked.id, viaEntity.id, isolated.id, 'sqlite', 'markdown'],
        adjacency: new Map([
          [seed.id, [{ to: linked.id, w: 2 }, { to: 'sqlite', w: 1 }, { to: 'markdown', w: 1 }]],
          [linked.id, [{ to: seed.id, w: 2 }]],
          [viaEntity.id, [{ to: 'markdown', w: 1 }]],
          [isolated.id, []],
          ['sqlite', [{ to: seed.id, w: 1 }, { to: 'markdown', w: 1 }]],
          ['markdown', [{ to: seed.id, w: 1 }, { to: 'sqlite', w: 1 }, { to: viaEntity.id, w: 1 }]],
        ]),
      }, [seed.id]);
      const ranked = await rankMemoriesByRemotePpr(index, 'project', [seed.id], []);
      expect(ranked.map((item) => item.id).sort()).toEqual([seed.id, linked.id, viaEntity.id].sort());
      for (const { id, relevance } of ranked) expect(relevance).toBeCloseTo(expected.get(id)!, 9);
    }));

    test('findRelated はリンクを BFS で深さ3まで辿り未解決先を無視する', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps);
      for (const memory of ['a', 'b', 'c', 'd']) await service.save('project', { name: memory, description: memory, type: 'project', body: '' });
      await service.linkMemories('project', 'a', 'b');
      await service.linkMemories('project', 'b', 'c');
      await service.linkMemories('project', 'c', 'd');
      await service.linkMemories('project', 'a', 'missing');
      expect((await service.findRelated('project', 'a', 1)).nodes.map((m) => m.name)).toEqual(['a', 'b']);
      expect((await service.findRelated('project', 'a', 3)).nodes.map((m) => m.name)).toEqual(['a', 'b', 'c', 'd']);
      expect((await service.findRelated('project', 'a', 4)).truncated).toBe(true);
    }));

    test('supersedes は同一 project の逆引きだけを作り自己参照を無視する', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['project', 'other-project']);
      await service.save('project', { name: 'old', description: 'old', type: 'project', body: '' });
      await service.save('project', { name: 'new', description: 'new', type: 'project', body: '', supersedes: ['old', 'new', 'missing'] });
      await service.save('other-project', { name: 'old', description: 'other', type: 'project', body: '' });
      expect(await service.supersededByMap('project')).toEqual(new Map([['old', 'new']]));
      expect(await service.supersededByMap('other-project')).toEqual(new Map());
    }));

    test('readKgGraph と kgStats はプロジェクト内の memory/entity 関係だけを返す', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['project', 'other-project']);
      await service.save('project', { name: 'memory', description: 'description', type: 'project', body: 'body', entities: [{ name: 'SQLite', aliases: [] }], triples: [] });
      await service.save('other-project', { name: 'other', description: 'description', type: 'project', body: 'body', entities: [{ name: 'Other', aliases: [] }], triples: [] });
      const graph = await service.readKgGraph('project');
      expect(graph.memories.map((item) => item.name)).toEqual(['memory']);
      expect(graph.entities.map((item) => item.name)).toEqual(['SQLite']);
      expect(graph.memberships).toHaveLength(1);
      expect(await service.kgStats('project')).toEqual({ entities: 1, edges: 0, memberships: 1 });
    }));

    test('save は entity・alias・membership・triple provenance を作る', () => env.run(async (deps) => {
      const { service, index } = await openMemoryService(deps);
      const saved = await service.save('project', {
        name: 'kg-note', description: 'kg', type: 'project', body: '',
        entities: [{ name: 'SQLite', aliases: ['sqlite3'] }, { name: 'Markdown', aliases: [] }], triples: [['SQLite', 'indexes', 'Markdown']],
      });
      expect(await index.query('SELECT name FROM entities ORDER BY name')).toEqual([{ name: 'Markdown' }, { name: 'SQLite' }]);
      expect(await index.query('SELECT alias, asserted_by FROM entity_aliases')).toEqual([{ alias: 'sqlite3', asserted_by: saved.id }]);
      expect(await index.query('SELECT COUNT(*) AS count FROM memory_entities')).toEqual([{ count: 2 }]);
      expect(await index.query('SELECT * FROM entity_edges')).toEqual([expect.objectContaining({ relation: 'indexes', asserted_by: saved.id })]);
    }));

    test('未宣言 entity を参照する triple を拒否し、何も保存しない', () => env.run(async (deps) => {
      const { service, index } = await openMemoryService(deps);
      await expect(service.save('project', {
        name: 'bad-triple', description: 'kg', type: 'project', body: '', entities: [{ name: 'SQLite', aliases: [] }], triples: [['SQLite', 'indexes', 'Missing']],
      })).rejects.toThrow();
      expect(await index.query('SELECT COUNT(*) AS count FROM entities')).toEqual([{ count: 0 }]);
      expect(await service.listSummaries('project')).toEqual([]);
    }));

    test('forget は、ほかの記憶が主張するentityを残し、孤立したentityだけを消す', () => env.run(async (deps) => {
      const { service, index } = await openMemoryService(deps);
      const first = await service.save('project', {
        name: 'first', description: 'kg', type: 'project', body: '', entities: [{ name: 'SQLite', aliases: ['db'] }, { name: 'Orphan', aliases: [] }],
      });
      const second = await service.save('project', { name: 'second', description: 'kg', type: 'project', body: '', entities: [{ name: 'SQLite', aliases: ['db'] }] });
      await service.forget('project', first.id);
      expect(await index.query('SELECT name FROM entities')).toEqual([{ name: 'SQLite' }]);
      expect(await index.query('SELECT asserted_by FROM entity_aliases')).toEqual([{ asserted_by: second.id }]);
    }));

    test('save は出典と種別別の初回見直し日を記録し、本文更新だけで期限を更新する', () => env.run(async (deps) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
      const { service } = await openMemoryService(deps);
      const saved = await service.save('project', { name: 'reviewable-note', description: 'A memory', type: 'project', body: 'Body' });
      expect(saved).toMatchObject({
        status: 'active',
        sources: [{ kind: 'conversation', captured_at: '2026-10-01T00:00:00.000Z' }],
        last_reviewed_at: '2026-10-01T00:00:00.000Z',
        next_review_at: '2026-12-30T00:00:00.000Z',
      });

      vi.setSystemTime(new Date('2026-10-02T00:00:00.000Z'));
      const tagged = await service.update('project', saved.id, { tags: ['changed'] });
      expect(tagged.last_reviewed_at).toBe('2026-10-01T00:00:00.000Z');
      expect(tagged.next_review_at).toBe('2026-12-30T00:00:00.000Z');

      vi.setSystemTime(new Date('2026-10-03T00:00:00.000Z'));
      const edited = await service.update('project', saved.id, { body: 'Updated body' });
      expect(edited.last_reviewed_at).toBe('2026-10-03T00:00:00.000Z');
      expect(edited.next_review_at).toBe('2027-01-01T00:00:00.000Z');
    }));

    test('markdown を正本として save と get を行う', () => env.run(async (deps) => {
      const { service, markdown } = await openMemoryService(deps);
      const saved = await service.save('project', {
        name: 'first-memory', description: 'A memory', type: 'project', body: 'Body',
        tags: ['one'], entities: [{ name: 'SQLite', aliases: [] }], triples: [],
      });
      expect(saved.id).toHaveLength(26);
      expect([...markdown.objects.values()].map(({ text }) => text)).toEqual([expect.stringContaining('name: first-memory')]);
      expect(await service.get('project', saved.id)).toMatchObject({ id: saved.id, name: 'first-memory', body: 'Body' });
      expect(await service.listSummaries('project')).toEqual([expect.objectContaining({ name: 'first-memory', body_chars: 4, tags: ['one'] })]);
    }));

    test('同一 project の名前重複を拒否し、別 project では許可する', () => env.run(async (deps) => {
      const { service } = await openMemoryService(deps, ['project', 'other-project']);
      await service.save('project', { name: 'same-name', description: 'one', type: 'user', body: '' });
      await expect(service.save('project', { name: 'same-name', description: 'two', type: 'user', body: '' })).rejects.toThrow(MemoryConflictError);
      expect((await service.save('other-project', { name: 'same-name', description: 'two', type: 'user', body: '' })).name).toBe('same-name');
    }));

    test('update は配列を置換し forget は本文と index を削除する', () => env.run(async (deps) => {
      const { service, markdown } = await openMemoryService(deps);
      const saved = await service.save('project', { name: 'editable', description: 'old', type: 'project', body: 'old body', tags: ['old'] });
      const updated = await service.update('project', 'editable', { description: 'new', body: 'new body', tags: ['new'] });
      expect(updated).toMatchObject({ description: 'new', body: 'new body', tags: ['new'] });
      expect((await service.listSummaries('project'))[0]).toMatchObject({ body_chars: 8, tags: ['new'] });
      expect(markdown.objects.size).toBeGreaterThan(0);
      await service.forget('project', saved.id);
      expect([...markdown.objects.keys()]).toEqual([]);
      await expect(service.get('project', 'editable')).rejects.toThrow('memory not found');
    }));
  });
}
