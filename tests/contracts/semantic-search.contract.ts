import { describe, expect, test } from 'vitest';

import type { Memory, SaveInput } from '@/lib/memory/types';
import { EMBEDDING_MODEL_ID, type QueryVector } from '@/lib/search/embedder';
import { saveEmbedding } from '@/lib/search/embedding-store';

import type { CloudMemoryServiceContractEnv } from './cloud-memory-service.contract';
import { hashOf, openMemoryService } from './memory-fixture';

type Context = Awaited<ReturnType<typeof openMemoryService>>;

const names = (items: Array<{ name: string }>) => items.map((item) => item.name);
/** 質問(1, 0)との類似度が`similarity`になる、長さ1の2次元ベクトル。 */
const at = (similarity: number) => Float32Array.of(similarity, Math.sqrt(1 - similarity ** 2));
const near: QueryVector = { model: EMBEDDING_MODEL_ID, vector: Float32Array.of(1, 0) };
/** どの記憶の語にも、3文字検索にも当たらない質問。 */
const NO_WORDS = 'zzz';

function save(ctx: Context, name: string, input: Partial<SaveInput> = {}): Promise<Memory> {
  return ctx.service.save('project', { name, description: 'ordinary', type: 'project', body: '', ...input });
}

async function seed(ctx: Context, memory: Pick<Memory, 'id'>, similarity: number, override: { model?: string; contentHash?: string } = {}) {
  await saveEmbedding(ctx.index, {
    memoryId: memory.id, model: override.model ?? EMBEDDING_MODEL_ID, contentHash: override.contentHash ?? await hashOf(ctx.service, memory), inputHash: 'input', vector: at(similarity),
  });
}

async function countEmbeddings(ctx: Context): Promise<number> {
  return Number((await ctx.index.query<{ count: number }>('SELECT COUNT(*) AS count FROM memory_embeddings'))[0]!.count);
}

