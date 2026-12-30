import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { wranglerInvocation } from '../../scripts/cloudflare/migration/d1';
import { parseOptions } from '../../scripts/cloudflare/migration/options';

const url = 'https://ltm.example.workers.dev';
let directory: string;
let config: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ltm-migration-options-'));
  config = join(directory, 'wrangler.json');
  writeFileSync(config, JSON.stringify({ vars: { MCP_PUBLIC_URL: url } }));
  vi.stubEnv('LTM_MIGRATION_TOKEN', 't'.repeat(32));
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });

describe('parseOptions', () => {
  const d1 = () => ['--config', config, '--database', 'ltm-core'];

  it('Workerと同じ環境の設定なら受け付ける', () => {
    expect(parseOptions(['bundle', '--url', url, ...d1()]).d1).toEqual({ config, database: 'ltm-core', localState: undefined });
    expect(parseOptions(['bundle', '--url', `${url}/`, ...d1()]).d1).not.toBeNull();
    expect(parseOptions(['bundle', '--url', url]).d1).toBeNull();
  });

  it('別の環境のWorkerとD1の組み合わせを拒否する', () => {
    expect(() => parseOptions(['bundle', '--url', 'https://ltm-staging.example.workers.dev', ...d1()])).toThrow('config_url_mismatch');
  });

  it('手元のWorkerと、Cloudflare上のD1を組み合わせない', () => {
    expect(() => parseOptions(['bundle', '--url', 'http://localhost:8787', ...d1()])).toThrow('url_and_local_mismatch');
    expect(() => parseOptions(['bundle', '--url', url, ...d1(), '--local', '--persist-to', directory])).toThrow('url_and_local_mismatch');
    expect(parseOptions(['bundle', '--url', 'http://localhost:8787', ...d1(), '--local', '--persist-to', directory]).d1?.localState).toBe(directory);
  });
});

it('wranglerに、行の中身を含むlog fileを書かせない', () => {
  const { args, env } = wranglerInvocation({ config, database: 'ltm-core' }, ['--command', 'SELECT 1']);
  expect(env.WRANGLER_WRITE_LOGS).toBe('false');
  expect(env.PATH).toBe(process.env.PATH);
  expect(args).toContain('--remote');
});
