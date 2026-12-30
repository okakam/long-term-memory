// bundleを新環境へ入れる。`--stage worker`(R2とDO)のあとに`--stage d1`を実行する。どちらもやり直せる。
// 実行: LTM_MIGRATION_TOKEN=... pnpm exec tsx scripts/cloudflare/migration/import.ts <bundle> --url <origin> --stage worker
//       LTM_MIGRATION_TOKEN=... pnpm exec tsx scripts/cloudflare/migration/import.ts <bundle> --url <origin> --stage d1 \
//         --config <wrangler設定> --database <D1名> [--local --persist-to <dir>]
import { MAX_DOCUMENTS_PER_PAGE, MAX_OBJECTS_PER_PAGE } from '@/lib/migration/format';

import { isMain, runCli } from './cli';
import type { MigrationClient } from './client';
import { writeTables } from './d1';
import { readBundle, summarize } from './export';
import { parseOptions } from './options';
import { MigrationError, type MigrationBundle } from './transform';
import { assertSame, readNewSide } from './verify';

function* pages<T>(items: T[], size: number): Generator<T[]> {
  for (let start = 0; start < items.length; start += size) yield items.slice(start, start + size);
}

/** 本文を先にすべて入れてから、projectごとに文書を入れて検索indexを作る。 */
export async function sendToWorker(
  bundle: MigrationBundle,
  client: Pick<MigrationClient, 'putObjects' | 'putDocuments' | 'reindex'>,
): Promise<void> {
  for (const page of pages(bundle.objects, MAX_OBJECTS_PER_PAGE)) await client.putObjects(page);
  for (const [project, documents] of Object.entries(bundle.projects)) {
    for (const page of pages(documents, MAX_DOCUMENTS_PER_PAGE)) await client.putDocuments(project, page);
    const counts = await client.reindex(project);
    // 索引は本文や項目が合わない記憶を黙って飛ばすので、件数で確かめる。
    if (counts.documents !== counts.indexed) throw new MigrationError('index_incomplete');
  }
}

async function main(args: string[]): Promise<void> {
  const { directory, stage, client, d1 } = parseOptions(args);
  const bundle = await readBundle(directory);
  if (stage === 'worker') {
    await sendToWorker(bundle, client);
  } else if (stage === 'd1') {
    if (!d1) throw new MigrationError('config_and_database_required');
    // D1へ入れると公開状態になり、取り込みAPIが閉じる。その前にR2とDOが揃っていることを確かめる。
    assertSame(bundle, await readNewSide(bundle, client, null));
    writeTables(d1, bundle, directory);
  } else {
    throw new MigrationError('stage_must_be_worker_or_d1');
  }
  console.log(JSON.stringify({ stage, imported: summarize(bundle), retried: client.failures }, null, 2));
}

if (isMain(import.meta.url)) await runCli(main);
