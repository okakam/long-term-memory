import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';

import { SHARED_PROJECT_ID } from '@/lib/slug';

import { PORT_METHOD_ACCESS, type PortMethod } from '../src/memory/methods';
import { PORT_METHOD_SAMPLES, PORT_METHODS, UNKNOWN_METHOD_NAMES, rejection } from './port-samples';

let counter = 0;
const freshProject = () => {
  const projectId = `rpc-e2e-${counter++}`;
  return { projectId, stub: env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId)) };
};
const sharedStub = () => env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(SHARED_PROJECT_ID));
const NO_SHARED_WRITE = { grantsSharedWrite: false };
const input = { name: 'deploy-steps', description: 'デプロイ手順', type: 'project' as const, body: '長期記憶サービスの本番デプロイ' };

describe('ProjectStore RPC', () => {
  it('ensureProject → saveAsync → searchAssociative → get → reindexが動き、本文をR2の<project>/memories/<name>/<sha256>.mdへ置く', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid');
    await stub.ensureProject(projectId, 'owner-uid');
    const search = async (query: string) =>
      (await stub.invoke(projectId, 'searchAssociative', [projectId, query], NO_SHARED_WRITE) as Array<{ name: string }>)
        .map((result) => result.name);

    const saved = await stub.invoke(projectId, 'saveAsync', [projectId, input], NO_SHARED_WRITE) as { name: string };
    expect(saved.name).toBe('deploy-steps');

    expect(await search('長期記憶')).toEqual(['deploy-steps']);
    expect(await search('関係のない内容')).toEqual([]);

    const got = await stub.invoke(projectId, 'get', [projectId, 'deploy-steps'], NO_SHARED_WRITE) as { body: string };
    expect(got.body).toContain('長期記憶サービスの本番デプロイ');

    const listed = await env.MARKDOWN.list({ prefix: `${projectId}/memories/deploy-steps/` });
    expect(listed.objects).toHaveLength(1);
    expect(listed.objects[0].key).toMatch(new RegExp(`^${projectId}/memories/deploy-steps/[0-9a-f]{64}\\.md$`));

    await stub.invoke(projectId, 'reindex', [projectId], NO_SHARED_WRITE);
    expect(await search('長期記憶')).toEqual(['deploy-steps']);
  });

  it('最初に受け取ったproject ID以外での呼び出しを拒否する', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid');
    const error = await rejection(stub.invoke('another-project', 'searchAssociative', ['another-project', '長期記憶'], NO_SHARED_WRITE));
    expect(error?.message).toBe('project store id mismatch');
  });

  it('invokeの引数が指すprojectがDOのprojectと違えば拒否する', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid');
    const results = await Promise.all([
      rejection(stub.invoke(projectId, 'saveAsync', ['another-project', input], NO_SHARED_WRITE)),
      rejection(stub.invoke(projectId, 'applyMutationAsync', PORT_METHOD_SAMPLES.applyMutationAsync('another-project'), NO_SHARED_WRITE)),
      rejection(stub.maintenance(projectId, 'getSettings', ['another-project'])),
    ]);
    expect(results.map((result) => result?.message)).toEqual(Array(3).fill('project store id mismatch'));
    expect((await env.MARKDOWN.list({ prefix: 'another-project/' })).objects).toEqual([]);
  });

  it('同じprojectへの同時のensureProjectとsaveAsyncはどちらも成功する', async () => {
    const { projectId, stub } = freshProject();
    const concurrent = { name: 'concurrent', description: '同時実行', type: 'project' as const, body: '同時に届いた保存要求' };
    await Promise.all([stub.ensureProject(projectId, 'owner-uid'), stub.ensureProject(projectId, 'owner-uid')]);
    const results = await Promise.all([
      rejection(stub.ensureProject(projectId, 'owner-uid')),
      rejection(stub.invoke(projectId, 'saveAsync', [projectId, concurrent], NO_SHARED_WRITE)),
    ]);
    expect(results.map((result) => result?.message ?? null)).toEqual([null, null]);
  });

  it('未初期化のDOへ別々のproject IDが同時に届いたら、片方だけを受け付ける', async () => {
    const { projectId, stub } = freshProject();
    const results = await Promise.all([
      rejection(stub.ensureProject(projectId, 'owner-uid')),
      rejection(stub.ensureProject(`${projectId}-other`, 'owner-uid')),
    ]);
    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect(results.find((result) => result !== null)?.message).toBe('project store id mismatch');
  });

  it('不正なproject IDを拒否する', async () => {
    const { stub } = freshProject();
    expect((await rejection(stub.ensureProject('../escape', 'owner-uid')))?.message).toContain('invalid project_id');
  });

  it.each(UNKNOWN_METHOD_NAMES)('invokeは表にないmethod %s を拒否し、DOを束縛しない', async (name) => {
    const { projectId, stub } = freshProject();
    const error = await rejection(stub.invoke(projectId, name as PortMethod, [projectId, 'query'], NO_SHARED_WRITE));
    expect(error?.message).toBe(`unsupported memory method: ${name}`);
    // 拒否した呼び出しではproject IDを記録しないので、別のIDで初期化できる。
    expect(await rejection(stub.ensureProject(`${projectId}-later`, 'owner-uid'))).toBeNull();
  });

  it('statsは記憶の件数と最終更新時刻を返す', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid');
    expect(await stub.stats(projectId)).toEqual({ count: 0, updated_at: null });
    const saved = await stub.invoke(projectId, 'saveAsync', [projectId, input], NO_SHARED_WRITE) as { updated_at: string };
    expect(await stub.stats(projectId)).toEqual({ count: 1, updated_at: saved.updated_at });
  });
});

