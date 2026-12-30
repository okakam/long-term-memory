import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { MigrationClient } from './client';
import type { D1Target } from './d1';
import { MigrationError } from './transform';

export interface MigrationOptions {
  directory: string;
  stage: string | undefined;
  client: MigrationClient;
  d1: D1Target | null;
}

/** 照合したWorkerと別の環境のD1へ書かないように、`deploy.mjs`が作った設定の公開URLと比べる。 */
function assertSameEnvironment(url: string, config: string, local: boolean): void {
  const { origin, hostname } = new URL(url);
  if (['localhost', '127.0.0.1'].includes(hostname) !== local) throw new MigrationError('url_and_local_mismatch');
  if (local) return;
  let publicUrl: unknown;
  try {
    publicUrl = (JSON.parse(readFileSync(config, 'utf8')) as { vars?: { MCP_PUBLIC_URL?: unknown } }).vars?.MCP_PUBLIC_URL;
  } catch {
    throw new MigrationError('invalid_config');
  }
  if (publicUrl !== origin) throw new MigrationError('config_url_mismatch');
}

/** import・verifyに共通の引数。tokenは引数に残らないよう、環境変数`LTM_MIGRATION_TOKEN`で受け取る。 */
export function parseOptions(args: string[]): MigrationOptions {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: { type: 'string' }, stage: { type: 'string' }, config: { type: 'string' }, database: { type: 'string' },
      local: { type: 'boolean' }, 'persist-to': { type: 'string' },
    },
  });
  if (positionals.length !== 1 || !values.url) throw new MigrationError('usage: <bundle> --url <origin> [options]');
  if ((values.config === undefined) !== (values.database === undefined)) throw new MigrationError('config_and_database_required');
  if ((values.local ?? false) !== (values['persist-to'] !== undefined)) throw new MigrationError('local_and_persist-to_required');
  const client = new MigrationClient(values.url, process.env.LTM_MIGRATION_TOKEN); // URLの形もここで検査する。
  if (values.config !== undefined) assertSameEnvironment(values.url, values.config, values.local ?? false);
  return {
    directory: positionals[0],
    stage: values.stage,
    client,
    d1: values.config === undefined ? null : { config: values.config, database: values.database!, localState: values['persist-to'] },
  };
}
