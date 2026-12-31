import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Embedder } from '@/lib/search/embedder';

import { FakeEmbedder } from '../../tests/contracts/embedding-indexer.contract';
import type { PortMethod } from '../src/memory/methods';
import type { ProjectStore } from '../src/project-store';

const SECOND = 1_000;
const HOUR = 60 * 60 * SECOND;

let counter = 0;
async function openProject(embedder: Embedder | null = new FakeEmbedder()) {
  const projectId = `alarm-e2e-${counter++}`;
  const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId));
  const inside = <T>(fn: (instance: ProjectStore, state: DurableObjectState) => T | Promise<T>) => runInDurableObject(stub, fn);
  await stub.ensureProject(projectId, 'owner-uid');
  await inside((instance) => { instance.embedder = embedder; });
  return {
    stub, inside,
    embedder: embedder as FakeEmbedder,
    call: (method: PortMethod, ...args: unknown[]) => stub.invoke(projectId, method, [projectId, ...args], { grantsSharedWrite: false }),
    mutate: (request: Record<string, unknown>) =>
      stub.invoke(projectId, 'applyMutationAsync', [{ project_id: projectId, ...request }], { grantsSharedWrite: false }),
    save: (name: string) =>
      stub.invoke(projectId, 'saveAsync', [projectId, { name, description: 'ordinary', type: 'project', body: `body of ${name}` }], { grantsSharedWrite: false }),
    destroy: () => stub.destroy(projectId, '2026-12-20T00:00:00.000Z'),
    alarm: () => inside((_instance, state) => state.storage.getAlarm()),
    setAlarm: (at: number) => inside((_instance, state) => state.storage.setAlarm(at)),
    clearAlarm: () => inside((_instance, state) => state.storage.deleteAlarm()),
    vectors: () => inside((_instance, state) => state.storage.sql.exec('SELECT COUNT(*) AS count FROM memory_embeddings').one().count),
  };
}

function expectSoon(at: number | null): void {
  expect(at).not.toBeNull();
  expect(at! - Date.now()).toBeGreaterThan(0);
  expect(at! - Date.now()).toBeLessThanOrEqual(5 * SECOND);
}

describe('ProjectStoreのalarm', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('保存すると5秒以内のalarmが予約され、alarmのあと意味検索で見つかる', async () => {
    const project = await openProject();
    await project.save('note');
    expectSoon(await project.alarm());
    expect(await runDurableObjectAlarm(project.stub)).toBe(true);
    expect(await project.alarm()).toBeNull();
    const queryVector = { model: project.embedder.model, vector: Float32Array.of(1, 0) };
    const found = await project.call('searchAssociative', 'unrelatedword', { queryVector }) as Array<{ name: string }>;
    expect(found.map(({ name }) => name)).toEqual(['note']);
    expect(await project.call('searchAssociative', 'unrelatedword')).toEqual([]);
  });

  it('projectを削除すると、予約したalarmも消える', async () => {
    const project = await openProject();
    await project.save('note');
    expectSoon(await project.alarm());
    await project.destroy();
    expect(await project.alarm()).toBeNull();
    expect(await project.vectors()).toBe(0);
  });

  it('更新・削除・link・reindex・applyMutationAsyncでも予約し、読み取りだけでは予約しない', async () => {
    const project = await openProject(null);
    await project.save('first');
    await project.save('second');
    const writes: Array<() => Promise<unknown>> = [
      () => project.call('updateAsync', 'first', { body: 'changed' }),
      () => project.call('linkMemoriesAsync', 'first', 'second'),
      () => project.call('reindex'),
      () => project.mutate({
        operation_id: 'sample', expected_hashes: {}, reason_code: 'confirmed', now: '2026-12-31T00:00:00.000Z',
        action: { type: 'create', input: { name: 'third', description: 'ordinary', type: 'project', body: 'body' } },
      }),
      () => project.call('forgetAsync', 'second', 'test'),
    ];
    for (const write of writes) {
      await project.clearAlarm();
      await write();
      expectSoon(await project.alarm());
    }
    await project.clearAlarm();
    await project.call('get', 'first');
    await project.call('searchAssociative', 'changed');
    await project.call('searchSummaries', 'changed');
    expect(await project.alarm()).toBeNull();
  });

  it.each(['searchAssociative', 'searchSummaries'] as const)('ベクトルのない既存の記憶は、%sをきっかけに予約される', async (method) => {
    const project = await openProject();
    await project.save('note');
    await project.clearAlarm();
    await project.call(method, 'note');
    expectSoon(await project.alarm());
  });

  it.each([
    ['飛ばしている記憶だけ', 'input'],
    ['待ち時間中', 'limit'],
  ] as const)('%sなら、検索では予約を早めない', async (_label, reason) => {
    const project = await openProject();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    project.embedder.fail = () => reason;
    await project.save('note');
    await runDurableObjectAlarm(project.stub);
    const planned = await project.alarm();
    expect(planned! - Date.now()).toBeGreaterThan(50 * SECOND);
    await project.call('searchAssociative', 'note');
    expect(await project.alarm()).toBe(planned);
  });

  it('待ち時間の予約があっても、書き込みで5秒後へ早まる', async () => {
    const project = await openProject();
    await project.setAlarm(Date.now() + HOUR);
    await project.save('note');
    expectSoon(await project.alarm());
  });

  it('早い予約は遅らせない', async () => {
    const project = await openProject();
    const at = Date.now() + 3 * SECOND;
    await project.setAlarm(at);
    await project.save('note');
    expect(await project.alarm()).toBe(at);
  });

  it('setAlarmが失敗しても保存は成功する', async () => {
    const project = await openProject();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await project.inside((_instance, state) => {
      vi.spyOn(state.storage, 'setAlarm').mockRejectedValue(new RangeError('secret detail'));
    });
    expect(await project.save('note')).toMatchObject({ name: 'note' });
    expect(log.mock.calls).toEqual([['embedding: schedule failed', { error: 'RangeError' }]]);
  });

  it('alarmの中で例外が起きても投げず、1時間後に予約する', async () => {
    const project = await openProject();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await project.save('note');
    await project.inside((_instance, state) => { state.storage.sql.exec('DROP TABLE memory_embeddings'); });
    await runDurableObjectAlarm(project.stub);
    const at = await project.alarm();
    expect(at! - Date.now()).toBeGreaterThan(HOUR - 30 * SECOND);
    expect(at! - Date.now()).toBeLessThanOrEqual(HOUR);
    expect(log.mock.calls).toEqual([['embedding: alarm failed', { error: 'Error' }]]);
  });

  it('embedderを外したあとも、消した記憶の行が消える', async () => {
    const project = await openProject();
    await project.save('note');
    await runDurableObjectAlarm(project.stub);
    expect(await project.vectors()).toBe(1);
    await project.inside((instance) => { instance.embedder = null; });
    await project.call('forgetAsync', 'note', 'test');
    await runDurableObjectAlarm(project.stub);
    expect(await project.vectors()).toBe(0);
    expect(await project.alarm()).toBeNull();
  });

  it('projectに結び付いていないDOのalarmは何もしない', async () => {
    const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(`alarm-e2e-${counter++}`));
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(Date.now() + HOUR));
    await runDurableObjectAlarm(stub);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
  });
});
