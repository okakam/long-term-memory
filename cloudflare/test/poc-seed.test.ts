import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

import { app } from '../src/index';

const seedRequest = (body: unknown) => new Request('https://example.com/api/poc/seed', {
  method: 'POST',
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
});

describe('POST /api/poc/seed', () => {
  it('ALLOW_POC_SEEDが未設定なら404で、seedしない', async () => {
    const res = await exports.default.fetch(seedRequest({ project_id: 'demo', count: 1 }));
    expect(res.status).toBe(404);
    // 応答本文を読まないとテストのteardownが終わらないため、必ず読む。
    await res.text();
    const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName('demo'));
    expect((await stub.search('長期記憶')).ids).toEqual([]);
  });

  it('ALLOW_POC_SEED=1ならcount件を投入し、日本語3文字の語で検索できる', async () => {
    const res = await app.fetch(seedRequest({ project_id: 'seeded', count: 5 }), { ...env, ALLOW_POC_SEED: '1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ seeded: 5 });
    const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName('seeded'));
    expect((await stub.search('長期記憶')).ids).toHaveLength(5);
  });

  it('countが範囲外なら400', async () => {
    for (const count of [0, 201, 1.5, 'x']) {
      const res = await app.fetch(seedRequest({ project_id: 'seeded', count }), { ...env, ALLOW_POC_SEED: '1' });
      expect(res.status).toBe(400);
      await res.text();
    }
  });
});
