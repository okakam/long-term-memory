import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

let counter = 0;
// DO RPCのpromiseを`expect().rejects`へ渡すと未処理rejectionとして報告されるため、then(ok, err)で受ける。
const rejection = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as Error);
const freshProject = () => {
  const projectId = `rpc-e2e-${counter++}`;
  return { projectId, stub: env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId)) };
};

describe('ProjectStore RPC', () => {
  it('ensureProject → save → search → get → reindexが動き、本文をR2の<project>/memories/<name>/<sha256>.mdへ置く', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid');
    await stub.ensureProject(projectId, 'owner-uid');

    const saved = await stub.save(projectId, {
      name: 'deploy-steps', description: 'デプロイ手順', type: 'project', body: '長期記憶サービスの本番デプロイ',
    });
    expect(saved.name).toBe('deploy-steps');

    const results = await stub.search(projectId, '長期記憶');
    expect(results.map((result) => result.name)).toEqual(['deploy-steps']);
    expect(await stub.search(projectId, '関係のない内容')).toEqual([]);

    const got = await stub.get(projectId, 'deploy-steps');
    expect(got.body).toContain('長期記憶サービスの本番デプロイ');

    const listed = await env.MARKDOWN.list({ prefix: `${projectId}/memories/deploy-steps/` });
    expect(listed.objects).toHaveLength(1);
    expect(listed.objects[0].key).toMatch(new RegExp(`^${projectId}/memories/deploy-steps/[0-9a-f]{64}\\.md$`));

    await stub.reindex(projectId);
    expect((await stub.search(projectId, '長期記憶')).map((result) => result.name)).toEqual(['deploy-steps']);
  });

  it('最初に受け取ったproject ID以外での呼び出しを拒否する', async () => {
    const { projectId, stub } = freshProject();
    await stub.ensureProject(projectId, 'owner-uid');
    expect((await rejection(stub.search('another-project', '長期記憶')))?.message).toBe('project store id mismatch');
  });

  it('同じprojectへの同時のensureProjectとsaveはどちらも成功する', async () => {
    const { projectId, stub } = freshProject();
    const input = { name: 'concurrent', description: '同時実行', type: 'project' as const, body: '同時に届いた保存要求' };
    await Promise.all([stub.ensureProject(projectId, 'owner-uid'), stub.ensureProject(projectId, 'owner-uid')]);
    const results = await Promise.all([
      rejection(stub.ensureProject(projectId, 'owner-uid')),
      rejection(stub.save(projectId, input).then(() => undefined)),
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
});
