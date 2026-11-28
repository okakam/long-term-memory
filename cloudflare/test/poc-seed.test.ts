import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

describe('POST /api/poc/seed', () => {
  it('ALLOW_POC_SEEDが未設定なら404で、seedしない', async () => {
    const res = await exports.default.fetch(new Request('https://example.com/api/poc/seed', {
      method: 'POST',
      body: JSON.stringify({ project_id: 'demo', count: 1 }),
      headers: { 'content-type': 'application/json' },
    }));
    expect(res.status).toBe(404);
    // 応答本文を読まないとテストのteardownが終わらないため、必ず読む。
    await res.text();
  });
});
