import { describe, expect, test } from 'vitest';

import type { Memory, SaveInput } from '@/lib/memory/types';
import { EMBEDDING_MODEL_ID, EmbeddingError, type Embedder, type EmbeddingFailure } from '@/lib/search/embedder';
import { EmbeddingIndexer, type EmbeddingState } from '@/lib/search/embedding-indexer';

import { DEFAULT_MAINTENANCE_SETTINGS } from '@/lib/maintenance/policy';
import type { CloudMemoryServiceContractEnv } from './cloud-memory-service.contract';
import { hashOf, openMemoryService } from './memory-fixture';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

/** 決まったベクトルを返すembedder。`fail`が理由を返した呼び出しは失敗する。 */
export class FakeEmbedder implements Embedder {
  readonly model: string = EMBEDDING_MODEL_ID;
  readonly calls: string[][] = [];
  fail: (texts: string[]) => EmbeddingFailure | null = () => null;
  during: () => Promise<void> = async () => {};

  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls.push(texts);
    await this.during();
    const reason = this.fail(texts);
    if (reason) throw new EmbeddingError(reason);
    return texts.map(() => Float32Array.of(1, 0));
  }
}

async function openIndexer(deps: Parameters<Parameters<CloudMemoryServiceContractEnv['run']>[0]>[0], embedder: Embedder | null = new FakeEmbedder()) {
  const memory = await openMemoryService(deps);
  let now = Date.parse('2027-01-01T00:00:00.000Z');
  let state: EmbeddingState | undefined;
  const logs: unknown[] = [];
  /** `fails`がtrueを返したkeyの読み取りは、一時的な障害として例外になる。 */
  const reads = { count: 0, fails: (() => false) as (key: string) => boolean };
  const read = async (key: string) => {
    reads.count += 1;
    if (reads.fails(key)) throw new Error('temporary outage');
    return memory.markdown.objects.get(key)?.text ?? null;
  };
  const indexer = (current: Embedder | null) => new EmbeddingIndexer({
    store: memory.index, read, embedder: current, now: () => now, log: (entry) => logs.push(entry),
    // DOのstorageと同じく、保存した値の写しを返す。
    loadState: async () => structuredClone(state), saveState: async (next) => { state = structuredClone(next); },
  });
  return {
    ...memory, logs, reads,
    embedder: embedder as FakeEmbedder,
    now: () => now,
    advance: (ms: number) => { now += ms; },
    state: () => state,
    run: (current: Embedder | null = embedder) => indexer(current).run('project'),
    hasWork: (current: Embedder | null = embedder) => indexer(current).hasWork('project'),
    save: (name: string, input: Partial<SaveInput> = {}): Promise<Memory> =>
      memory.service.save('project', { name, description: 'ordinary', type: 'project', body: `body of ${name}`, ...input }),
    async embedded(): Promise<string[]> {
      const rows = await memory.index.query<{ name: string }>(`SELECT m.name FROM memory_embeddings e JOIN memories m
        ON m.id = e.memory_id AND m.content_hash = e.content_hash ORDER BY m.name`);
      return rows.map((row) => row.name);
    },
    async count(): Promise<number> {
      return Number((await memory.index.query<{ count: number }>('SELECT COUNT(*) AS count FROM memory_embeddings'))[0]!.count);
    },
  };
}

type Context = Awaited<ReturnType<typeof openIndexer>>;

