import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

const hook = resolve(import.meta.dirname, '../../claude-config/hooks/ltm-init-reminder.sh');
let flags: string;

beforeEach(() => { flags = mkdtempSync(join(tmpdir(), 'ltm-reminder-')); });
afterEach(() => { rmSync(flags, { recursive: true, force: true }); });

function run(prompt: string, sessionId = 's1'): string {
  const result = spawnSync('bash', [hook], {
    input: JSON.stringify({ session_id: sessionId, prompt }),
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: flags },
  });
  expect(result.status).toBe(0);
  if (result.stdout === '') return '';
  const output = JSON.parse(result.stdout);
  expect(output.continue).toBe(true);
  expect(output.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
  return output.hookSpecificOutput.additionalContext;
}

test.each([
  ['日本語の作業依頼', 'バグを修正して'],
  ['英語の作業依頼', 'Fix the login bug'],
  ['複数行の作業依頼', '次の件です。\n"設定"を\nレビューして'],
  ['作業語を含まない40文字以上の依頼', 'あ'.repeat(40)],
])('%sではsearch_memoriesを促す', (_label, prompt) => {
  expect(run(prompt)).toContain('search_memories');
});

test.each([
  ['雑談', 'こんにちは'],
  ['数字だけの短い入力', '42'],
  ['空の入力', ''],
  ['作業語を含まない39文字の入力', 'あ'.repeat(39)],
])('%sでは何も出さない', (_label, prompt) => {
  expect(run(prompt)).toBe('');
});

test('同じsessionでは1回だけ促し、別のsessionでは改めて促す', () => {
  expect(run('バグを修正して')).toContain('search_memories');
  expect(run('テストを追加して')).toBe('');
  expect(run('テストを追加して', 's2')).toContain('search_memories');
});

test('雑談は1回分のリマインダーを消費しない', () => {
  expect(run('こんにちは')).toBe('');
  expect(run('バグを修正して')).toContain('search_memories');
});