describe('ProjectStore __shared__の書き込みgate', () => {
  const writes = PORT_METHODS.filter((method) => PORT_METHOD_ACCESS[method] === 'write');
  const reads = PORT_METHODS.filter((method) => PORT_METHOD_ACCESS[method] === 'read');

  it.each(writes)('grantsSharedWrite=falseでは%sを拒否する', async (method) => {
    const error = await rejection(sharedStub().invoke(SHARED_PROJECT_ID, method, PORT_METHOD_SAMPLES[method](SHARED_PROJECT_ID), NO_SHARED_WRITE));
    expect(error?.name).toBe('AuthorizationError');
    expect(error?.message).toBe('shared scope is read-only');
  });

  it.each(writes)('grantsSharedWriteを省いた%sも拒否する', async (method) => {
    const call = sharedStub().invoke(SHARED_PROJECT_ID, method, PORT_METHOD_SAMPLES[method](SHARED_PROJECT_ID), {} as never);
    expect((await rejection(call))?.message).toBe('shared scope is read-only');
  });

  it.each(reads)('grantsSharedWrite=falseでも%sは許す', async (method) => {
    const error = await rejection(sharedStub().invoke(SHARED_PROJECT_ID, method, PORT_METHOD_SAMPLES[method](SHARED_PROJECT_ID), NO_SHARED_WRITE));
    // 例の引数は存在しない記憶を指すため、get・findRelatedだけはnot foundになる。
    if (method === 'get' || method === 'findRelated') expect(error?.name).toBe('MemoryNotFoundError');
    else expect(error).toBeNull();
  });

  it('grantsSharedWrite=trueなら__shared__へ書き込める', async () => {
    const name = `shared-gate-${counter++}`;
    const saved = await sharedStub().invoke(SHARED_PROJECT_ID, 'saveAsync', [SHARED_PROJECT_ID, { ...input, name }], { grantsSharedWrite: true });
    expect(saved).toMatchObject({ name });
  });

  it('__shared__のmaintenance storeは読み取りだけを許す', async () => {
    const settings = await sharedStub().maintenance(SHARED_PROJECT_ID, 'getSettings', [SHARED_PROJECT_ID]) as { version: number };
    expect(typeof settings.version).toBe('number');
    for (const [method, args] of [
      ['saveSettings', [SHARED_PROJECT_ID, settings, settings.version]],
      ['observeLinkIfAbsent', [SHARED_PROJECT_ID, 'memory-id', 'dst', '2026-12-20T00:00:00.000Z']],
      ['clearLinkObservation', [SHARED_PROJECT_ID, 'memory-id', 'dst']],
    ] as const) {
      const error = await rejection(sharedStub().maintenance(SHARED_PROJECT_ID, method, [...args]));
      expect(error?.message, method).toBe('shared scope is read-only');
    }
  });
});

