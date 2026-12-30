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

  it('SPAのindex.htmlが参照する/assets/*.jsを返す', async () => {
    const html = await (await fetchWorker('/p/x/memories')).text();
    const script = /<script[^>]* src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    expect(script).toBeDefined();
    const res = await fetchWorker(script!);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/javascript/);
    // file名にhashが入るので、長期cacheしてよい。security headerは他の応答と同じ。
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('存在しない/assets/*は、HTMLではなくcacheしない404を返す', async () => {
    const res = await fetchWorker('/assets/index-missing.js');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).not.toMatch(/html/);
    expect(await res.text()).toBe('Not Found');
  });

  it('ETagが一致する/assets/*は、本文なしの304を返す', async () => {
    const html = await (await fetchWorker('/')).text();
    const script = /<script[^>]* src="(\/assets\/[^"]+\.js)"/.exec(html)![1]!;
    const first = await fetchWorker(script);
    await first.arrayBuffer();
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    const res = await fetchWorker(script, { headers: { 'if-none-match': etag! } });
    expect(res.status).toBe(304);
  });

  it('未定義の /api/views/* もJSONの404のままにする', async () => {
    const res = await fetchWorker('/api/views/unknown');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });
});
