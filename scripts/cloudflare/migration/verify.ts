// 書き出したbundleと新環境を全件照合し、対象ごとの件数だけを表示する。差があればexit 1。
// 実行: LTM_MIGRATION_TOKEN=... pnpm exec tsx scripts/cloudflare/migration/verify.ts <bundle> --url <origin> \
//       [--config <wrangler設定> --database <D1名> [--local --persist-to <dir>]]
// `--config`を省くとD1を照合しない。
import { isMain, runCli } from './cli';
import type { MigrationClient } from './client';
import { compare, type NewSide } from './compare';
import { readTables, type D1Target } from './d1';
import { readBundle, summarize } from './export';
import { parseOptions } from './options';
import { MigrationError, type MigrationBundle } from './transform';

/** 新環境を読み戻す。DOはprojectごとに分かれるので、bundleにあるprojectを順に読む。 */
export async function readNewSide(bundle: MigrationBundle, client: MigrationClient, d1: D1Target | null): Promise<NewSide> {
  const actual: NewSide = { objects: await client.listObjects(), documents: new Map(), index: new Map(), tables: null };
  for (const project of Object.keys(bundle.projects)) {
    actual.documents.set(project, await client.listDocuments(project));
    actual.index.set(project, await client.indexCounts(project));
  }
  if (d1) actual.tables = readTables(d1);
  return actual;
}

/** 差があれば件数を表示して失敗する。 */
export function assertSame(bundle: MigrationBundle, actual: NewSide): void {
  const differences = compare(bundle, actual);
  if (differences.length === 0) return;
  console.log(JSON.stringify({ differences }, null, 2));
  throw new MigrationError('verification_failed');
}

async function main(args: string[]): Promise<void> {
  const options = parseOptions(args);
  const bundle = await readBundle(options.directory);
  assertSame(bundle, await readNewSide(bundle, options.client, options.d1));
  console.log(JSON.stringify({ verified: summarize(bundle), d1: options.d1 !== null, differences: [], retried: options.client.failures }, null, 2));
}

if (isMain(import.meta.url)) await runCli(main);
