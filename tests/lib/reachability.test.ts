import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';

import { expect, test } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../..');
// 型だけのimport・export、副作用だけのimport、動的importを含む。
const IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function read(file: string): string {
  return readFileSync(join(repoRoot, file), 'utf8');
}

/** Gitで管理している`.ts`・`.tsx`のうち、実在するfile(リポジトリ相対path)。 */
function trackedFiles(dirs: string[]): string[] {
  return execFileSync('git', ['ls-files', '--', ...dirs], { cwd: repoRoot, encoding: 'utf8' })
    .split('\n')
    .filter((file) => /\.tsx?$/.test(file) && existsSync(join(repoRoot, file)));
}

function resolveLocal(spec: string, from: string): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = join('src', spec.slice(2));
  else if (spec.startsWith('.')) base = normalize(join(dirname(from), spec));
  else return null;
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')];
  return candidates.find((file) => statSync(join(repoRoot, file), { throwIfNoEntry: false })?.isFile()) ?? null;
}

/** `entries`からimportをたどって届くfile(`entries`を含む)。 */
function reachableFrom(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...entries];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.tsx?$/.test(file)) continue;
    for (const match of read(file).matchAll(IMPORT)) {
      const local = resolveLocal(match[1] ?? match[2]!, file);
      if (local) stack.push(relative(repoRoot, join(repoRoot, local)));
    }
  }
  return seen;
}

test('src/libのmoduleは、Worker・SPA・scriptsのどれかから使われている', () => {
  // workers-safe.tsは、testが読む一覧である。
  const entries = trackedFiles(['cloudflare/src', 'cloudflare/web/src', 'scripts']);
  expect(entries.length).toBeGreaterThan(50);
  const reachable = reachableFrom(entries);
  const unused = trackedFiles(['src/lib']).filter((file) => !reachable.has(file));
  expect(unused).toEqual(['src/lib/workers-safe.ts']);
});

test('src/libとscriptsは、消したNode版の依存をimportしない', () => {
  const pattern = /['"](?:better-sqlite3|firebase-admin|@google-cloud\/)[^'"]*['"]/;
  expect(trackedFiles(['src/lib', 'scripts']).filter((file) => pattern.test(read(file)))).toEqual([]);
});