describe('ProjectStore maintenance・curation', () => {
  it('maintenanceは表にないmethodとRPCで渡せないmethodを拒否する', async () => {
    const { projectId, stub } = freshProject();
    for (const name of ['commitMutation', 'writeRevisionBody', 'deleteRevisions', 'constructor', '__proto__', 'unknown']) {
      const error = await rejection(stub.maintenance(projectId, name as never, [projectId]));
      expect(error?.message, name).toBe(`unsupported maintenance method: ${name}`);
    }
  });

  it('maintenanceはproject単位の設定を読み書きする', async () => {
    const { projectId, stub } = freshProject();
    const settings = await stub.maintenance(projectId, 'getSettings', [projectId]) as { version: number; enabled: boolean };
    await stub.maintenance(projectId, 'saveSettings', [projectId, { ...settings, enabled: true }, settings.version]);
    expect(await stub.maintenance(projectId, 'getSettings', [projectId])).toMatchObject({ enabled: true, version: settings.version + 1 });
  });

  it('curationは__shared__ DOだけが受け、表にないmethodを拒否する', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid');
    expect((await rejection(stub.curation('listRestoreRequests', [5])))?.message).toBe('project store id mismatch');

    expect(Array.isArray(await sharedStub().curation('listRestoreRequests', [5]))).toBe(true);
    for (const name of ['constructor', '__proto__', 'unknown']) {
      expect((await rejection(sharedStub().curation(name as never, [])))?.message, name).toBe(`unsupported curation method: ${name}`);
    }
  });
});

describe('ProjectStore referencedContentKeys(Cronの孤立object削除)', () => {
  const r2Keys = async (prefix: string) => (await env.MARKDOWN.list({ prefix })).objects.map((object) => object.key);

  it('active(archived済みを含む)・revision・tombstoneが参照する本文keyを返す', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid');
    const settings = await stub.maintenance(projectId, 'getSettings', [projectId]) as { version: number };
    const enabled = await stub.maintenance(projectId, 'saveSettings', [projectId, { ...settings, enabled: true }, settings.version]) as { version: number };

    const saved = await stub.invoke(projectId, 'saveAsync', [projectId, { ...input, name: 'archived-note' }], NO_SHARED_WRITE) as { id: string };
    const current = await stub.invoke(projectId, 'getMaintenanceMemory', [projectId, saved.id], NO_SHARED_WRITE) as { content_hash: string };
    const archived = await stub.invoke(projectId, 'applyMutationAsync', [{
      operation_id: 'archive-1', project_id: projectId, expected_hashes: { [saved.id]: current.content_hash },
      expected_settings_version: enabled.version,
      action: { type: 'archive', memory_id: saved.id, archive_reason: 'completed' },
      reason_code: 'completed', now: '2026-12-20T00:00:00.000Z',
    }], NO_SHARED_WRITE) as { outcome: string };
    expect(archived.outcome).toBe('applied');
    const revisions = await stub.maintenance(projectId, 'listRevisions', [projectId, saved.id]) as Array<{ content_key: string }>;
    expect(revisions).toHaveLength(1);
    // archiveで本文が書き直され、R2には旧版と現行版の2つが残る。hashはIDを含み順序が決まらないので、現行のhashで選ぶ。
    const afterArchive = await stub.invoke(projectId, 'getMaintenanceMemory', [projectId, saved.id], NO_SHARED_WRITE) as { content_hash: string };
    expect(afterArchive.content_hash).not.toBe(current.content_hash);
    const archivedKey = (await r2Keys(`${projectId}/memories/archived-note/`)).find((key) => key.endsWith(`/${afterArchive.content_hash}.md`));

    await stub.invoke(projectId, 'saveAsync', [projectId, { ...input, name: 'forgotten-note' }], NO_SHARED_WRITE);
    const [forgottenKey] = await r2Keys(`${projectId}/memories/forgotten-note/`);
    await stub.invoke(projectId, 'forgetAsync', [projectId, 'forgotten-note', 'test'], NO_SHARED_WRITE);

    const referenced = await stub.referencedContentKeys(projectId);
    expect(archivedKey).toBeDefined();
    expect(forgottenKey).toBeDefined();
    expect(referenced).toEqual(expect.arrayContaining([archivedKey, revisions[0]!.content_key, forgottenKey]));
    expect(revisions[0]!.content_key.startsWith(`${projectId}/maintenance/revisions/`)).toBe(true);
    expect(referenced.every((key) => key.startsWith(`${projectId}/`))).toBe(true);
    expect(new Set(referenced).size).toBe(referenced.length);
  });

  it('未初期化のDOは空として扱わせず例外にする', async () => {
    const { projectId, stub } = freshProject();
    expect((await rejection(stub.referencedContentKeys(projectId)))?.message).toBe('project store is not initialized');
    // 例外のあとも未初期化のまま(Cronの呼び出しでDOをprojectに結び付けない)。
    expect((await rejection(stub.referencedContentKeys(projectId)))?.message).toBe('project store is not initialized');
  });

  it('別のproject IDでの呼び出しを拒否する', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid');
    expect((await rejection(stub.referencedContentKeys('another-project')))?.message).toBe('project store id mismatch');
  });
});

