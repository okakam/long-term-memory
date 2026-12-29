import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, test } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../../..');

function dependencies(path: string): Record<string, string> {
  return (JSON.parse(readFileSync(resolve(repoRoot, path), 'utf8')) as { dependencies: Record<string, string> }).dependencies;
}

// ルートのcomponentをSPAのReactで動かすので、片方だけを更新すると、検証していない組み合わせになる。
test.each(['react', 'react-dom'])('ルートとcloudflare/の%sは同じ版に固定する', (name) => {
  const version = dependencies('package.json')[name];
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(dependencies('cloudflare/package.json')[name]).toBe(version);
});
