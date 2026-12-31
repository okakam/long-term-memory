import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const REPOSITORY_ROOT = resolve(import.meta.dirname, '../..');

/** 質問・記憶の写し・ベクトルを、公開リポジトリの中に置かせない。 */
export function assertPrivateDirectory(directory: string, repositoryRoot: string): void {
  const path = relative(realpathSync(repositoryRoot), realpathSync(directory));
  const outside = path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path);
  if (!outside) throw new Error('作業directoryはリポジトリの外に置いてください');
}
