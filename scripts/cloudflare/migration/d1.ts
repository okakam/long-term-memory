// wranglerでD1を読み書きする。wranglerの出力には行の中身が入りうるので、画面に出さない。
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { renderD1Sql, TABLE_QUERIES, type D1Table } from './d1-sql';
import { MigrationError, type MigrationBundle } from './transform';

const cloudflareDir = resolve(import.meta.dirname, '../../../cloudflare');

export interface D1Target {
  /** wrangler設定のpath。 */
  config: string;
  database: string;
  /** 指定すると、Cloudflareではなく手元の`wrangler dev`のstateを使う。 */
  localState?: string;
}

export function wranglerInvocation(target: D1Target, args: string[]): { args: string[]; env: NodeJS.ProcessEnv } {
  const where = target.localState === undefined ? ['--remote'] : ['--local', '--persist-to', resolve(target.localState)];
  return {
    args: ['d1', 'execute', target.database, '--config', resolve(target.config), ...where, '--yes', '--json', ...args],
    // wranglerは`--json`の結果を`~/.config/.wrangler/logs/`にも書き、30日残す。本番の行を残さないように止める。
    env: { ...process.env, WRANGLER_WRITE_LOGS: 'false' },
  };
}

function execute(target: D1Target, command: string[]): string {
  const { args, env } = wranglerInvocation(target, command);
  const result = spawnSync(join(cloudflareDir, 'node_modules/.bin/wrangler'), args, { cwd: cloudflareDir, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new MigrationError('wrangler_failed');
  return result.stdout;
}

export function readTables(target: D1Target): Record<D1Table, unknown[]> {
  return Object.fromEntries(Object.entries(TABLE_QUERIES).map(([table, sql]) => {
    const parsed = JSON.parse(execute(target, ['--command', sql])) as Array<{ results: unknown[] }>;
    return [table, parsed[0].results];
  })) as Record<D1Table, unknown[]>;
}

/** SQL fileはbundleと同じ非公開のdirectoryへ`0600`で置き、流したら消す。 */
export function writeTables(target: D1Target, bundle: MigrationBundle, directory: string): void {
  const file = resolve(directory, 'd1.sql');
  try {
    writeFileSync(file, renderD1Sql(bundle), { mode: 0o600 });
    execute(target, ['--file', file]);
  } finally {
    rmSync(file, { force: true });
  }
}
