import { expect, test } from 'vitest';

import {
  FetchFailure,
  MAX_DECODED_BYTES,
  MAX_REDIRECTS,
  parseSourceUrl,
  sourceHostname,
  TOTAL_TIMEOUT_MS,
} from '@/lib/maintenance/source-policy';
import { fetchPublicSource } from '@/lib/maintenance/source-fetcher';

type Outcome = { accepted: string } | { rejected: string };

// 期待値はnode:netのisIPで判定していた分割前の`source-fetcher.ts`の挙動。
const CASES: Array<[label: string, url: string, expected: Outcome]> = [
  ['IPv4 dotted', 'https://93.184.216.34/', { rejected: 'blocked_address' }],
  ['IPv4 decimal', 'https://2130706433/', { rejected: 'blocked_address' }],
  ['IPv4 octal', 'https://0177.0.0.1/', { rejected: 'blocked_address' }],
  ['IPv4 hex', 'https://0x7f.0.0.1/', { rejected: 'blocked_address' }],
  ['IPv6 loopback', 'https://[::1]/', { rejected: 'blocked_address' }],
  ['IPv4-mapped IPv6', 'https://[::ffff:127.0.0.1]/', { rejected: 'blocked_address' }],
  ['full IPv6', 'https://[2001:0db8:85a3:0000:0000:8a2e:0370:7334]/', { rejected: 'blocked_address' }],
  ['plain domain', 'https://example.com/article?q=1', { accepted: 'example.com' }],
  ['explicit default port', 'https://example.com:443/', { accepted: 'example.com' }],
  ['credentials', 'https://user:pass@example.com/', { rejected: 'unsupported_url' }],
  ['username only', 'https://user@example.com/', { rejected: 'unsupported_url' }],
  ['non-default port', 'https://example.com:8443/', { rejected: 'unsupported_url' }],
  ['http', 'http://example.com/', { rejected: 'unsupported_url' }],
  ['not a URL', 'not a url', { rejected: 'unsupported_url' }],
  // WHATWG URLのIPv4 parserの境界。範囲外・5要素の数値hostはURLとして不正、末尾の`.`は除いてIPv4と解釈される。
  ['IPv4 out of range', 'https://256.0.0.1/', { rejected: 'unsupported_url' }],
  ['IPv4 trailing dot', 'https://127.0.0.1./', { rejected: 'blocked_address' }],
  ['five numeric labels', 'https://1.2.3.4.5/', { rejected: 'unsupported_url' }],
];

function policyOutcome(url: string): Outcome {
  try {
    return { accepted: sourceHostname(parseSourceUrl(url)) };
  } catch (error) {
    if (error instanceof FetchFailure) return { rejected: error.code };
    throw error;
  }
}

/** Node fetcherはURL検査を通ったhostだけをDNS解決へ渡す。解決を失敗させ、検査結果だけを取り出す。 */
async function nodeFetcherOutcome(url: string): Promise<Outcome> {
  let resolved: string | null = null;
  const result = await fetchPublicSource(url, {
    now: () => 0,
    resolve: async (host) => { resolved = host; throw new Error('stop after validation'); },
    request: () => { throw new Error('request must not be reached'); },
  });
  if (resolved !== null) return { accepted: resolved };
  if (result.status !== 'failed') throw new Error('unexpected fetch success');
  return { rejected: result.reason_code };
}

test.each(CASES)('URL規則(%s)はNode fetcherとsource-policyで同じ結果になる', async (_label, url, expected) => {
  expect(await nodeFetcherOutcome(url)).toEqual(expected);
  expect(policyOutcome(url)).toEqual(expected);
});

test('上限値は現行の値を保つ', () => {
  expect({ MAX_REDIRECTS, TOTAL_TIMEOUT_MS, MAX_DECODED_BYTES }).toEqual({
    MAX_REDIRECTS: 3,
    TOTAL_TIMEOUT_MS: 10_000,
    MAX_DECODED_BYTES: 1_048_576,
  });
});