/** alarm 1回分の処理。ルート(better-sqlite3)とworkerd(DO SQLite)で実行する。 */
export function defineEmbeddingIndexerContract(name: string, env: CloudMemoryServiceContractEnv): void {
  const run = (fn: (ctx: Context) => Promise<void>) => () => env.run(async (deps) => fn(await openIndexer(deps)));

  describe(`ベクトル作成の契約: ${name}`, () => {
    test('8件ずつ作り、残りがあれば5秒後を返し、終わればnullを返す', run(async (ctx) => {
      for (let i = 0; i < 10; i += 1) await ctx.save(`note-${i}`);
      expect(await ctx.hasWork()).toBe(true);
      expect(await ctx.run()).toBe(ctx.now() + 5 * SECOND);
      expect(ctx.embedder.calls.map((texts) => texts.length)).toEqual([8]);
      expect(await ctx.run()).toBeNull();
      expect(await ctx.embedded()).toHaveLength(10);
      expect(ctx.embedder.calls.flat()).toContain('note-0\nordinary\nbody of note-0');
      expect(await ctx.hasWork()).toBe(false);
    }));

    test('1回の合計を24,000文字までにする', run(async (ctx) => {
      for (let i = 0; i < 5; i += 1) await ctx.save(`long-${i}`, { body: 'x'.repeat(7000) });
      await ctx.run();
      expect(ctx.embedder.calls.map((texts) => texts.map((text) => text.length))).toEqual([[6000, 6000, 6000, 6000]]);
    }));

    test('tagだけの変更では変換せず、content_hashだけを直す', run(async (ctx) => {
      const memory = await ctx.save('note');
      await ctx.run();
      await ctx.service.updateAsync('project', memory.id, { tags: ['new'] });
      expect(await ctx.embedded()).toEqual([]);
      expect(await ctx.run()).toBeNull();
      expect(await ctx.embedded()).toEqual(['note']);
      expect(ctx.embedder.calls).toHaveLength(1);
    }));

    test('本文が変わった記憶と、別のmodelの行を作り直す', run(async (ctx) => {
      const memory = await ctx.save('changed');
      await ctx.save('old-model');
      await ctx.run();
      await ctx.service.updateAsync('project', memory.id, { body: 'new body' });
      await ctx.index.exec("UPDATE memory_embeddings SET model = 'old#1' WHERE memory_id != ?", [memory.id]);
      expect(await ctx.run()).toBeNull();
      expect(ctx.embedder.calls[1]).toEqual(['changed\nordinary\nnew body', 'old-model\nordinary\nbody of old-model']);
      expect(await ctx.index.query('SELECT DISTINCT model FROM memory_embeddings')).toEqual([{ model: EMBEDDING_MODEL_ID }]);
    }));

    test('embedderがなくても、消した記憶の行を消す', run(async (ctx) => {
      await ctx.save('kept');
      const removed = await ctx.save('removed');
      await ctx.run();
      await ctx.service.forgetAsync('project', removed.id);
      expect(await ctx.count()).toBe(2);
      expect(await ctx.run(null)).toBeNull();
      expect(await ctx.count()).toBe(1);
      await ctx.save('later');
      expect(await ctx.run(null)).toBeNull();
      expect(await ctx.hasWork(null)).toBe(false);
    }));

    test('アーカイブした記憶の行を消し、復元したら作り直す', run(async (ctx) => {
      const memory = await ctx.save('note');
      await ctx.run();
      const settings = await ctx.service.maintenanceStore.saveSettings('project', { ...DEFAULT_MAINTENANCE_SETTINGS, enabled: true }, 0);
      const base = { project_id: 'project', reason_code: 'expired' as const, now: '2027-01-01T00:00:00.000Z' };
      const archived = await ctx.service.applyMutationAsync({
        ...base, operation_id: 'archive', expected_settings_version: settings.version, expected_hashes: { [memory.id]: await hashOf(ctx.service, memory) },
        action: { type: 'archive', memory_id: memory.id, archive_reason: 'expired' },
      });
      expect(archived.outcome).toBe('applied');
      await ctx.run();
      expect(await ctx.count()).toBe(0);
      const revision = (await ctx.service.listRevisionsAsync('project', memory.id))[0]!;
      const result = await ctx.service.applyMutationAsync({
        ...base, operation_id: 'restore', reason_code: 'restored', expected_hashes: { [memory.id]: await hashOf(ctx.service, memory) },
        action: { type: 'restore', memory_id: memory.id, revision_id: revision.id },
      });
      expect(result.outcome).toBe('applied');
      expect(await ctx.run()).toBeNull();
      expect(await ctx.embedded()).toEqual(['note']);
    }));

    test('全体の失敗では1分から倍に延ばして最長1時間待ち、成功すると戻る', run(async (ctx) => {
      await ctx.save('note');
      ctx.embedder.fail = () => 'limit';
      const waits: number[] = [];
      for (let i = 0; i < 8; i += 1) {
        const next = (await ctx.run())!;
        waits.push((next - ctx.now()) / MINUTE);
        expect(await ctx.hasWork()).toBe(false);
        ctx.advance(next - ctx.now());
      }
      expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
      expect(ctx.logs[0]).toEqual({ stage: 'embed', error: 'limit', count: 1 });
      ctx.embedder.fail = () => null;
      expect(await ctx.run()).toBeNull();
      expect(ctx.state()).toMatchObject({ failures: 0, retryAt: 0 });
    }));

    test('待ち時間の間は変換せず、古い行の削除とhashの直しだけを行う', run(async (ctx) => {
      const tagged = await ctx.save('tagged');
      const removed = await ctx.save('removed');
      await ctx.run();
      ctx.embedder.fail = () => 'capacity';
      await ctx.save('waiting');
      const retryAt = await ctx.run();
      const calls = ctx.embedder.calls.length;
      await ctx.service.updateAsync('project', tagged.id, { tags: ['new'] });
      await ctx.service.forgetAsync('project', removed.id);
      ctx.advance(5 * SECOND);
      expect(await ctx.run()).toBe(retryAt);
      expect(ctx.embedder.calls).toHaveLength(calls);
      expect(await ctx.embedded()).toEqual(['tagged']);
      expect(await ctx.count()).toBe(1);
    }));

    test('入力エラーの1件だけを24時間飛ばし、ほかを保存する', run(async (ctx) => {
      await ctx.save('good-a');
      const bad = await ctx.save('bad');
      await ctx.save('good-b');
      ctx.embedder.fail = (texts) => texts.some((text) => text.startsWith('bad')) ? 'input' : null;
      expect(await ctx.run()).toBe(ctx.now() + DAY);
      expect(await ctx.embedded()).toEqual(['good-a', 'good-b']);
      expect(await ctx.hasWork()).toBe(false);
      expect(ctx.state()).toMatchObject({ failures: 0 });

      // 内容が変われば、すぐにやり直す。
      await ctx.service.updateAsync('project', bad.id, { body: 'fixed' });
      expect(await ctx.hasWork()).toBe(true);
      expect(await ctx.run()).toBe(ctx.now() + DAY);

      // 変わらなくても、24時間たてばやり直す。
      ctx.embedder.fail = () => null;
      ctx.advance(DAY);
      expect(await ctx.run()).toBeNull();
      expect(await ctx.embedded()).toEqual(['bad', 'good-a', 'good-b']);
      expect(ctx.state()!.skipped).toEqual({});
    }));

    test('1件ずつのやり直しで全件が入力エラーなら、飛ばさずに待つ', run(async (ctx) => {
      for (const name of ['a', 'b', 'c']) await ctx.save(name);
      ctx.embedder.fail = () => 'response';
      expect(await ctx.run()).toBe(ctx.now() + MINUTE);
      expect(ctx.state()).toMatchObject({ failures: 1, skipped: {} });
      expect(ctx.embedder.calls.map((texts) => texts.length)).toEqual([3, 1, 1, 1]);
    }));

    test('やり直しの途中で全体の失敗になったら、済んだ分を保存して待つ', run(async (ctx) => {
      for (const name of ['a', 'b', 'c']) await ctx.save(name);
      ctx.embedder.fail = (texts) => texts.length > 1 ? 'input' : ctx.embedder.calls.length > 2 ? 'timeout' : null;
      expect(await ctx.run()).toBe(ctx.now() + MINUTE);
      expect(await ctx.count()).toBe(1);
      expect(ctx.embedder.calls).toHaveLength(3);
    }));

    test('読めない記憶と、hashの合わない本文を飛ばし、ほかを保存する', run(async (ctx) => {
      const missing = await ctx.save('missing');
      const broken = await ctx.save('broken');
      await ctx.save('good');
      const keyOf = async (memory: Memory) => (await ctx.index.query<{ file_path: string }>('SELECT file_path FROM memories WHERE id = ?', [memory.id]))[0]!.file_path;
      await ctx.markdown.remove(await keyOf(missing));
      await ctx.markdown.write(await keyOf(broken), 'broken');
      expect(await ctx.run()).toBe(ctx.now() + DAY);
      expect(await ctx.embedded()).toEqual(['good']);
      expect(ctx.logs).toEqual([{ stage: 'read', error: 'unreadable', count: 2 }]);
    }));

    test('本文を読むときの一時的な障害では飛ばさず、読み取りをすぐ止めて待ち、復旧したら作る', run(async (ctx) => {
      for (let i = 0; i < 15; i += 1) await ctx.save(`note-${i}`);
      while (await ctx.run() !== null) { /* 全件を作る */ }
      for (let i = 0; i < 10; i += 1) await ctx.service.updateAsync('project', `note-${i}`, { tags: ['changed'] });
      for (let i = 0; i < 10; i += 1) await ctx.save(`new-${i}`);
      const calls = ctx.embedder.calls.length;
      ctx.reads.count = 0;
      ctx.reads.fails = () => true;
      expect(await ctx.run()).toBe(ctx.now() + MINUTE);
      expect(ctx.reads.count).toBe(3);
      expect(ctx.state()!.skipped).toEqual({});
      expect(ctx.logs).toEqual([{ stage: 'read', error: 'failed', count: 3 }]);
      expect(await ctx.hasWork()).toBe(false);
      // 待ち時間中の書き込みでalarmが動いても、待ち時間を延ばさない。
      expect(await ctx.run()).toBe(ctx.now() + MINUTE);
      ctx.advance(MINUTE);
      expect(await ctx.run()).toBe(ctx.now() + 2 * MINUTE);
      expect(ctx.embedder.calls).toHaveLength(calls);
      ctx.reads.fails = () => false;
      ctx.advance(2 * MINUTE);
      while (await ctx.run() !== null) { /* 残りを作る */ }
      expect(await ctx.embedded()).toHaveLength(25);
    }));

    test('1件だけ読み取りが失敗し続けても、ほかの記憶を作る', run(async (ctx) => {
      for (let i = 0; i < 12; i += 1) await ctx.save(`note-${i}`);
      ctx.reads.fails = (key) => key.includes('/note-11/');
      for (let i = 0; i < 3; i += 1) ctx.advance((await ctx.run())! - ctx.now());
      expect(await ctx.embedded()).toHaveLength(11);
    }));

    test('変換中に更新された記憶のベクトルを保存せず、次に作り直す', run(async (ctx) => {
      const memory = await ctx.save('note');
      ctx.embedder.during = async () => {
        ctx.embedder.during = async () => {};
        await ctx.service.updateAsync('project', memory.id, { body: 'changed meanwhile' });
      };
      expect(await ctx.run()).toBe(ctx.now() + 5 * SECOND);
      expect(await ctx.count()).toBe(0);
      expect(await ctx.run()).toBeNull();
      expect(ctx.embedder.calls[1]).toEqual(['note\nordinary\nchanged meanwhile']);
    }));
  });
}
