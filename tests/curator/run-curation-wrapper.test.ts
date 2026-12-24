import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Runs the wrapper against a stub pnpm that records which credentials each step receives.
function runWrapper(failingScript?: string, prepareLog?: (logDir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'ltm-wrapper-'));
  dirs.push(dir);
  const repo = join(dir, 'repo');
  const bin = join(dir, 'bin');
  mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(repo, 'node_modules/.bin/tsx'), '#!/bin/sh\n');
  chmodSync(join(repo, 'node_modules/.bin/tsx'), 0o755);
  const calls = join(dir, 'calls.log');
  writeFileSync(join(bin, 'pnpm'), `#!/bin/bash
script="$3"
echo "$script auto=\${LTM_AUTO_MAINTENANCE_TOKEN:+set} pat=\${LTM_MCP_TOKEN:+set} shared=\${LTM_MAINTENANCE_TOKEN:+set}" >> "${calls}"
[[ "$script" == "${failingScript ?? 'none'}" ]] && exit 3
exit 0
`);
  chmodSync(join(bin, 'pnpm'), 0o755);
  prepareLog?.(join(dir, 'log'));
  const envFile = join(dir, 'env');
  writeFileSync(envFile, [
    'LTM_MODE=remote', 'DRY_RUN=1', 'MCP_PUBLIC_URL=https://ltm.example', 'CLAUDE_BIN=claude',
    'LTM_MCP_TOKEN=pat', 'LTM_MAINTENANCE_TOKEN=shared', 'LTM_AUTO_MAINTENANCE_TOKEN=auto',
  ].join('\n'));
  const result = spawnSync('bash', [resolve(root, 'scripts/curator/run-curation.sh')], {
    env: {
      NODE_ENV: 'test',
      HOME: dir,
      PATH: `${bin}:/usr/bin:/bin`,
      LTM_CURATOR_REPO_ROOT: repo,
      LTM_CURATOR_ENV: envFile,
      LTM_CURATOR_PATH: `${bin}:/usr/bin:/bin`,
      LTM_CURATOR_LOG_DIR: join(dir, 'log'),
    },
    encoding: 'utf8',
  });
  return {
    status: result.status,
    stderr: result.stderr,
    calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
    lockExists: existsSync(join(dir, 'log/run.lock')),
  };
}

test('wrapperは通常棚卸しと共有集約に別々のcredentialだけを渡す', () => {
  const { status, calls } = runWrapper();
  expect(status).toBe(0);
  expect(calls).toEqual([
    'scripts/curator/run-maintenance.ts auto=set pat= shared=',
    'scripts/curator/run-dated-curation.ts auto= pat=set shared=set',
  ]);
});

test('通常棚卸しが失敗しても共有集約を実行し、全体は失敗で終える', () => {
  const { status, calls } = runWrapper('scripts/curator/run-maintenance.ts');
  expect(status).toBe(1);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain('scripts/curator/run-dated-curation.ts');
});

test('実行中のlockがあれば二重実行せずに失敗する', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ltm-wrapper-lock-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'log/run.lock'), { recursive: true });
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(repo, 'node_modules/.bin/tsx'), '#!/bin/sh\n');
  chmodSync(join(repo, 'node_modules/.bin/tsx'), 0o755);
  writeFileSync(join(dir, 'env'), 'LTM_MODE=local\nDRY_RUN=1\n');
  const result = spawnSync('bash', [resolve(root, 'scripts/curator/run-curation.sh')], {
    env: {
      NODE_ENV: 'test', HOME: dir, PATH: '/usr/bin:/bin',
      LTM_CURATOR_REPO_ROOT: repo, LTM_CURATOR_ENV: join(dir, 'env'), LTM_CURATOR_LOG_DIR: join(dir, 'log'),
    },
    encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('another curator run is in progress');
});

function lockOwnedBy(pid: number | string) {
  return (logDir: string) => {
    mkdirSync(join(logDir, 'run.lock'), { recursive: true });
    writeFileSync(join(logDir, 'run.lock/pid'), `${pid}\n`);
  };
}

test('正常終了後はlockを残さない', () => {
  expect(runWrapper()).toMatchObject({ status: 0, lockExists: false });
});

test('失敗したときもlockを残さない', () => {
  expect(runWrapper('scripts/curator/run-dated-curation.ts')).toMatchObject({ status: 1, lockExists: false });
});

