import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import { AuthorizationError } from '@/lib/auth/access-core';
import { CurationService } from '@/lib/curation/service';
import { CloudMemoryService } from '@/lib/memory/cloud-service';
import type { MemoryServicePort } from '@/lib/memory/port';
import { MemoryConflictError, MemoryNotFoundError, type SaveInput } from '@/lib/memory/types';
import { EmbeddingError, type Embedder } from '@/lib/search/embedder';
import { SHARED_PROJECT_ID } from '@/lib/slug';
import { FirestoreMetadataStore } from '@/lib/storage/firestore-metadata';

import type { Env } from '../src/env';
import { PORT_METHOD_ACCESS, PROJECT_ARG, projectIdFor, type PortMethod } from '../src/memory/methods';
import { DoMemoryRouter, restoreRpcError } from '../src/memory/router';
import type { ProjectStore } from '../src/project-store';
import { D1AuthStore } from '../src/storage/d1-auth-store';
import { DoDocumentGateway } from '../src/storage/do-document-gateway';
import { freshD1 } from './d1-helpers';
import { PORT_METHOD_SAMPLES, PORT_METHODS, UNKNOWN_METHOD_NAMES, rejection } from './port-samples';

let counter = 0;
// DOの状態はtest間で残るため、projectと記憶の名前をtestごとに変える。
const uniqueId = (base: string) => `router-${base}-${counter++}`;
const memoryInput = (name: string, body = `${name}の本文`): SaveInput => ({ name, description: `${name}の説明`, type: 'project', body });
const stubFor = (projectId: string) => env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId));
type Namespace = DurableObjectNamespace<ProjectStore>;

async function setup(options: { grantsSharedWrite: boolean } = { grantsSharedWrite: true }, namespace?: Namespace) {
  const authStore = new D1AuthStore(await freshD1());
  const routerEnv = namespace ? ({ PROJECT_STORE: namespace } as unknown as Env) : env;
  return { authStore, router: new DoMemoryRouter(routerEnv, authStore, options) };
}

/** 本物のDOへ転送しつつ、`idFromName`へ渡ったproject IDを記録する。 */
function recordingNamespace(names: string[]): Namespace {
  return {
    idFromName: (name: string) => {
      names.push(name);
      return env.PROJECT_STORE.idFromName(name);
    },
    get: (id: DurableObjectId) => env.PROJECT_STORE.get(id),
  } as unknown as Namespace;
}

/** DOの代わりに、呼び出しを記録してstubの応答を返す。 */
function fakeNamespace(stub: Record<string, (...args: unknown[]) => Promise<unknown>>, names: string[] = []): Namespace {
  return {
    idFromName: (name: string) => {
      names.push(name);
      return { name };
    },
    get: () => stub,
  } as unknown as Namespace;
}

function callRouter(router: DoMemoryRouter, method: PortMethod, args: unknown[]): Promise<unknown> {
  const fn = router[method] as (...input: unknown[]) => unknown;
  return Promise.resolve().then(() => fn.apply(router, args));
}

async function projectRecordInDo(projectId: string) {
  return runInDurableObject(stubFor(projectId), (_instance, state) =>
    new FirestoreMetadataStore(new DoDocumentGateway(state.storage)).getProject(projectId));
}

/** DO内の検索indexだけを空にする(metadataとR2の本文は残す)。 */
async function wipeIndex(projectId: string): Promise<void> {
  await runInDurableObject(stubFor(projectId), (_instance, state) => {
    for (const table of ['memories_fts', 'entity_edges', 'entity_aliases', 'memory_entities', 'entities', 'supersedes', 'links', 'tags', 'memories']) {
      state.storage.sql.exec(`DELETE FROM ${table}`);
    }
  });
}

const WRITE_METHODS = PORT_METHODS.filter((method) => PORT_METHOD_ACCESS[method] === 'write');
const READ_METHODS = PORT_METHODS.filter((method) => PORT_METHOD_ACCESS[method] === 'read');

