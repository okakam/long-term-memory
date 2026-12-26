import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ClaudeRunError, runClaudeForJsonArray } from '../../scripts/curator/claude-runner';

let root: string;

beforeEach(() => { root = mkdtempSync('/tmp/ltm-claude-runner-'); });
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const success = { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '[]' };

/** 受け取った引数・環境変数・標準入力を記録し、`script`の出力を返す偽のclaude。 */
function fakeClaude(script: string): string {
  const path = join(root, 'claude');
  writeFileSync(path, `#!/usr/bin/env bash
printf '%s\\0' "$@" > '${root}/args'
env > '${root}/env'
pwd > '${root}/cwd'
ls -A > '${root}/files'
cat > '${root}/stdin'
${script}
`, { mode: 0o700 });
  return path;
}

const printing = (value: unknown) => fakeClaude(`cat <<'JSON'\n${typeof value === 'string' ? value : JSON.stringify(value)}\nJSON`);
const recorded = (name: string) => readFileSync(join(root, name), 'utf8');
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('結果のJSON配列を返す', async () => {
  const command = printing({ ...success, result: '[{"a":1}]' });
  await expect(runClaudeForJsonArray({ prompt: 'p', input: {}, command })).resolves.toEqual([{ a: 1 }]);
});

test('指示と入力データを標準入力で渡し、引数とファイルには残さない', async () => {
  const input = { memories: [{ body: 'private-memory-body' }] };
  await runClaudeForJsonArray({ prompt: 'review instruction', input, command: printing(success) });
  expect(recorded('stdin')).toContain('review instruction');
  expect(recorded('stdin')).toContain(JSON.stringify(input));
  expect(recorded('args')).not.toContain('private-memory-body');
  expect(recorded('files')).toBe('');
  expect(existsSync(recorded('cwd').trim())).toBe(false);
});

test('配列の要素が従うJSON Schemaを、入力より前に伝える', async () => {
  const itemSchema = { type: 'object', required: ['evidence'] };
  await runClaudeForJsonArray({ prompt: 'p', input: { data: 1 }, itemSchema, command: printing(success) });
  const stdin = recorded('stdin');
  expect(stdin).toContain(JSON.stringify(itemSchema));
  expect(stdin.indexOf(JSON.stringify(itemSchema))).toBeLessThan(stdin.indexOf('{"data":1}'));
});

test('道具・設定・MCP・会話の保存を使わず、modelを固定して起動する', async () => {
  await runClaudeForJsonArray({ prompt: 'p', input: {}, command: printing(success) });
  const args = recorded('args').split('\0');
  const valueOf = (flag: string) => args[args.indexOf(flag) + 1];
  expect(args).toContain('-p');
  expect(args).toContain('--strict-mcp-config');
  expect(args).toContain('--no-session-persistence');
  expect(args.indexOf('--tools')).toBeGreaterThan(-1);
  expect(valueOf('--tools')).toBe('');
  expect(args.indexOf('--setting-sources')).toBeGreaterThan(-1);
  expect(valueOf('--setting-sources')).toBe('');
  expect(JSON.parse(valueOf('--mcp-config'))).toEqual({ mcpServers: {} });
  expect(valueOf('--permission-mode')).toBe('dontAsk');
  expect(valueOf('--model')).toBe('opus');
  expect(valueOf('--effort')).toBe('high');
  expect(valueOf('--output-format')).toBe('json');
});

test('必要な環境変数だけを渡す', async () => {
  vi.stubEnv('LTM_MCP_TOKEN', 'pat-value');
  vi.stubEnv('LTM_MAINTENANCE_TOKEN', 'shared-value');
  vi.stubEnv('LTM_AUTO_MAINTENANCE_TOKEN', 'auto-value');
  vi.stubEnv('SOME_OTHER_SECRET', 'other-value');
  vi.stubEnv('ANTHROPIC_API_KEY', 'api-key-value');
  await runClaudeForJsonArray({ prompt: 'p', input: {}, command: printing(success) });
  const env = recorded('env');
  expect(env).toContain(`HOME=${process.env.HOME}`);
  expect(env).toContain('PATH=');
  expect(env).not.toMatch(/LTM_|SOME_OTHER_SECRET|ANTHROPIC_API_KEY/);
});

