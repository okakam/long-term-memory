import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';

const store = () => env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName('poc'));

describe('ProjectStore (SQLite FTS5 trigram)', () => {
  beforeEach(async () => {
    const stub = store();
    await stub.putDoc({ id: 'a', name: 'cloud-run-deploy', description: 'デプロイ手順', body: '長期記憶サービスの本番デプロイ' });
    await stub.putDoc({ id: 'b', name: 'other', description: '別件', body: '関係のない内容' });
  });

  it('日本語の3文字以上の語で検索できる', async () => {
    expect((await store().search('長期記憶')).ids).toEqual(['a']);
  });

  it('複数語はANDで検索する', async () => {
    expect((await store().search('長期記憶 関係のない')).ids).toEqual([]);
    expect((await store().search('長期記憶 デプロイ手順')).ids).toEqual(['a']);
  });

  it('2文字の語では例外にならず空の結果を返す', async () => {
    expect((await store().search('記憶')).ids).toEqual([]);
  });

  it('removeDocのあとはmatchしない(contentless_delete)', async () => {
    await store().removeDoc('a');
    expect((await store().search('長期記憶')).ids).toEqual([]);
  });

  it('putDocで同じidを更新すると古い本文ではmatchしない', async () => {
    await store().putDoc({ id: 'a', name: 'cloud-run-deploy', description: '更新後', body: '書き換えた本文です' });
    expect((await store().search('長期記憶')).ids).toEqual([]);
    expect((await store().search('書き換えた')).ids).toEqual(['a']);
  });

  it('SqlStatsに読み書き行数が入る', async () => {
    const { stats } = await store().search('デプロイ手順');
    expect(stats.rowsRead).toBeGreaterThan(0);
    const written = await store().putDoc({ id: 'c', name: 'n', description: 'd', body: '追加の文書です' });
    expect(written.rowsWritten).toBeGreaterThan(0);
  });
});
