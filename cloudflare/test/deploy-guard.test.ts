import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { createApp } from '../src/index';

afterEach(() => {
  vi.unstubAllEnvs();
});

async function call(url: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await createApp().fetch(new Request(url, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe('AUTH_REQUIREDが1でないWorkerの公開防止', () => {
  test.each(['0', '', 'true'])('AUTH_REQUIRED=%jの公開hostは、全routeを503で止める', async (value) => {
    vi.stubEnv('AUTH_REQUIRED', value);
    for (const [method, path] of [
      ['POST', '/api/mcp'],
      ['PUT', '/api/memories/x'],
      ['GET', '/api/health'],
      ['GET', '/oauth/authorize'],
    ] as const) {
      const response = await call(`https://ltm.example.test${path}`, { method });
      expect(response.status, path).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await response.json()).toEqual({ error: 'server_misconfigured' });
    }
  });

  test.each(['http://localhost:8787', 'http://127.0.0.1:8787'])('%sではAUTH_REQUIRED=0でも止めない', async (origin) => {
    vi.stubEnv('AUTH_REQUIRED', '0');
    expect((await call(`${origin}/api/health`)).status).toBe(200);
  });

  test('AUTH_REQUIRED=1の公開hostは通す', async () => {
    expect((await call('https://ltm.example.test/api/health')).status).toBe(200);
  });

  test('localhostで始まる別のhostは公開hostとして扱う', async () => {
    vi.stubEnv('AUTH_REQUIRED', '0');
    expect((await call('https://localhost.example.test/api/health')).status).toBe(503);
  });
});
