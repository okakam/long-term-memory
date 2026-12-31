import { env } from 'cloudflare:workers';
import { describe, expect, test, vi } from 'vitest';

import { EMBEDDING_MODEL_ID, EmbeddingError } from '@/lib/search/embedder';

import { createEmbedder, WorkersAiEmbedder } from '../src/search/workers-ai-embedder';

const vector = (first: number) => [first, ...Array<number>(1023).fill(0)];
const failure = (run: () => Promise<unknown>, texts = ['a'], timeoutMs = 1000) =>
  new WorkersAiEmbedder({ run } as never).embed(texts, { timeoutMs }).then(() => null, (error: unknown) => error as EmbeddingError);

describe('WorkersAiEmbedder', () => {
  test('modelと入力を渡し、正規化したベクトルを返す', async () => {
    const run = vi.fn(async () => ({ shape: [2, 1024], data: [vector(2), vector(5)] }));
    const embedder = new WorkersAiEmbedder({ run } as never);
    const result = await embedder.embed(['a', 'b'], { timeoutMs: 1000 });
    expect(embedder.model).toBe(EMBEDDING_MODEL_ID);
    expect(run).toHaveBeenCalledWith('@cf/baai/bge-m3', { text: ['a', 'b'] });
    expect(result.map((item) => item[0])).toEqual([1, 1]);
  });

  test.each([
    ['3006: Request is too large', 'input'], ['5004: x', 'input'], ['3003: x', 'input'], ['9999: x', 'input'],
    ['3036: x', 'limit'], ['3040: x', 'capacity'], ['3007: x', 'timeout'], ['3008: x', 'timeout'],
    ['5007: x', 'service'], ['3023: x', 'service'], ['5028: x', 'service'], ['fetch failed', 'service'],
  ])('%s を %s に分類し、元の文を残さない', async (message, reason) => {
    const error = await failure(async () => { throw new Error(message); });
    expect(error).toBeInstanceOf(EmbeddingError);
    expect(error).toMatchObject({ reason, message: reason });
    expect(error!.cause).toBeUndefined();
  });

  test('時間切れをtimeoutにし、遅れて届いた失敗を未処理のままにしない', async () => {
    let reject!: (error: Error) => void;
    const error = await failure(() => new Promise((_resolve, fail) => { reject = fail; }), ['a'], 10);
    expect(error).toMatchObject({ reason: 'timeout' });
    reject(new Error('3040: late'));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  test.each([
    ['件数', { data: [vector(1)] }],
    ['次元', { data: [vector(1), [1, 0]] }],
    ['有限でない値', { data: [vector(1), vector(Number.NaN)] }],
    ['長さ0', { data: [vector(1), vector(0)] }],
    ['形', {}],
  ])('%sが違う応答をresponseにする', async (_label, response) => {
    expect(await failure(async () => response, ['a', 'b'])).toMatchObject({ reason: 'response' });
  });

  test('AI bindingがなければembedderを作らない', () => {
    expect(env.AI).toBeUndefined();
    expect(createEmbedder({})).toBeNull();
    expect(createEmbedder({ AI: { run: async () => ({}) } as never })).toBeInstanceOf(WorkersAiEmbedder);
  });
});