describe('PROJECT_ARG', () => {
  it('全PortMethodを型と実行の両方で持つ', () => {
    expectTypeOf<PortMethod>().toEqualTypeOf<Exclude<keyof MemoryServicePort, 'maintenanceStore' | 'curationStore' | 'listProjects'>>();
    expectTypeOf<keyof typeof PROJECT_ARG>().toEqualTypeOf<PortMethod>();
    expectTypeOf<keyof typeof PORT_METHOD_ACCESS>().toEqualTypeOf<PortMethod>();
    expect(Object.keys(PROJECT_ARG).sort()).toEqual(PORT_METHODS);
    expect(Object.keys(PORT_METHOD_ACCESS).sort()).toEqual(PORT_METHODS);
    for (const method of PORT_METHODS) {
      // DOの`CloudMemoryService`とrouterの両方が同名のmethodを持つ。
      expect(typeof CloudMemoryService.prototype[method], method).toBe('function');
      expect(typeof DoMemoryRouter.prototype[method], method).toBe('function');
    }
  });

  it('各methodの引数からproject IDを取り出す。applyMutationAsyncはargs[0].project_id', () => {
    for (const method of PORT_METHODS) expect(projectIdFor(method, PORT_METHOD_SAMPLES[method]('alpha')), method).toBe('alpha');
    expect(projectIdFor('applyMutationAsync', [{ project_id: 'beta' }])).toBe('beta');
    expect(() => projectIdFor('applyMutationAsync', ['beta'])).toThrow(/invalid project_id/);
    expect(() => projectIdFor('get', ['../escape', 'name'])).toThrow(/invalid project_id/);
  });

  it('書き込み系methodを明示した一覧で持つ', () => {
    expect(WRITE_METHODS).toEqual(['applyMutationAsync', 'forgetAsync', 'linkMemoriesAsync', 'reindex', 'saveAsync', 'updateAsync']);
  });

  it.each(UNKNOWN_METHOD_NAMES)('表にない%sを拒否する', (name) => {
    expect(() => projectIdFor(name as PortMethod, ['alpha'])).toThrow(`unsupported memory method: ${name}`);
  });
});

