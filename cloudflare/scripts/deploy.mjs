#!/usr/bin/env node
// 非公開の設定からwrangler設定を生成し、SPAのbuild、D1 migration、Workerのdeployを順に実行する。
// 使い方: node cloudflare/scripts/deploy.mjs <staging|production> [--dry-run]
// productionは、未commitの変更がなく、HEADがorigin/mainと同じときだけdeployする。
// `--dry-run`は設定の生成とbuildの確認だけを行い、Cloudflareへは何も送らない。手順はREADME.md。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertDatabaseMatches, assertDeploySecrets, assertReleaseCommit, parseJsonc, renderDeployConfig } from './deploy-config.mjs';

const ENVIRONMENTS = ['staging', 'production'];
const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');

function readJson(relativePath) {
  const path = join(packageDir, relativePath);
  if (!existsSync(path)) throw new Error(`cloudflare/${relativePath}がありません(README.mdの「deploy」)`);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // JSON.parseのmessageは内容の一部(secretを含みうる)を引用するので、そのまま出さない。
    throw new Error(`cloudflare/${relativePath}をJSONとして読めません`);
  }
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: packageDir, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 2).join(' ')}が失敗しました(exit ${result.status})`);
}

function git(...args) {
  const result = spawnSync('git', args, { cwd: packageDir, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args[0]}が失敗しました(exit ${result.status})`);
  return result.stdout.trim();
}

function readReleaseState() {
  git('fetch', '--quiet', 'origin', 'main');
  return { clean: git('status', '--porcelain') === '', head: git('rev-parse', 'HEAD'), main: git('rev-parse', 'FETCH_HEAD') };
}

/** account内のD1の一覧。別アプリの名前とIDを含むので画面に出さない。 */
function listDatabases(wrangler) {
  const result = spawnSync(wrangler, ['d1', 'list', '--json'], { cwd: packageDir, encoding: 'utf8' });
  try {
    if (result.status === 0) return JSON.parse(result.stdout);
  } catch {
    // 下でまとめて失敗にする。
  }
  throw new Error(`D1の一覧を取得できません(exit ${result.status})。wranglerのログインを確かめてください`);
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const [environment, ...rest] = args.filter((arg) => arg !== '--dry-run');
  if (!ENVIRONMENTS.includes(environment) || rest.length > 0) {
    throw new Error(`使い方: node cloudflare/scripts/deploy.mjs <${ENVIRONMENTS.join('|')}> [--dry-run]`);
  }

  if (environment === 'production' && !dryRun) assertReleaseCommit(readReleaseState());
  const settings = readJson(`.deploy/${environment}.json`);
  const base = parseJsonc(readFileSync(join(packageDir, 'wrangler.jsonc'), 'utf8'));
  const config = renderDeployConfig(base, settings, environment);
  const secretsFile = `.deploy/${environment}.secrets.json`;
  if (!dryRun) assertDeploySecrets(readJson(secretsFile));

  // assets・migrations等の相対pathがそのまま効くように、wrangler.jsoncと同じdirectoryへ置く。
  const configFile = `wrangler.deploy.${environment}.json`;
  writeFileSync(join(packageDir, configFile), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  const wrangler = join(packageDir, 'node_modules', '.bin', 'wrangler');
  run('pnpm', ['build:web']);
  if (dryRun) {
    run(wrangler, ['deploy', '--dry-run', '--outdir', 'dist', '--config', configFile]);
    return;
  }
  assertDatabaseMatches(listDatabases(wrangler), settings);
  // 存在しない名前のままdeployすると、wranglerが空のbucketを作って結び付けうるので、先に実在を確かめる。
  run(wrangler, ['r2', 'bucket', 'info', settings.r2BucketName, '--config', configFile]);
  run(wrangler, ['d1', 'migrations', 'apply', settings.d1DatabaseName, '--remote', '--config', configFile]);
  run(wrangler, ['deploy', '--config', configFile, '--secrets-file', secretsFile]);
}

try {
  main();
} catch (error) {
  process.stderr.write(`[deploy] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