/** 語の検索と意味検索の統合。ルート(better-sqlite3)とworkerd(DO SQLite)で実行する。 */
export function defineSemanticSearchContract(name: string, env: CloudMemoryServiceContractEnv): void {
  const run = (fn: (ctx: Context) => Promise<void>) => () => env.run(async (deps) => fn(await openMemoryService(deps)));

  describe(`意味検索の契約: ${name}`, () => {
    test('語が一致しない記憶を、意味の近い順に返す', run(async (ctx) => {
      await seed(ctx, await save(ctx, 'second'), 0.8);
      await seed(ctx, await save(ctx, 'first'), 1);
      await seed(ctx, await save(ctx, 'below-threshold'), 0.44);
      await save(ctx, 'no-vector');
      expect(names(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near }))).toEqual(['first', 'second']);
      expect(names(await ctx.service.searchSummaries('project', NO_WORDS, { queryVector: near }))).toEqual(['first', 'second']);
      expect(await ctx.service.searchAssociative('project', NO_WORDS)).toEqual([]);
    }));

    test('語の順位と意味の順位を、意味を重くして合わせる', run(async (ctx) => {
      await save(ctx, 'word-only', { description: 'signal signal signal' });
      await seed(ctx, await save(ctx, 'meaning-only'), 0.9);
      await seed(ctx, await save(ctx, 'both', { description: 'signal among many other ordinary words' }), 0.8);
      const found = await ctx.service.searchAssociative('project', 'signal', { queryVector: near });
      expect(names(found)).toEqual(['both', 'meaning-only', 'word-only']);
      expect(found.map((item) => item.relevance)).toEqual([3, 2, 1]);
    }));

    test('typeとtagsを意味検索にも適用する', run(async (ctx) => {
      await seed(ctx, await save(ctx, 'other-type', { type: 'user', tags: ['kept'] }), 1);
      await seed(ctx, await save(ctx, 'other-tag', { tags: ['dropped'] }), 0.9);
      await seed(ctx, await save(ctx, 'match', { tags: ['kept'] }), 0.8);
      expect(names(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near, type: 'project', tags: ['kept'] }))).toEqual(['match']);
    }));

    test('置き換え済みの記憶は意味検索の後ろへ回る', run(async (ctx) => {
      await seed(ctx, await save(ctx, 'old-note'), 1);
      await seed(ctx, await save(ctx, 'new-note', { supersedes: ['old-note'] }), 0.8);
      await seed(ctx, await save(ctx, 'last-note'), 0.7);
      expect(names(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near }))).toEqual(['new-note', 'last-note', 'old-note']);
    }));

    test('古い内容・別のmodel・アーカイブ済み・次元の違うベクトルを使わない', run(async (ctx) => {
      const changed = await save(ctx, 'changed');
      await seed(ctx, changed, 1);
      await ctx.service.updateAsync('project', changed.id, { body: 'new body' });
      await seed(ctx, await save(ctx, 'other-model'), 1, { model: 'old#1' });
      const archived = await save(ctx, 'archived');
      await seed(ctx, archived, 1);
      await ctx.service.forgetAsync('project', archived.id);
      const kept = await save(ctx, 'kept');
      await seed(ctx, kept, 0.9);
      expect(names(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near }))).toEqual(['kept']);
      expect(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: { ...near, vector: Float32Array.of(1, 0, 0) } })).toEqual([]);
    }));

    test('改名した記憶は、作り直すまで意味検索に出ない', run(async (ctx) => {
      const memory = await save(ctx, 'before');
      await seed(ctx, memory, 1);
      await ctx.service.rename('project', 'before', 'after');
      expect(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near })).toEqual([]);
      await seed(ctx, memory, 1);
      expect(names(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near }))).toEqual(['after']);
    }));

    test('reindexのあともベクトルが残る', run(async (ctx) => {
      await seed(ctx, await save(ctx, 'kept'), 1);
      await ctx.service.reindex('project');
      expect(names(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near }))).toEqual(['kept']);
    }));

    test('意味検索は20件までで、limitを超えない', run(async (ctx) => {
      for (let i = 0; i < 25; i += 1) await seed(ctx, await save(ctx, `note-${i}`), 0.9);
      expect(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near })).toHaveLength(20);
      expect(await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near, limit: 10 })).toHaveLength(10);
      expect(await ctx.service.searchSummaries('project', 'ordinary', { queryVector: near, limit: 5 })).toHaveLength(5);
    }));

    test('limitがなければ、語の検索と合わせた結果を上位20件までにする', run(async (ctx) => {
      for (let i = 0; i < 25; i += 1) await save(ctx, `word-${i}`, { description: 'signal' });
      await seed(ctx, await save(ctx, 'meaning'), 0.9);
      const found = await ctx.service.searchAssociative('project', 'signal', { queryVector: near });
      expect(found).toHaveLength(20);
      expect(found[0]!.name).toBe('meaning');
      expect(await ctx.service.searchAssociative('project', 'signal', { queryVector: near, limit: 50 })).toHaveLength(26);
      // 意味検索の結果がなければ、語の検索の件数は変えない。
      expect(await ctx.service.searchAssociative('project', 'signal')).toHaveLength(25);
    }));

    test('使えるベクトルが1件でもあれば3文字検索をしない', run(async (ctx) => {
      await save(ctx, 'cache-policy', { description: 'キャッシュの保存期間' });
      const seeded = await save(ctx, 'seeded');
      await seed(ctx, seeded, 0.1);
      const query = 'キャッシュはいつ消えますか';
      expect(await ctx.service.searchAssociative('project', query, { queryVector: near })).toEqual([]);
      expect(names(await ctx.service.searchAssociative('project', query))).toEqual(['cache-policy']);
      await ctx.service.updateAsync('project', seeded.id, { body: 'changed' });
      expect(names(await ctx.service.searchAssociative('project', query, { queryVector: near }))).toEqual(['cache-policy']);
    }));

    test('query_entitiesの連想検索にも意味検索を合わせる', run(async (ctx) => {
      await save(ctx, 'by-entity', { entities: [{ name: 'Edge', aliases: [] }] });
      await seed(ctx, await save(ctx, 'by-meaning'), 0.9);
      const found = await ctx.service.searchAssociative('project', NO_WORDS, { queryVector: near, queryEntities: ['Edge'] });
      expect(names(found).sort()).toEqual(['by-entity', 'by-meaning']);
    }));

    test('内容が変わった記憶とアーカイブした記憶には、ベクトルを保存しない', run(async (ctx) => {
      const memory = await save(ctx, 'note');
      const contentHash = await hashOf(ctx.service, memory);
      await ctx.service.updateAsync('project', memory.id, { body: 'changed' });
      await seed(ctx, memory, 1, { contentHash });
      expect(await countEmbeddings(ctx)).toBe(0);
      const latest = await hashOf(ctx.service, memory);
      await seed(ctx, memory, 1);
      await seed(ctx, memory, 0.5);
      expect(await countEmbeddings(ctx)).toBe(1);
      await ctx.index.exec('DELETE FROM memory_embeddings');
      await ctx.service.forgetAsync('project', memory.id);
      await seed(ctx, memory, 1, { contentHash: latest });
      expect(await countEmbeddings(ctx)).toBe(0);
    }));
  });
}