test('強制終了したcuratorが残したlockは引き取って実行する', () => {
  const dead = spawnSync('true').pid;
  const result = runWrapper(undefined, lockOwnedBy(dead));
  expect(result).toMatchObject({ status: 0, lockExists: false });
  expect(result.calls).toHaveLength(2);
  expect(result.stderr).toContain('removed a stale curator lock');
});

test('pidが別のprocessに再利用されていれば、残ったlockとみなす', () => {
  expect(runWrapper(undefined, lockOwnedBy(process.pid))).toMatchObject({ status: 0, lockExists: false });
});

test('実行中のcuratorが持つlockは引き取らず、消しもしない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ltm-wrapper-owner-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'run-curation.sh'), 'while :; do sleep 0.1; done\n');
  const owner = spawn('bash', [join(dir, 'run-curation.sh')], { stdio: 'ignore' });
  try {
    const result = runWrapper(undefined, lockOwnedBy(owner.pid!));
    expect(result).toMatchObject({ status: 1, lockExists: true, calls: [] });
    expect(result.stderr).toContain('another curator run is in progress');
  } finally {
    owner.kill('SIGKILL');
  }
});

test('持ち主の記録がないlockは、12時間を過ぎたときだけ引き取る', () => {
  const emptyLock = (hours: number) => (logDir: string) => {
    mkdirSync(join(logDir, 'run.lock'), { recursive: true });
    const time = new Date(Date.now() - hours * 3_600_000);
    utimesSync(join(logDir, 'run.lock'), time, time);
  };
  expect(runWrapper(undefined, emptyLock(11))).toMatchObject({ status: 1, lockExists: true, calls: [] });
  expect(runWrapper(undefined, emptyLock(13))).toMatchObject({ status: 0, lockExists: false });
});

/** installしたコピーとして実行し、`install.sh --check`の終了codeごとに各stepへ渡る値を返す。 */
function runStaged(checkStatus: number, installScript?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ltm-wrapper-staged-'));
  dirs.push(dir);
  const libexec = join(dir, 'libexec');
  const repo = join(dir, 'repo');
  const bin = join(dir, 'bin');
  for (const path of [libexec, bin, join(repo, 'node_modules/.bin'), join(repo, 'scripts/curator')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(libexec, 'run-curation.sh'), readFileSync(resolve(root, 'scripts/curator/run-curation.sh')));
  writeFileSync(join(libexec, 'SKILL.md'), 'skill');
  writeFileSync(join(repo, 'node_modules/.bin/tsx'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(bin, 'pnpm'), `#!/bin/bash\necho "\${LTM_CURATOR_UP_TO_DATE-unset}" >> '${dir}/calls'\n`, { mode: 0o755 });
  writeFileSync(join(repo, 'scripts/curator/install.sh'), installScript ?? `# --check
echo "$1 $LTM_CURATOR_LIBEXEC \${LTM_MCP_TOKEN-}\${LTM_MAINTENANCE_TOKEN-}\${LTM_AUTO_MAINTENANCE_TOKEN-}" > '${dir}/check'
exit ${checkStatus}
`);
  writeFileSync(join(dir, 'env'), 'LTM_MODE=remote\nDRY_RUN=1\nMCP_PUBLIC_URL=https://ltm.example\nCLAUDE_BIN=/bin/true\nLTM_MCP_TOKEN=pat\nLTM_MAINTENANCE_TOKEN=shared\nLTM_AUTO_MAINTENANCE_TOKEN=auto\n');
  const result = spawnSync('bash', [join(libexec, 'run-curation.sh')], {
    env: {
      NODE_ENV: 'test', HOME: dir, PATH: `${bin}:/usr/bin:/bin`, LTM_CURATOR_REPO_ROOT: repo,
      LTM_CURATOR_ENV: join(dir, 'env'), LTM_CURATOR_LOG_DIR: join(dir, 'log'),
    },
    encoding: 'utf8',
  });
  const readOr = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
  return { status: result.status, values: readOr('calls').split('\n').slice(0, -1), check: readOr('check').trim(), libexec, dir };
}

test.each([[0, '1'], [1, '0'], [2, '']])('コピーの確認が終了code %iなら、実行は続けて各stepへ「%s」を渡す', (code, expected) => {
  const result = runStaged(code);
  expect(result.status).toBe(0);
  expect(result.values).toEqual([expected, expected]);
  expect(result.check).toBe(`--check ${result.libexec}`);
});

test('--checkに対応しない古いinstall.shは実行しない', () => {
  const result = runStaged(0, "touch \"$HOME/installed\"\n");
  expect(result).toMatchObject({ status: 0, values: ['', ''] });
  expect(existsSync(join(result.dir, 'installed'))).toBe(false);
});
