import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, test } from 'vitest';

import { buildContentSecurityPolicy } from '@/lib/security/content-security-policy';

import { COMMON_SECURITY_HEADERS } from '../../src/routes/security-headers';

const lines = readFileSync(resolve(import.meta.dirname, '../public/_headers'), 'utf8').split('\n');

/** `_headers`をpathごとのheader行へ分ける。重複も検出できるように、行のまま比べる。 */
function rules(): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  let current: string[] = [];
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (/^\s/.test(line)) current.push(line.trim());
    else result[line.trim()] = current = [];
  }
  for (const headers of Object.values(result)) headers.sort();
  return result;
}

// Static Assetsの応答はWorkerを通らず、`securityHeaders` middlewareが効かない。値の正本はWorkerとCSPのmoduleである(CF-11)。
test('/* はWorkerと同じsecurity headerとCSPだけを、/assets/* は長期cacheだけを付ける', () => {
  expect(rules()).toEqual({
    '/*': [
      ...Object.entries(COMMON_SECURITY_HEADERS).map(([name, value]) => `${name}: ${value}`),
      `Content-Security-Policy: ${buildContentSecurityPolicy()}`,
    ].sort(),
    '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
  });
});

test('各行はCloudflareの上限の2,000文字以下である', () => {
  for (const line of lines) expect(line.length).toBeLessThanOrEqual(2_000);
});