describe('DoMemoryRouter', () => {
  it('各PortMethodを、引数のprojectのDOの同名methodへ転送する', async () => {
    const calls: unknown[][] = [];
    const names: string[] = [];
    const { authStore, router } = await setup({ grantsSharedWrite: true }, fakeNamespace({
      invoke: async (...args) => { calls.push(args); return 'forwarded'; },
    }, names));
    const alpha = uniqueId('alpha');
    await authStore.createProject(alpha, 'owner-uid');
    for (const method of PORT_METHODS) {
      const args = PORT_METHOD_SAMPLES[method](alpha);
      expect(await callRouter(router, method, args), method).toBe('forwarded');
      expect(calls.at(-1), method).toEqual([alpha, method, args, { grantsSharedWrite: true }]);
      expect(names.at(-1), method).toBe(alpha);
    }
  });

  it('projectへsaveし、get・searchAssociativeで読める', async () => {
    const { authStore, router } = await setup();
    const alpha = uniqueId('alpha');
    await authStore.createProject(alpha, 'owner-uid');
    const saved = await router.saveAsync(alpha, memoryInput('deploy-steps', '長期記憶サービスの本番デプロイ'));
    expect(saved.name).toBe('deploy-steps');
    expect((await router.get(alpha, 'deploy-steps')).body).toContain('長期記憶サービスの本番デプロイ');
    expect((await router.get(alpha, saved.id)).name).toBe('deploy-steps');
    expect((await router.searchAssociative(alpha, '長期記憶')).map((result) => result.name)).toEqual(['deploy-steps']);
    expect(await router.searchAssociative(alpha, '関係のない内容')).toEqual([]);
  });

  it('削除前のD1の行を持つrouterからの書き込みを拒否し、作り直したprojectは最初の書き込みで直る', async () => {
    const { authStore, router } = await setup();
    const alpha = uniqueId('alpha');
    const created = '2026-12-20T00:00:00.000Z';
    await authStore.createProject(alpha, 'owner-uid', created);
    await router.saveAsync(alpha, memoryInput('before'));
    await stubFor(alpha).destroy(alpha, created);
    await authStore.deleteProject(alpha, created);

    await expect(router.saveAsync(alpha, memoryInput('late'))).rejects.toBeInstanceOf(AuthorizationError);
    expect((await env.MARKDOWN.list({ prefix: `${alpha}/` })).objects).toEqual([]);

    await authStore.createProject(alpha, 'another-owner', '2026-12-21T00:00:00.000Z');
    const next = new DoMemoryRouter(env, authStore, { grantsSharedWrite: false });
    await next.saveAsync(alpha, memoryInput('after'));
    expect((await next.listSummaries(alpha)).map(({ name }) => name)).toEqual(['after']);
    expect(await projectRecordInDo(alpha)).toMatchObject({ owner_user_id: 'another-owner' });
  });

  it('D1にprojectがあってDOが空なら、saveがensureProjectを経て成功する', async () => {
    const { authStore, router } = await setup();
    const alpha = uniqueId('alpha');
    await authStore.createProject(alpha, 'd1-owner');
    expect(await projectRecordInDo(alpha)).toBeNull();

    await router.saveAsync(alpha, memoryInput('first-note'));

    expect(await projectRecordInDo(alpha)).toMatchObject({ project_id: alpha, owner_user_id: 'd1-owner' });
    expect((await router.get(alpha, 'first-note')).name).toBe('first-note');
  });

  it('project not foundの再試行は1回だけ行う', async () => {
    const invoke: unknown[][] = [];
    const ensure: unknown[][] = [];
    const { authStore, router } = await setup({ grantsSharedWrite: true }, fakeNamespace({
      invoke: async (...args) => {
        invoke.push(args);
        throw new Error(`project not found: ${String(args[0])}`);
      },
      ensureProject: async (...args) => { ensure.push(args); },
    }));
    const alpha = uniqueId('alpha');
    await authStore.createProject(alpha, 'd1-owner');

    const error = await rejection(router.saveAsync(alpha, memoryInput('never-saved')));

    expect(error?.message).toBe(`project not found: ${alpha}`);
    expect(invoke).toHaveLength(2);
    expect(ensure).toEqual([[alpha, 'd1-owner', expect.any(String)]]);
  });

  it('project not found以外の失敗ではensureProjectも再試行もしない', async () => {
    let invoked = 0;
    let ensured = 0;
    const { authStore, router } = await setup({ grantsSharedWrite: true }, fakeNamespace({
      invoke: async () => { invoked += 1; throw new Error('boom'); },
      ensureProject: async () => { ensured += 1; },
    }));
    const alpha = uniqueId('alpha');
    await authStore.createProject(alpha, 'd1-owner');
    expect((await rejection(router.saveAsync(alpha, memoryInput('boom-note'))))?.message).toBe('boom');
    expect([invoked, ensured]).toEqual([1, 0]);
  });

  it('D1にないprojectはDOを作らずにAuthorizationErrorで拒否する', async () => {
    const names: string[] = [];
    const { router } = await setup({ grantsSharedWrite: true }, recordingNamespace(names));
    const ghost = uniqueId('ghost');
    const attempts: Array<() => Promise<unknown>> = [
      () => router.saveAsync(ghost, memoryInput('ghost-note')),
      () => router.get(ghost, 'ghost-note'),
      () => router.reindex(ghost),
      () => router.maintenanceStore.getSettings(ghost),
    ];
    for (const attempt of attempts) {
      const error = await rejection(Promise.resolve().then(attempt));
      expect(error).toBeInstanceOf(AuthorizationError);
    }
    expect(names).toEqual([]);
    expect((await env.MARKDOWN.list({ prefix: `${ghost}/` })).objects).toEqual([]);
  });

  it('listProjectsはD1の全projectと__shared__を、各DOの件数つきで返す', async () => {
    const { authStore, router } = await setup();
    const alpha = uniqueId('alpha');
    const beta = uniqueId('beta');
    await authStore.createProject(alpha, 'owner-uid');
    await authStore.createProject(beta, 'owner-uid');
    await router.saveAsync(alpha, memoryInput('first-note'));
    await router.saveAsync(alpha, memoryInput('second-note'));

    const projects = await router.listProjects();

    expect(projects.map((project) => project.id).sort()).toEqual([alpha, beta, SHARED_PROJECT_ID].sort());
    expect(projects.find((project) => project.id === alpha)).toEqual({ id: alpha, count: 2, updated_at: expect.any(String), shared: false });
    expect(projects.find((project) => project.id === beta)).toEqual({ id: beta, count: 0, updated_at: null, shared: false });
    expect(projects.find((project) => project.id === SHARED_PROJECT_ID)?.shared).toBe(true);
    // CloudMemoryService.listProjectsと同じく、updated_atの新しい順に並べ、記憶のないprojectは後ろへ置く。
    expect(projects.findIndex((project) => project.id === alpha)).toBeLessThan(projects.findIndex((project) => project.id === beta));
  });

  it('listProjects({ only }) は指定したprojectのDOだけを呼ぶ', async () => {
    const names: string[] = [];
    const { authStore, router } = await setup({ grantsSharedWrite: true }, recordingNamespace(names));
    const alpha = uniqueId('alpha');
    const beta = uniqueId('beta');
    await authStore.createProject(alpha, 'owner-uid');
    await authStore.createProject(beta, 'owner-uid');
    const listQuery = vi.spyOn(authStore, 'rawQuery');

    const result = await router.listProjects({ only: [alpha, alpha] });

    expect(result).toEqual([{ id: alpha, count: 0, updated_at: null, shared: false }]);
    expect(names).toEqual([alpha]);
    expect(listQuery).not.toHaveBeenCalled();
  });

  it('readKgGraph・countByType・searchSummaries は __shared__ でも grantsSharedWrite なしで読める', async () => {
    // DOの状態はtest間で残るため、他のtestが__shared__へ書いた索引を空にしてから読む。
    await wipeIndex(SHARED_PROJECT_ID);
    const { router } = await setup({ grantsSharedWrite: false });

    expect((await router.readKgGraph(SHARED_PROJECT_ID)).memories).toEqual([]);
    expect((await router.countByType(SHARED_PROJECT_ID)).project).toBe(0);
    expect(await router.searchSummaries(SHARED_PROJECT_ID, 'x', { limit: 5 })).toEqual([]);
  });

  it('引数なしのreindexはD1の全projectと__shared__のDOを作り直し、projectをまたいで混ざらない', async () => {
    const { authStore, router } = await setup();
    const alpha = uniqueId('alpha');
    const beta = uniqueId('beta');
    const sharedName = uniqueId('shared-note');
    await authStore.createProject(alpha, 'owner-uid');
    await authStore.createProject(beta, 'owner-uid');
    await router.saveAsync(alpha, memoryInput('alpha-note', 'alphaの長期記憶'));
    await router.saveAsync(beta, memoryInput('beta-note', 'betaの長期記憶'));
    await router.saveAsync(SHARED_PROJECT_ID, memoryInput(sharedName, '共有の長期記憶'));
    for (const projectId of [alpha, beta, SHARED_PROJECT_ID]) await wipeIndex(projectId);
    expect(await router.listSummaries(alpha)).toEqual([]);
    expect(await router.listSummaries(beta)).toEqual([]);

    await router.reindex();

    expect((await router.listSummaries(alpha)).map((summary) => summary.name)).toEqual(['alpha-note']);
    expect((await router.listSummaries(beta)).map((summary) => summary.name)).toEqual(['beta-note']);
    expect((await router.listSummaries(SHARED_PROJECT_ID)).map((summary) => summary.name)).toContain(sharedName);
    expect((await router.searchAssociative(alpha, '長期記憶')).map((result) => result.name)).toEqual(['alpha-note']);
    expect((await router.searchAssociative(beta, '長期記憶')).map((result) => result.name)).toEqual(['beta-note']);
  });

  it('CurationServiceでprojectの記憶を__shared__へ昇格し、__shared__で読める', async () => {
    const { authStore, router } = await setup();
    const alpha = uniqueId('alpha');
    const sharedName = uniqueId('workspace-guideline');
    await authStore.createProject(alpha, 'owner-uid');
    const source = await router.saveAsync(alpha, {
      name: 'job-input-guideline', description: '再利用できる指針', type: 'reference',
      body: `Shared guidance ${sharedName}: keep workspace job inputs versioned.`,
    });
    const curation = new CurationService(router, () => new Date(Date.now() + 60_000).toISOString());
    const page = await curation.sourceSnapshot({ project_id: alpha, window: { mode: 'schedule', dry_run: false } });
    const item = page.memories.find((candidate) => candidate.memory.id === source.id);
    expect(item).toBeDefined();

    const result = await curation.applyProposal({
      operation_id: 'model-generated-id',
      run_id: page.run_id,
      page_index: page.page_index,
      confidence: 0.97,
      source_refs: [{ project_id: alpha, memory_id: source.id, memory: source.name, content_hash: item!.content_hash }],
      evidence: [{ project_id: alpha, memory_id: source.id, content_hash: item!.content_hash, start: 0, end: source.body.length }],
      memory: { name: sharedName, description: '共有の指針', type: 'reference', body: source.body, tags: ['workspace'] },
      reason_code: 'generalizable',
    });

    expect(result).toMatchObject({ outcome: 'promoted', change: 'created' });
    const shared = await router.get(SHARED_PROJECT_ID, sharedName);
    expect(shared.body).toBe(source.body);
    expect(shared.source_refs).toEqual([{ project_id: alpha, memory: source.name }]);
    expect(await router.get(alpha, source.id)).toMatchObject({ status: 'active', body: source.body });
    // 実行状態(run・page)は__shared__ DOのcuration storeに置かれる。
    expect(await router.curationStore.getRun(page.run_id)).toMatchObject({ source_project_id: alpha });
  });

  it('maintenanceStoreはproject DOへ、curationStoreは__shared__ DOへ転送する', async () => {
    const names: string[] = [];
    const { authStore, router } = await setup({ grantsSharedWrite: true }, recordingNamespace(names));
    const alpha = uniqueId('alpha');
    await authStore.createProject(alpha, 'owner-uid');

    const settings = await router.maintenanceStore.getSettings(alpha);
    const saved = await router.maintenanceStore.saveSettings(alpha, { ...settings, enabled: true }, settings.version);
    expect(saved).toMatchObject({ enabled: true, version: settings.version + 1 });
    expect(await router.maintenanceStore.getSettings(alpha)).toMatchObject({ enabled: true, version: settings.version + 1 });
    expect(new Set(names)).toEqual(new Set([alpha]));

    names.length = 0;
    expect(Array.isArray(await router.curationStore.listRestoreRequests(5))).toBe(true);
    expect(names).toEqual([SHARED_PROJECT_ID]);
  });

  it('DO RPCを経由しないmaintenanceStoreのmethodは転送せずに拒否する', async () => {
    const names: string[] = [];
    const { router } = await setup({ grantsSharedWrite: true }, recordingNamespace(names));
    const store = router.maintenanceStore;
    const attempts: Array<() => Promise<unknown>> = [
      () => store.commitMutation({} as never),
      () => store.writeRevisionBody('alpha', 'memory-id', 'revision-id', 'body'),
      () => store.deleteRevisions('alpha', 'memory-id'),
    ];
    for (const attempt of attempts) {
      expect((await rejection(Promise.resolve().then(attempt)))?.message).toMatch(/is not available through the memory router/);
    }
    expect(names).toEqual([]);
  });

  describe('grantsSharedWrite=false', () => {
    it.each(WRITE_METHODS)('__shared__への%sをDOへ届けずに拒否する', async (method) => {
      const names: string[] = [];
      const { router } = await setup({ grantsSharedWrite: false }, recordingNamespace(names));
      const error = await rejection(callRouter(router, method, PORT_METHOD_SAMPLES[method](SHARED_PROJECT_ID)));
      expect(error).toBeInstanceOf(AuthorizationError);
      expect(error?.message).toBe('shared scope is read-only');
      expect(names).toEqual([]);
    });

    it.each(READ_METHODS)('__shared__からの%sは許す', async (method) => {
      const { router } = await setup({ grantsSharedWrite: false });
      const error = await rejection(callRouter(router, method, PORT_METHOD_SAMPLES[method](SHARED_PROJECT_ID)));
      // 例の引数は存在しない記憶を指すため、get・findRelatedだけはnot foundになる。
      if (method === 'get' || method === 'findRelated') expect(error).toBeInstanceOf(MemoryNotFoundError);
      else expect(error).toBeNull();
    });

    it('引数なしのreindexは__shared__を含むため拒否する', async () => {
      const names: string[] = [];
      const { router } = await setup({ grantsSharedWrite: false }, recordingNamespace(names));
      expect(await rejection(router.reindex())).toBeInstanceOf(AuthorizationError);
      expect(names).toEqual([]);
    });

    it('通常projectへの書き込みは許す', async () => {
      const { authStore, router } = await setup({ grantsSharedWrite: false });
      const alpha = uniqueId('alpha');
      await authStore.createProject(alpha, 'owner-uid');
      expect((await router.saveAsync(alpha, memoryInput('ordinary-note'))).name).toBe('ordinary-note');
    });
  });

  describe('DO RPCの例外をnameで復元する', () => {
    it('MemoryNotFoundErrorとMemoryConflictErrorをrouterの呼び出し元へ返す', async () => {
      const { authStore, router } = await setup();
      const alpha = uniqueId('alpha');
      await authStore.createProject(alpha, 'owner-uid');
      await router.saveAsync(alpha, memoryInput('existing-note'));

      const notFound = await rejection(router.get(alpha, 'missing-note'));
      expect(notFound).toBeInstanceOf(MemoryNotFoundError);
      expect(notFound).toMatchObject({ name: 'MemoryNotFoundError', message: 'memory not found: missing-note' });

      const conflict = await rejection(router.saveAsync(alpha, memoryInput('existing-note')));
      expect(conflict).toBeInstanceOf(MemoryConflictError);
      expect(conflict).toMatchObject({ name: 'MemoryConflictError', message: 'memory name already exists: existing-note' });
    });

    it('DOが投げたAuthorizationErrorをrouterの呼び出し元へ返す', async () => {
      const { router } = await setup({ grantsSharedWrite: true });
      const settings = await router.maintenanceStore.getSettings(SHARED_PROJECT_ID);
      // __shared__のmaintenance設定はDOが常に拒否する(routerは通す)。
      const error = await rejection(router.maintenanceStore.saveSettings(SHARED_PROJECT_ID, settings, settings.version));
      expect(error).toBeInstanceOf(AuthorizationError);
      expect(error).toMatchObject({ name: 'AuthorizationError', message: 'shared scope is read-only', status: 403 });
    });

    it.each([
      ['AuthorizationError', AuthorizationError, () => stubFor(SHARED_PROJECT_ID).invoke(SHARED_PROJECT_ID, 'saveAsync',
        PORT_METHOD_SAMPLES.saveAsync(SHARED_PROJECT_ID), { grantsSharedWrite: false })],
      ['MemoryNotFoundError', MemoryNotFoundError, () => stubFor(SHARED_PROJECT_ID).invoke(SHARED_PROJECT_ID, 'get',
        [SHARED_PROJECT_ID, 'missing-memory'], { grantsSharedWrite: false })],
    ] as const)('DO RPCを越えた%sを同じclassへ戻す', async (name, type, call) => {
      const raw = await rejection(call());
      expect(raw?.name).toBe(name);
      const restored = restoreRpcError(raw);
      expect(restored).toBeInstanceOf(type);
      expect(restored).toMatchObject({ name, message: raw?.message });
    });

    it('復元対象でない例外とError以外はそのまま返す', () => {
      const plain = new Error('boom');
      expect(restoreRpcError(plain)).toBe(plain);
      expect(restoreRpcError('text')).toBe('text');
      const conflict = Object.assign(new Error('memory name already exists: x'), { name: 'MemoryConflictError' });
      expect(restoreRpcError(conflict)).toBeInstanceOf(MemoryConflictError);
      expect(restoreRpcError(conflict)).toMatchObject({ message: 'memory name already exists: x' });
    });
  });
});