test.each<[string, unknown]>([
  ['subtypeがsuccessでない', { ...success, subtype: 'error_max_turns' }],
  ['is_errorがtrue', { ...success, is_error: true }],
  ['is_errorがない', { ...success, is_error: undefined }],
  ['途中で切れた', { ...success, stop_reason: 'max_tokens' }],
  ['拒否された', { ...success, stop_reason: 'refusal' }],
  ['resultの型が違う', { ...success, type: 'assistant' }],
  ['結果が配列でない', { ...success, result: '{}' }],
  ['結果がJSONでない', { ...success, result: 'private-model-output' }],
  ['結果がない', { ...success, result: undefined }],
  ['応答がJSONでない', 'private-model-output'],
  ['応答が2つある', `${JSON.stringify(success)}\n${JSON.stringify(success)}`],
  ['応答が空', ''],
])('%sなら失敗し、出力をerrorに含めない', async (_name, value) => {
  const error = await runClaudeForJsonArray({ prompt: 'p', input: {}, command: printing(value) }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe('claude run failed');
  expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('private-model-output');
});

const reasonOf = async (options: Partial<Parameters<typeof runClaudeForJsonArray>[0]>) => {
  const error = await runClaudeForJsonArray({ prompt: 'p', input: {}, ...options }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ClaudeRunError);
  return (error as ClaudeRunError).reason;
};

test('失敗の種類を、決まった理由codeで示す', async () => {
  expect(await reasonOf({ command: join(root, 'missing') })).toBe('spawn_failed');
  expect(await reasonOf({ command: fakeClaude('exit 3') })).toBe('exit_nonzero');
  expect(await reasonOf({ command: fakeClaude('sleep 30'), timeoutMs: 200, killGraceMs: 100 })).toBe('timeout');
  expect(await reasonOf({ command: fakeClaude('head -c 700000 /dev/zero; sleep 30'), killGraceMs: 100 })).toBe('output_too_large');
  expect(await reasonOf({ command: printing(success), input: 'x'.repeat(8 * 1024 * 1024) })).toBe('input_too_large');
  expect(await reasonOf({ command: printing('not json') })).toBe('response_invalid');
  expect(await reasonOf({ command: printing({ ...success, is_error: true }) })).toBe('response_error');
  expect(await reasonOf({ command: printing({ ...success, stop_reason: 'max_tokens' }) })).toBe('response_incomplete');
  expect(await reasonOf({ command: printing({ ...success, result: 'not json' }) })).toBe('result_not_json');
  expect(await reasonOf({ command: printing({ ...success, result: '{}' }) })).toBe('result_not_array');
});

test('正しい結果を出しても終了codeが0でなければ失敗する', async () => {
  const command = fakeClaude(`echo '${JSON.stringify(success)}'; exit 3`);
  await expect(runClaudeForJsonArray({ prompt: 'p', input: {}, command })).rejects.toThrow('claude run failed');
});

test('commandがなければ失敗する', async () => {
  await expect(runClaudeForJsonArray({ prompt: 'p', input: {}, command: join(root, 'missing') })).rejects.toThrow('claude run failed');
});

test('入力を読まずに終わるprocessへ大きな入力を渡しても、このprocessは落ちない', async () => {
  const command = join(root, 'claude');
  writeFileSync(command, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await expect(runClaudeForJsonArray({ prompt: 'p', input: 'x'.repeat(2_000_000), command })).rejects.toThrow('claude run failed');
});

test('上限を超える入力と出力を拒否する', async () => {
  await expect(runClaudeForJsonArray({ prompt: 'p', input: 'x'.repeat(8 * 1024 * 1024), command: printing(success) })).rejects.toThrow('claude run failed');
  expect(existsSync(join(root, 'args'))).toBe(false);
  await expect(runClaudeForJsonArray({ prompt: 'p', input: {}, command: fakeClaude('head -c 700000 /dev/zero; sleep 30') })).rejects.toThrow('claude run failed');
});

test('時間切れではTERMを無視する子孫processまで止める', async () => {
  const command = fakeClaude(`trap '' TERM; (trap '' TERM; echo $BASHPID > '${root}/child'; while :; do sleep 0.1; done) & echo $$ > '${root}/pid'; while :; do sleep 0.1; done`);
  const started = Date.now();
  await expect(runClaudeForJsonArray({ prompt: 'p', input: {}, command, timeoutMs: 400, killGraceMs: 200 })).rejects.toThrow('claude run failed');
  expect(Date.now() - started).toBeLessThan(4000);
  await vi.waitFor(() => {
    expect(alive(Number(recorded('pid')))).toBe(false);
    expect(alive(Number(recorded('child')))).toBe(false);
  });
});

test('正常終了後に残った子processを止め、結果は返す', async () => {
  const command = fakeClaude(`sleep 60 & echo $! > '${root}/child'; echo '${JSON.stringify(success)}'`);
  await expect(runClaudeForJsonArray({ prompt: 'p', input: {}, command, killGraceMs: 200 })).resolves.toEqual([]);
  await vi.waitFor(() => expect(alive(Number(recorded('child')))).toBe(false));
});

test('runnerが止められたら、実行中のclaudeも止める', async () => {
  const command = fakeClaude(`echo $$ > '${root}/pid'; while :; do sleep 0.1; done`);
  const entry = join(root, 'entry.mts');
  const runner = resolve(import.meta.dirname, '../../scripts/curator/claude-runner.ts');
  writeFileSync(entry, `import { runClaudeForJsonArray } from ${JSON.stringify(runner)};
await runClaudeForJsonArray({ prompt: 'p', input: {}, command: ${JSON.stringify(command)} });
`);
  const parent = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), entry], { stdio: 'ignore' });
  const exited = new Promise((done) => parent.once('exit', (_code, signal) => done(signal)));
  await vi.waitFor(() => expect(recorded('pid')).toMatch(/\d+\n/), { timeout: 10_000 });
  parent.kill('SIGTERM');
  await expect(exited).resolves.toBe('SIGTERM');
  await vi.waitFor(() => expect(alive(Number(recorded('pid')))).toBe(false));
}, 15_000);
