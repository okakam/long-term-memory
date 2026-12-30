import { pathToFileURL } from 'node:url';

import { MigrationError } from './transform';

/** testからimportされたときにCLIを動かさないための判定。 */
export function isMain(moduleUrl: string): boolean {
  return process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === moduleUrl;
}

/**
 * 失敗したら決まった理由codeだけを出してexit 1にする。
 * 外部libraryの例外のmessageにはpath・key・project IDが入りうるので、名前だけを出す。
 */
export async function runCli(main: (args: string[]) => Promise<void>): Promise<void> {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const reason = error instanceof MigrationError ? error.code : error instanceof Error ? error.name : 'unknown';
    process.stderr.write(`[migration] ${reason}\n`);
    process.exitCode = 1;
  }
}
