import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

const fetchWorker = (path: string, init?: RequestInit) => exports.default.fetch(new Request(`https://example.com${path}`, init));

describe('routing', () => {
  it('GET /api/health は200のJSONを返す', async () => {
    const res = await fetchWorker('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('未定義の /api/* はSPAにfallbackせずJSONの404を返す', async () => {
    const res = await fetchWorker('/api/unknown');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });

  it('UIのpathはindex.htmlを返す', async () => {
    const res = await fetchWorker('/p/some-project/memories');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<div id="root">');
  });
});
