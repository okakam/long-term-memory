import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, test } from 'vitest';

import { DoDocumentGateway } from '../src/storage/do-document-gateway';

let counter = 0;

function withGateway(fn: (gateway: DoDocumentGateway) => Promise<void>): Promise<void> {
  const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(`gateway-${counter++}`));
  return runInDurableObject(stub, (_instance, state) => fn(new DoDocumentGateway(state.storage)));
}

describe('DoDocumentGateway', () => {
  test('存在しない文書はexists=falseで、setしたものを読み戻せる', () => withGateway(async (gateway) => {
    const missing = await gateway.get('projects/demo');
    expect(missing).toMatchObject({ id: 'demo', path: 'projects/demo', exists: false });
    expect(missing.data()).toBeUndefined();
    await gateway.set('projects/demo', { project_id: 'demo', revision: 1, tags: ['a', 'b'], nested: { k: 'v' } });
    const found = await gateway.get('projects/demo');
    expect(found.exists).toBe(true);
    expect(found.data()).toEqual({ project_id: 'demo', revision: 1, tags: ['a', 'b'], nested: { k: 'v' } });
  }));

  test('mergeは最上位fieldを置き換え、merge無しは文書全体を置き換える。undefinedは保存しない', () => withGateway(async (gateway) => {
    await gateway.set('projects/demo', { a: 1, b: { x: 1 } });
    await gateway.set('projects/demo', { b: { y: 2 }, c: undefined }, true);
    expect((await gateway.get('projects/demo')).data()).toEqual({ a: 1, b: { y: 2 } });
    await gateway.set('projects/demo', { only: true });
    expect((await gateway.get('projects/demo')).data()).toEqual({ only: true });
  }));

  test('updateは存在しない文書で失敗し、存在すればmergeする', () => withGateway(async (gateway) => {
    await expect(gateway.update('projects/demo', { a: 1 })).rejects.toThrow('missing document');
    await gateway.set('projects/demo', { a: 1 });
    await gateway.update('projects/demo', { b: 2 });
    expect((await gateway.get('projects/demo')).data()).toEqual({ a: 1, b: 2 });
  }));

  test('listは直下の文書だけをpath順で返し、deleteで消える', () => withGateway(async (gateway) => {
    await gateway.set('projects/demo/memories/m2', { id: 'm2' });
    await gateway.set('projects/demo/memories/m1', { id: 'm1' });
    await gateway.set('projects/demo/memories/m1/revisions/r1', { id: 'r1' });
    await gateway.set('projects/other/memories/m3', { id: 'm3' });
    expect((await gateway.list('projects/demo/memories')).map((doc) => doc.id)).toEqual(['m1', 'm2']);
    await gateway.delete('projects/demo/memories/m1');
    expect((await gateway.list('projects/demo/memories')).map((doc) => doc.id)).toEqual(['m2']);
  }));

  test('runTransactionの例外で、その中の書き込みをすべて戻す', () => withGateway(async (gateway) => {
    await gateway.set('projects/demo', { revision: 1 });
    await expect(gateway.runTransaction(async (tx) => {
      const current = await tx.get('projects/demo');
      await tx.set('projects/demo', { revision: Number(current.data()!.revision) + 1 });
      await tx.set('projects/demo/memories/m1', { id: 'm1' });
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect((await gateway.get('projects/demo')).data()).toEqual({ revision: 1 });
    expect((await gateway.get('projects/demo/memories/m1')).exists).toBe(false);
  }));

  test('runTransactionは戻り値を返して確定し、入れ子は拒否する', () => withGateway(async (gateway) => {
    const result = await gateway.runTransaction(async (tx) => {
      await tx.set('projects/demo', { revision: 1 });
      await expect(gateway.runTransaction(async () => 'inner')).rejects.toThrow('nested transaction');
      return 'done';
    });
    expect(result).toBe('done');
    expect((await gateway.get('projects/demo')).exists).toBe(true);
  }));

  test('同時に開いた別々のrunTransactionは入れ子として拒否せず、順に確定する', () => withGateway(async (gateway) => {
    const increment = () => gateway.runTransaction(async (tx) => {
      const current = (await tx.get('projects/demo')).data()?.count as number | undefined;
      await Promise.resolve();
      await tx.set('projects/demo', { count: (current ?? 0) + 1 });
    });
    await Promise.all([increment(), increment(), increment()]);
    expect((await gateway.get('projects/demo')).data()).toEqual({ count: 3 });
  }));

  test('Firestoreと同じpath規則とnested arrayの禁止を守る', () => withGateway(async (gateway) => {
    await expect(gateway.get('projects')).rejects.toThrow('must point to a document');
    await expect(gateway.list('projects/demo')).rejects.toThrow('must point to a collection');
    await expect(gateway.set('projects/__shared__', { a: 1 })).rejects.toThrow('reserved');
    await expect(gateway.set('projects/demo', { a: [[1]] })).rejects.toThrow('Nested arrays');
    await expect(gateway.get('projects//x/y')).rejects.toThrow('empty path segment');
  }));

  test('data()の戻り値を書き換えても保存値は変わらない', () => withGateway(async (gateway) => {
    await gateway.set('projects/demo', { tags: ['a'] });
    const data = (await gateway.get('projects/demo')).data()!;
    (data.tags as string[]).push('mutated');
    expect((await gateway.get('projects/demo')).data()).toEqual({ tags: ['a'] });
  }));
});
