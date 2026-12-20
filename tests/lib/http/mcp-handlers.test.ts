import { expect, test } from 'vitest';

import { mcpMethodNotAllowed, mcpPreflight } from '@/lib/http/mcp-handlers';

const preflight = (origin: string | null) =>
  new Request('https://example.test/api/mcp', { method: 'OPTIONS', headers: origin ? { origin } : {} });

test('設定したoriginにだけCORS headerを返す(値はURLでもoriginでもよい)', () => {
  const configured = ' https://client.example/path , https://other.example ';
  for (const origin of ['https://client.example', 'https://other.example']) {
    const response = mcpPreflight(preflight(origin), configured);
    expect(response.status).toBe(204);
    expect(Object.fromEntries(response.headers)).toEqual({
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'Authorization, Content-Type, X-LTM-Maintenance-Token, Mcp-Session-Id',
      vary: 'Origin',
    });
  }
});

test('未設定・空・一致しないorigin・Originなしは403', async () => {
  for (const [origin, configured] of [
    ['https://client.example', undefined],
    ['https://client.example', ''],
    ['https://evil.example', 'https://client.example'],
    [null, 'https://client.example'],
  ] as const) {
    const response = mcpPreflight(preflight(origin), configured);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('forbidden');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  }
});

test('GET・DELETEは405', async () => {
  const response = mcpMethodNotAllowed();
  expect(response.status).toBe(405);
  expect(await response.text()).toBe('Method Not Allowed');
});
