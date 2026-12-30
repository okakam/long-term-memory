import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, test } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../../..');

interface PackageJson { dependencies: Record<string, string>; scripts: Record<string, string> }

function packageJson(path: string): PackageJson {
  return JSON.parse(readFileSync(resolve(repoRoot, path), 'utf8')) as PackageJson;
}

test('reactとreact-domは同じ版に固定する', () => {
  const { react, 'react-dom': reactDom } = packageJson('cloudflare/package.json').dependencies;
  expect(react).toMatch(/^\d+\.\d+\.\d+$/);
  expect(reactDom).toBe(react);
});

// 開発コンテナは`NODE_ENV=development`を設定している。viteはそれを優先し、開発用のReactとソースの絶対pathを含むbundleを作る。
test('build:webは環境のNODE_ENVによらずproductionでbuildする', () => {
  expect(packageJson('cloudflare/package.json').scripts['build:web']).toMatch(/^NODE_ENV=production vite build /);
});