describe('ProjectStore destroy(projectの削除)', () => {
  const CREATED = '2026-12-20T00:00:00.000Z';
  const objects = async (projectId: string) => (await env.MARKDOWN.list({ prefix: `${projectId}/` })).objects.length;
  const save = (project: ReturnType<typeof freshProject>, name = input.name) =>
    project.stub.invoke(project.projectId, 'saveAsync', [project.projectId, { ...input, name }], NO_SHARED_WRITE);
  const existing = async () => {
    const project = freshProject();
    await project.stub.ensureProject(project.projectId, 'owner-uid', CREATED);
    await save(project);
    return project;
  };

  it('記憶・本文・棚卸し設定を消し、名前が前方一致する別projectを残す', async () => {
    const { projectId, stub } = await existing();
    const otherId = `${projectId}-bar`;
    const other = { projectId: otherId, stub: env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(otherId)) };
    await other.stub.ensureProject(otherId, 'owner-uid', CREATED);
    await save(other);
    const settings = await stub.maintenance(projectId, 'getSettings', [projectId]) as { version: number };
    await stub.maintenance(projectId, 'saveSettings', [projectId, { ...settings, enabled: true }, settings.version]);

    await stub.destroy(projectId, CREATED);

    expect(await objects(projectId)).toBe(0);
    expect(await stub.stats(projectId)).toEqual({ count: 0, updated_at: null });
    expect(await stub.invoke(projectId, 'searchSummaries', [projectId, '長期記憶'], NO_SHARED_WRITE)).toEqual([]);
    expect(await stub.maintenance(projectId, 'getSettings', [projectId])).toEqual(settings);
    expect(await objects(otherId)).toBe(1);
    expect(await other.stub.stats(otherId)).toMatchObject({ count: 1 });
  });

  it('1,000件を超える本文もすべて消す', async () => {
    const { projectId, stub } = await existing();
    await Promise.all(Array.from({ length: 1001 }, (_, index) => env.MARKDOWN.put(`${projectId}/memories/extra/${index}.md`, 'x')));
    await stub.destroy(projectId, CREATED);
    expect(await objects(projectId)).toBe(0);
  });

  it('あとから届いた書き込みを拒否し、本文を残さない', async () => {
    const project = await existing();
    const { projectId, stub } = project;
    const settings = await stub.maintenance(projectId, 'getSettings', [projectId]) as { version: number };
    await stub.destroy(projectId, CREATED);

    expect((await rejection(save(project)))?.message).toBe(`project not found: ${projectId}`);
    expect((await rejection(stub.maintenance(projectId, 'saveSettings', [projectId, settings, settings.version])))?.message)
      .toBe(`project not found: ${projectId}`);
    for (const createdAt of [CREATED, undefined]) {
      expect((await rejection(stub.ensureProject(projectId, 'owner-uid', createdAt)))?.name).toBe('AuthorizationError');
    }
    expect(await objects(projectId)).toBe(0);
  });

  it('created_atが違えば、空のprojectとして作り直せる', async () => {
    const project = await existing();
    const { projectId, stub } = project;
    await stub.destroy(projectId, CREATED);
    await stub.ensureProject(projectId, 'another-owner', '2026-12-21T00:00:00.000Z');
    await save(project, 'after-recreate');
    expect((await rejection(stub.invoke(projectId, 'get', [projectId, input.name], NO_SHARED_WRITE)))?.name).toBe('MemoryNotFoundError');
    expect(await stub.stats(projectId)).toMatchObject({ count: 1 });
    expect(await objects(projectId)).toBe(1);
  });

  it('本文を書いている途中の保存を待ってから消し、何も残さない', async () => {
    const project = freshProject();
    const { projectId, stub } = project;
    let writing = false;
    await runInDurableObject(stub, (instance) => {
      const slow = new Proxy(env.MARKDOWN, {
        get: (bucket, key) => key !== 'put' ? Reflect.get(bucket, key).bind(bucket) : async (...args: Parameters<R2Bucket['put']>) => {
          writing = true;
          await scheduler.wait(200);
          return bucket.put(...args);
        },
      });
      Object.assign(instance, { env: { ...env, MARKDOWN: slow } });
    });
    await stub.ensureProject(projectId, 'owner-uid', CREATED);

    const saving = rejection(save(project, 'racing'));
    await vi.waitFor(() => expect(writing).toBe(true));
    await stub.destroy(projectId, CREATED);
    // 先に始まった保存は、途中で壊さずに終わらせる。
    expect(await saving).toBeNull();
    expect(await objects(projectId)).toBe(0);
    expect(await stub.stats(projectId)).toEqual({ count: 0, updated_at: null });
  });

  const RECREATED = '2026-12-21T00:00:00.000Z';

  it('作り直したあとに届いた古い削除は、新しい記憶を消さない', async () => {
    const project = await existing();
    const { projectId, stub } = project;
    await stub.destroy(projectId, CREATED);
    await stub.ensureProject(projectId, 'owner-uid', RECREATED);
    await save(project, 'after-recreate');

    await stub.destroy(projectId, CREATED);

    expect(await stub.stats(projectId)).toMatchObject({ count: 1 });
    expect(await objects(projectId)).toBe(1);
    await save(project, 'still-writable');
    // 作り直したprojectも、自分の`created_at`でなら削除できる。
    await stub.destroy(projectId, RECREATED);
    expect(await objects(projectId)).toBe(0);
  });

  it('本文を消している途中の削除は、その間に作り直されたprojectの本文を消さない', async () => {
    const project = await existing();
    const { projectId, stub } = project;
    let listing = false;
    let recreated = false;
    await runInDurableObject(stub, (instance) => {
      const paused = new Proxy(env.MARKDOWN, {
        get: (bucket, key) => key !== 'list' ? Reflect.get(bucket, key).bind(bucket) : async (options: R2ListOptions) => {
          // 1つ目の削除だけを、一覧を読む直前で止める。
          if (!listing) {
            listing = true;
            while (!recreated) await scheduler.wait(10);
          }
          return bucket.list(options);
        },
      });
      Object.assign(instance, { env: { ...env, MARKDOWN: paused } });
    });

    const late = stub.destroy(projectId, CREATED);
    await vi.waitFor(() => expect(listing).toBe(true));
    await stub.destroy(projectId, CREATED);
    await stub.ensureProject(projectId, 'owner-uid', RECREATED);
    await save(project, 'after-recreate');
    recreated = true;
    await late;

    expect(await stub.stats(projectId)).toMatchObject({ count: 1 });
    expect(await objects(projectId)).toBe(1);
  });

  it('消したprojectより古いcreated_atでは作り直せない', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid', RECREATED);
    await stub.destroy(projectId, RECREATED);
    expect((await rejection(stub.ensureProject(projectId, 'owner-uid', CREATED)))?.name).toBe('AuthorizationError');
  });

  it('2回呼んでも成功し、別のIDと__shared__は拒否する', async () => {
    const { projectId, stub } = await existing();
    await stub.destroy(projectId, CREATED);
    await stub.destroy(projectId, CREATED);
    expect((await rejection(stub.destroy('another-project', CREATED)))?.message).toBe('project store id mismatch');
    expect((await rejection(sharedStub().destroy(SHARED_PROJECT_ID, CREATED)))?.name).toBe('AuthorizationError');
  });
});
