import { expect, test } from 'vitest';

import { isSafeToShare } from '@/lib/curation/sharing-filter';

// 秘密情報scannerに本物と誤認されないよう、dummyは実行時に組み立てる。
const filler = (length: number) => 'aB3dE5gH7j'.repeat(Math.ceil(length / 10)).slice(0, length);
const join = (...parts: string[]) => parts.join('');

const blocked: Array<[string, string]> = [
  ['OpenAI系key', join('sk', '-', filler(40))],
  ['project付きkey', join('sk', '-proj-', filler(20), '_', filler(20))],
  ['Anthropic key', join('sk', '-ant-api03-', filler(20), '-', filler(20))],
  ['GitHub token', join('gh', 'p_', filler(36))],
  ['GitHub fine-grained PAT', join('github', '_pat_', filler(22), '_', filler(40))],
  ['GitLab token', join('gl', 'pat-', filler(20))],
  ['AWS access key', join('AK', 'IA', 'ABCDEFGHIJ234567')],
  ['AWS一時access key', join('AS', 'IA', 'ABCDEFGHIJ234567')],
  ['Google API key', join('AI', 'za', filler(35))],
  ['Google OAuth access token', join('ya', '29.', filler(60))],
  ['Google OAuth client secret', join('GOC', 'SPX-', filler(28))],
  ['Slack token', join('xo', 'xb-', '123456789012-', filler(24))],
  ['npm token', join('np', 'm_', filler(36))],
  ['Stripe key', join('sk', '_live_', filler(24))],
  ['long-term-memoryのPAT', join('ltm', '_', filler(43))],
  ['long-term-memoryのOAuth token', join('ltm', '_oat_', filler(43))],
  ['JWT', join('ey', 'J', filler(20), '.ey', 'J', filler(30), '.', filler(43))],
  ['Bearer header', join('Authorization: Bearer ', filler(32))],
  ['RSA秘密鍵', '-----BEGIN RSA PRIVATE KEY-----'],
  ['暗号化秘密鍵', '-----BEGIN ENCRYPTED PRIVATE KEY-----'],
  ['PGP秘密鍵', '-----BEGIN PGP PRIVATE KEY BLOCK-----'],
  ['password代入', 'password=private-value'],
  ['環境変数のpassword', 'DB_PASSWORD=private-value'],
  ['環境変数のtoken', 'SERVICE_TOKEN=private-value'],
  ['client secret', 'client_secret: private-value'],
  ['JSON内のpassword', '{"password": "private-value"}'],
  ['URL内の認証情報', 'postgres://admin:private-value@db.example.com/app'],
  ['メールアドレス', 'person@example.test'],
  ['localhost URL', 'http://localhost:3939/api/mcp'],
  ['loopback URL', 'http://127.0.0.1:8787/'],
  ['IPv6 loopback URL', 'http://[::1]:8787/'],
  ['内部host URL', 'https://wiki.corp.internal/page'],
  ['port付き内部host', 'connect to db.internal:5432'],
  ['mDNS host URL', 'http://printer.local/'],
  ['private IP 10/8', 'server is 10.1.2.3'],
  ['private IP 172.16/12', 'server is 172.20.0.4'],
  ['private IP 192.168/16', 'http://192.168.1.10:8080'],
];

test.each(blocked)('%sを共有しない', (_name, value) => {
  expect(isSafeToShare({ body: `Reusable note. ${value} is used.` })).toBe(false);
});

test.each(blocked)('行頭の%sを共有しない', (_name, value) => {
  expect(isSafeToShare({ body: `Reusable note.\n${value}\nEnd.` })).toBe(false);
});

test('入れ子のfieldとobjectのkeyも検査する', () => {
  expect(isSafeToShare({ entities: [{ name: 'x', aliases: ['person@example.test'] }] })).toBe(false);
  expect(isSafeToShare({ triples: [['a', 'uses', 'api_key=private-value']] })).toBe(false);
  expect(isSafeToShare({ 'person@example.test': 'x' })).toBe(false);
});

test.each([
  'Set a password policy and rotate every access token monthly.',
  'Run the risk-assessment-for-every-new-dependency-before-merging step.',
  'Use https://docs.example.com/guide/v10.1.2 for reference.',
  'The OAuth loopback redirect must use localhost, not a public host.',
  'Upgrade from 1.10.1.2 and keep settings.local.json out of git.',
  'JWTs start with eyJ and have three segments.',
  'The commit 0c289ae1f2b3c4d5e6f70819a2b3c4d5e6f70819 fixed it.',
  'Values with prefix ltm_ are tokens; sk- is another prefix.',
])('再利用できる普通の文は共有できる: %s', (body) => {
  expect(isSafeToShare({ name: 'note', body, tags: ['workspace'], sources: undefined, score: 1, ok: true })).toBe(true);
});

test.each(['a', 'a-', 'a.', '://', '://a', 'eyJ', '10.', 'bearer ', '@a.'])('%sの長い繰り返しでも検査時間が2乗で増えない', (unit) => {
  const started = performance.now();
  isSafeToShare(unit.repeat(Math.ceil(40_000 / unit.length)));
  expect(performance.now() - started).toBeLessThan(500);
});
