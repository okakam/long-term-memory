import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const FILES = [
  'scripts/curator/install.sh', 'scripts/curator/run-curation.sh', 'skills/shared-memory-curator/SKILL.md',
  'systemd/ltm-curator.service', 'systemd/ltm-curator.timer', 'launchd/com.user.ltm-shared-curator.plist',
];
let dir: string;
let repo: string;
let env: NodeJS.ProcessEnv;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd, stdio: 'pipe' });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ltm-install-'));
  const origin = join(dir, 'origin');
  for (const file of FILES) {
    mkdirSync(dirname(join(origin, file)), { recursive: true });
    cpSync(join(root, file), join(origin, file));
  }
  writeFileSync(join(origin, 'README.md'), 'readme\n');
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'initial');
  repo = join(dir, 'repo');
  git(dir, 'clone', '-q', origin, repo);
  mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(repo, 'node_modules/.bin/tsx'), '#!/bin/sh\n', { mode: 0o755 });
  env = {
    NODE_ENV: 'test', HOME: join(dir, 'home'), PATH: '/usr/bin:/bin', CLAUDE_BIN: '/bin/true', LTM_CURATOR_SCHEDULER: 'systemd',
  };
  mkdirSync(join(dir, 'home'));
  expect(spawnSync('bash', [join(repo, 'scripts/curator/install.sh')], { env }).status).toBe(0);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function check() {
  const { CLAUDE_BIN: _unused, ...withoutClaude } = env;
  void _unused;
  const result = spawnSync('bash', [join(repo, 'scripts/curator/install.sh'), '--check'], { env: withoutClaude as NodeJS.ProcessEnv, encoding: 'utf8' });
  return { status: result.status, output: result.stdout + result.stderr };
}

function release(file: string) {
  const origin = join(dir, 'origin');
  mkdirSync(dirname(join(origin, file)), { recursive: true });
  appendFileSync(join(origin, file), '\n# released\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'release');
}

test('install直後はずれがない', () => {
  expect(check()).toMatchObject({ status: 0, output: expect.stringContaining('curator is up to date') });
});

test('checkoutだけ更新してinstallし直していなければ、古いコピーを示す', () => {
  appendFileSync(join(repo, 'scripts/curator/run-curation.sh'), '\n# newer\n');
  appendFileSync(join(repo, 'systemd/ltm-curator.timer'), '\n# newer\n');
  const staged = join(dir, 'home/.local/libexec/ltm-curator/run-curation.sh');
  const before = readFileSync(staged, 'utf8');
  const result = check();
  expect(result.status).toBe(1);
  expect(result.output).toContain('outdated: run-curation.sh');
  expect(result.output).toContain('outdated: ltm-curator.timer');
  expect(result.output).not.toContain('outdated: SKILL.md');
  expect(readFileSync(staged, 'utf8')).toBe(before);
});

test('installしたコピーがなければ、ずれとして示す', () => {
  rmSync(join(dir, 'home/.local/libexec/ltm-curator/SKILL.md'));
  expect(check()).toMatchObject({ status: 1, output: expect.stringContaining('outdated: SKILL.md') });
});

test.each(['src/lib/curation/service.ts', 'scripts/curator/run-maintenance.ts', 'pnpm-lock.yaml'])('mainで%sが変わっていれば、checkoutの更新を求める', (file) => {
  release(file);
  expect(check()).toMatchObject({ status: 1, output: expect.stringContaining('outdated: checkout differs from origin/main') });
});

test('curatorに関係しないmainの変更では、更新を求めない', () => {
  release('README.md');
  expect(check()).toMatchObject({ status: 0 });
});

test('mainを確認できなければ、最新とも古いとも断定しない', () => {
  rmSync(join(dir, 'origin'), { recursive: true });
  const result = check();
  expect(result.status).toBe(2);
  expect(result.output).toContain('could not compare with origin/main');
  expect(result.output).not.toContain('up to date');
});

test('mainを確認できなくても、コピーのずれは示す', () => {
  rmSync(join(dir, 'origin'), { recursive: true });
  appendFileSync(join(repo, 'scripts/curator/run-curation.sh'), '\n# newer\n');
  expect(check().status).toBe(1);
});

test('知らない引数ではinstallせずに失敗する', () => {
  const result = spawnSync('bash', [join(repo, 'scripts/curator/install.sh'), '--chekc'], { env, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('usage');
});
