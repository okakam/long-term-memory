import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';

import { expect, test } from 'vitest';

import { WORKERS_SAFE_MODULES } from '@/lib/workers-safe';

const repoRoot = resolve(import.meta.dirname, '../..');
const NODE_ONLY = /^(better-sqlite3|firebase-admin|@google-cloud\/|next(\/|$)|node:(fs|os|path|dns|http|https|stream|url|zlib|child_process)(\/|$))/;
const IMPORT = /(?:^|\n)\s*(import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function resolveLocal(spec: string, from: string): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = join(repoRoot, 'src', spec.slice(2));
  else if (spec.startsWith('.')) base = normalize(join(dirname(from), spec));
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && !candidate.endsWith('/')) {
      try { readFileSync(candidate); return candidate; } catch { /* directory */ }
    }
  }
  return null;
}

/** entryから値importを再帰的にたどり、Node専用moduleへのimportを経路つきで返す。 */
function nodeOnlyImports(entry: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const stack: Array<{ file: string; path: string[] }> = [{ file: join(repoRoot, entry), path: [entry] }];
  while (stack.length > 0) {
    const { file, path } = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(IMPORT)) {
      if (match[2]) continue; // import type / export type
      const spec = match[3] ?? match[4]!;
      const local = resolveLocal(spec, file);
      if (local) stack.push({ file: local, path: [...path, relative(repoRoot, local)] });
      else if (NODE_ONLY.test(spec)) found.push(`${spec} (${path.join(' > ')})`);
    }
  }
  return found;
}

test.each(WORKERS_SAFE_MODULES)('%s はNode専用moduleを値としてimportしない', (entry) => {
  expect(existsSync(join(repoRoot, entry))).toBe(true);
  expect(nodeOnlyImports(entry)).toEqual([]);
});

/** `cloudflare/src`の`.ts`を再帰的に列挙する。 */
function workerSources(dir = join(repoRoot, 'cloudflare/src')): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return workerSources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

test('cloudflare/srcが値としてimportする`@/lib`のmoduleは、すべてWORKERS_SAFE_MODULESに載っている', () => {
  const listed = new Set<string>(WORKERS_SAFE_MODULES);
  const missing = new Set<string>();
  for (const file of workerSources()) {
    for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      if (match[2]) continue; // import type / export type
      const spec = match[3] ?? match[4]!;
      if (!spec.startsWith('@/lib/')) continue;
      const local = resolveLocal(spec, file);
      expect(local, `${spec} (${relative(repoRoot, file)})`).not.toBeNull();
      const modulePath = relative(repoRoot, local!);
      if (!listed.has(modulePath)) missing.add(`${modulePath} (${relative(repoRoot, file)})`);
    }
  }
  expect([...missing].sort()).toEqual([]);
});
