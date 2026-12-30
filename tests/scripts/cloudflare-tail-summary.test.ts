import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

import { parseTail, summarizeTail } from '../../cloudflare/scripts/tail-summary.mjs';

const http = (method: string, url: string, cpuTime: number, outcome = 'ok') => ({
  executionModel: 'stateless', outcome, cpuTime,
  event: { request: { method, url, headers: { 'cf-ray': 'header-value' } }, response: { status: 200 } },
});

test('呼び出し先ごとに、件数・初回・中央値・最大・CPU超過の件数をまとめる', () => {
  const summary = summarizeTail([
    http('POST', 'https://worker.example/api/mcp', 40),
    http('POST', 'https://worker.example/api/mcp', 5),
    http('POST', 'https://worker.example/api/mcp', 7),
    http('POST', 'https://worker.example/api/mcp', 60, 'exceededCpu'),
    { executionModel: 'durableObject', entrypoint: 'ProjectStore', outcome: 'ok', cpuTime: 2, event: { rpcMethod: 'invoke' } },
    { executionModel: 'stateless', outcome: 'ok', cpuTime: 9, event: { cron: '17 3 * * *', scheduledTime: 0 } },
  ]);
  expect(summary).toEqual([
    { target: 'POST /api/mcp', count: 4, first: 40, p50: 23.5, max: 60, exceeded: 1 },
    { target: 'ProjectStore', count: 1, first: 2, p50: 2, max: 2, exceeded: 0 },
    { target: 'scheduled', count: 1, first: 9, p50: 9, max: 9, exceeded: 0 },
  ]);
});

test('host・query・project名・記憶名・headerを出力に含めない', () => {
  const summary = summarizeTail([
    http('GET', 'https://worker.example/api/views/search?q=private-word', 1),
    http('GET', 'https://worker.example/api/views/projects/secret-project/memories/secret-note', 3),
    http('GET', 'https://worker.example/api/views/projects/other-project/memories/other-note', 5),
    http('GET', 'https://worker.example/p/secret-project/memories', 1),
  ]);
  expect(summary.map((row) => row.target)).toEqual([
    'GET /api/views/search', 'GET /api/views/projects/:id/memories/:id', 'GET /p/:id/memories',
  ]);
  expect(summary[1].count).toBe(2);
  expect(JSON.stringify(summary)).not.toMatch(/private-word|secret-|other-|worker\.example|header-value/);
});

test('wrangler tailの出力(整形されたJSONの連なり)を読み、途中で切れた末尾は捨てる', () => {
  const one = JSON.stringify(http('GET', 'https://worker.example/api/health', 1), null, 4);
  expect(parseTail(`${one}\n${one}\n{\n    "wallTime": 1,`)).toHaveLength(2);
  expect(parseTail('')).toEqual([]);
});

test('CLIは、eventを1件も読めない入力と引数なしを、超過0件と誤読されないように失敗させる', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tail-summary-'));
  const run = (...args: string[]) => spawnSync(process.execPath, ['cloudflare/scripts/tail-summary.mjs', ...args], { encoding: 'utf8' });
  try {
    const event = http('GET', 'https://worker.example/api/health', 1);
    writeFileSync(join(dir, 'ok.json'), JSON.stringify(event, null, 4));
    writeFileSync(join(dir, 'one-line.json'), JSON.stringify(event));
    writeFileSync(join(dir, 'empty.json'), '');
    expect(run(join(dir, 'ok.json'))).toMatchObject({ status: 0, stdout: expect.stringContaining('GET /api/health') });
    for (const name of ['one-line.json', 'empty.json']) {
      expect(run(join(dir, name))).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('eventを1件も読めません') });
    }
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringMatching(/^使い方: [^\n]*\n$/) });
  } finally {
    rmSync(dir, { recursive: true });
  }
});
