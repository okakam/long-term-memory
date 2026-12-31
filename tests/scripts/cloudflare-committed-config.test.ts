import { readFileSync } from 'node:fs';

import { expect, test } from 'vitest';

import { parseJsonc } from '../../cloudflare/scripts/deploy-config.mjs';

const config = parseJsonc(readFileSync('cloudflare/wrangler.jsonc', 'utf8'));

test('commitする設定に、実在するD1・R2の識別子を入れない', () => {
  expect(config.d1_databases).toEqual([
    { binding: 'DB', database_name: 'ltm-core', database_id: '00000000-0000-0000-0000-000000000000', migrations_dir: 'migrations' },
  ]);
  expect(config.r2_buckets).toEqual([{ binding: 'MARKDOWN', bucket_name: 'ltm-markdown' }]);
});

// Workers AIのbindingはローカルでも本物のサービスへつながる。testと`pnpm dev`が記憶を外部へ送らないように、deployのときだけ加える。
test('commitする設定にWorkers AIのbindingを入れない', () => {
  expect(config).not.toHaveProperty('ai');
  expect(JSON.parse(readFileSync('cloudflare/deploy-settings.example.json', 'utf8')).semanticSearch).toBe(false);
});

test('requestのURLに含まれる検索語をlogに残さない', () => {
  expect(config.observability).toMatchObject({ redact_query_string: true, logs: { invocation_logs: false } });
});

// 既定では、作ったリソースをwrangler.jsoncへ追記するか尋ねられ、Enterだけで実在のIDが書き込まれる。
test.each(['cloudflare/README.md', 'docs/superpowers/plans/2026-12-30-cloudflare-staging.md'])('%sのリソース作成commandは、wrangler.jsoncを書き換えない', (path) => {
  const commands = readFileSync(path, 'utf8').match(/wrangler (?:d1|r2 bucket) create [^`\n]*/g) ?? [];
  expect(commands).toHaveLength(2);
  for (const command of commands) expect(command).toContain('--update-config=false');
});
