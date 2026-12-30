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
  return {
    directory: positionals[0],
    stage: values.stage,
    client: new MigrationClient(values.url, process.env.LTM_MIGRATION_TOKEN),
    d1: values.config === undefined ? null : { config: values.config, database: values.database!, localState: values['persist-to'] },
  };
}