describe('質問のベクトル', () => {
  /** 渡された入力と時間切れを記録し、`(1, 0)`を返すembedder。 */
  function recordingEmbedder(fail?: () => Error) {
    const calls: Array<{ texts: string[]; timeoutMs: number }> = [];
    const embedder: Embedder = {
      model: 'fake#1',
      embed: async (texts, { timeoutMs }) => {
        calls.push({ texts, timeoutMs });
        if (fail) throw fail();
        return texts.map(() => Float32Array.of(1, 0));
      },
    };
    return { calls, embedder };
  }

  async function search(embedder: Embedder | null, projects = 1) {
    const forwarded: Array<{ method: string; options: { queryVector?: unknown } }> = [];
    const authStore = new D1AuthStore(await freshD1());
    const namespace = fakeNamespace({
      invoke: async (_id, method, args) => {
        forwarded.push({ method: method as string, options: (args as unknown[])[2] as { queryVector?: unknown } });
        return [{ name: 'lexical-hit' }];
      },
    });
    const ids = Array.from({ length: projects }, () => uniqueId('semantic'));
    for (const id of ids) await authStore.createProject(id, 'owner-uid');
    const router = new DoMemoryRouter({ PROJECT_STORE: namespace } as unknown as Env, authStore, { grantsSharedWrite: false, embedder });
    return { ids, router, forwarded };
  }

  it('同じrouterで複数projectを検索しても、変換は1回', async () => {
    const { calls, embedder } = recordingEmbedder();
    const { ids, router, forwarded } = await search(embedder, 2);
    await Promise.all([
      router.searchAssociative(ids[0]!, '質問', { limit: 3 }),
      router.searchAssociative(ids[1]!, '質問'),
      router.searchSummaries(ids[0]!, '質問', { limit: 5 }),
    ]);
    expect(calls).toHaveLength(1);
    const queryVector = { model: 'fake#1', vector: Float32Array.of(1, 0) };
    expect(forwarded.map(({ options }) => options.queryVector)).toEqual([queryVector, queryVector, queryVector]);
    await router.searchAssociative(ids[0]!, '別の質問');
    expect(calls.map(({ texts }) => texts)).toEqual([['質問'], ['別の質問']]);
  });

  it('質問は1,000文字で切り、1.5秒の時間切れを渡す', async () => {
    const { calls, embedder } = recordingEmbedder();
    const { ids, router } = await search(embedder);
    await router.searchAssociative(ids[0]!, `a${'🎉'.repeat(1200)}`);
    expect([...calls[0]!.texts[0]!]).toHaveLength(1000);
    expect(calls[0]!.timeoutMs).toBe(1500);
  });

  it.each(['---', '🎉', ''])('文字のない質問「%s」は送らない', async (query) => {
    const { calls, embedder } = recordingEmbedder();
    const { ids, router } = await search(embedder);
    expect(await router.searchAssociative(ids[0]!, query)).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it.each([
    ['EmbeddingError', () => new EmbeddingError('timeout'), 'timeout'],
    ['普通のError', () => new TypeError('秘密の質問 is invalid'), 'TypeError'],
  ])('%sで変換に失敗しても、語の検索の結果を返す', async (_label, fail, logged) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ids, router, forwarded } = await search(recordingEmbedder(fail).embedder);
    expect(await router.searchAssociative(ids[0]!, '秘密の質問')).toEqual([{ name: 'lexical-hit' }]);
    expect(forwarded[0]!.options.queryVector).toBeUndefined();
    expect(log.mock.calls).toEqual([['search: query embedding failed', { error: logged }]]);
    log.mockRestore();
  });

  it('D1にないprojectの検索では、質問を送らずに拒否する', async () => {
    const { calls, embedder } = recordingEmbedder();
    const { router } = await search(embedder);
    expect(await rejection(callRouter(router, 'searchAssociative', [uniqueId('missing'), '質問']))).toBeInstanceOf(AuthorizationError);
    expect(calls).toEqual([]);
  });

  it.each(['searchAssociative', 'searchSummaries'] as const)('%sは呼び出し側のqueryVectorを使わない', async (method) => {
    const { ids, router, forwarded } = await search(null);
    await router[method](ids[0]!, '質問', { limit: 3, queryVector: { model: 'fake#1', vector: Float32Array.of(1, 0) } });
    expect(forwarded[0]!.options).toEqual({ limit: 3 });
    expect(forwarded[0]!.options.queryVector).toBeUndefined();
  });
});
