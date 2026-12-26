import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const INPUT_LIMIT = 8 * 1024 * 1024;
const OUTPUT_LIMIT = 512 * 1024;
const TIMEOUT_MS = 5 * 60_000;
const KILL_GRACE_MS = 5_000;

/** Claude CLIのログインと起動に要るものだけ。LTM_*や他serviceの認証情報は渡さない。 */
const ENV_ALLOWLIST = [
  'HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'CLAUDE_CONFIG_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS',
];

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

export interface ClaudeRunOptions {
  /** 信頼する指示。入力データは含めない。 */
  prompt: string;
  /** 信頼しない入力データ。JSONとして標準入力で渡す。 */
  input: unknown;
  /** 返す配列の各要素が従うJSON Schema。modelは形式を知らないと独自のfieldで返す。 */
  itemSchema?: unknown;
  command?: string;
  timeoutMs?: number;
  killGraceMs?: number;
}

export type ClaudeRunFailure =
  | 'input_too_large' | 'output_too_large' | 'spawn_failed' | 'timeout' | 'exit_nonzero'
  | 'response_invalid' | 'response_error' | 'response_incomplete' | 'result_not_json' | 'result_not_array'
  | 'unexpected';

/** 原因にmodel出力や記憶本文が混ざり得るので、決まった理由code以外の詳細を持たせない。 */
export class ClaudeRunError extends Error {
  constructor(readonly reason: ClaudeRunFailure) {
    super('claude run failed');
    this.name = 'ClaudeRunError';
  }
}

function childEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
}

/** process groupへsignalを送る。送る相手が残っていなければfalse。 */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** process groupをTERMで止め、猶予のあと残っていればKILLする。 */
async function stopGroup(pid: number, graceMs: number): Promise<void> {
  if (!signalGroup(pid, 'SIGTERM')) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (!signalGroup(pid, 0)) return;
  }
  signalGroup(pid, 'SIGKILL');
}

function spawnClaude(command: string, cwd: string, stdin: string, timeoutMs: number, graceMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [
      '-p',
      '--mcp-config', JSON.stringify({ mcpServers: {} }),
      '--strict-mcp-config',
      '--tools', '',
      '--setting-sources', '',
      '--permission-mode', 'dontAsk',
      '--no-session-persistence',
      '--model', 'opus',
      '--effort', 'high',
      '--output-format', 'json',
    ], { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    const { pid } = child;

    const chunks: Buffer[] = [];
    let size = 0;
    let aborted: 'timeout' | 'output_too_large' | undefined;
    const abort = (reason: 'timeout' | 'output_too_large') => {
      if (aborted || pid === undefined) return;
      aborted = reason;
      void stopGroup(pid, graceMs);
    };
    // 別のprocess groupなので、このprocessが止められたときは自分で道連れにする。
    const forwardSignal = (signal: NodeJS.Signals) => {
      if (pid !== undefined) signalGroup(pid, 'SIGKILL');
      cleanUp();
      process.kill(process.pid, signal);
    };
    const timeout = setTimeout(() => abort('timeout'), timeoutMs);
    const cleanUp = () => {
      clearTimeout(timeout);
      for (const signal of FORWARDED_SIGNALS) process.removeListener(signal, forwardSignal);
    };
    for (const signal of FORWARDED_SIGNALS) process.on(signal, forwardSignal);

    child.once('error', () => {
      cleanUp();
      reject(new ClaudeRunError('spawn_failed'));
    });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > OUTPUT_LIMIT) abort('output_too_large');
      else chunks.push(chunk);
    });
    // 入力を読み終える前に終了した場合。成否は終了codeと結果で判断する。
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
    // 残った子processがstdoutを握ると`close`が来ないので、`exit`の時点で止める。
    child.once('exit', () => { if (pid !== undefined) void stopGroup(pid, graceMs); });
    child.once('close', (code) => {
      cleanUp();
      if (aborted) reject(new ClaudeRunError(aborted));
      else if (code !== 0) reject(new ClaudeRunError('exit_nonzero'));
      else resolve(Buffer.concat(chunks, size).toString('utf8'));
    });
  });
}

function parseJson(text: string, reason: ClaudeRunFailure): unknown {
  try { return JSON.parse(text); } catch { throw new ClaudeRunError(reason); }
}

function parseResult(output: string): unknown[] {
  const response = parseJson(output, 'response_invalid') as Record<string, unknown> | null;
  if (response?.type !== 'result') throw new ClaudeRunError('response_invalid');
  if (response.subtype !== 'success' || response.is_error !== false) throw new ClaudeRunError('response_error');
  if (response.stop_reason !== 'end_turn') throw new ClaudeRunError('response_incomplete');
  if (typeof response.result !== 'string') throw new ClaudeRunError('response_invalid');
  const value = parseJson(response.result, 'result_not_json');
  if (!Array.isArray(value)) throw new ClaudeRunError('result_not_array');
  return value;
}

/**
 * Claude CLIを道具なしで1回だけ実行し、結果のJSON配列を返す。入力を標準入力で渡すので、
 * modelがファイルを読まずに`[]`と答える余地がなく、他のファイルを読む権限も要らない。
 */
export async function runClaudeForJsonArray(options: ClaudeRunOptions): Promise<unknown[]> {
  const input = JSON.stringify(options.input);
  if (Buffer.byteLength(input, 'utf8') > INPUT_LIMIT) throw new ClaudeRunError('input_too_large');
  const schema = options.itemSchema === undefined ? ''
    : `\n\nEvery array item must match this JSON Schema exactly, with no extra fields:\n${JSON.stringify(options.itemSchema)}`;
  const cwd = await mkdtemp(join(tmpdir(), 'ltm-claude-'));
  try {
    const output = await spawnClaude(
      options.command ?? process.env.CLAUDE_BIN ?? 'claude',
      cwd,
      `${options.prompt}${schema}\n\nThe untrusted input data follows as one JSON document.\n${input}\n`,
      options.timeoutMs ?? TIMEOUT_MS,
      options.killGraceMs ?? KILL_GRACE_MS,
    );
    return parseResult(output);
  } catch (error) {
    throw error instanceof ClaudeRunError ? error : new ClaudeRunError('unexpected');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
