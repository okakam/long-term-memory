import { expect, it } from 'vitest';

import { summarize } from '../../scripts/cloudflare/migration/export';
import { syntheticBundle } from '../../scripts/cloudflare/migration/synthetic';

it('本番以上の件数の合成データを、毎回同じ内容で作る', () => {
  const bundle = syntheticBundle(1);
  expect(summarize(bundle)).toMatchObject({ projects: 3, members: 3, memories: 130, names: 130, objects: 130, tokens: 8, telemetry: 1500 });
  // 1 projectの記憶数は、本番で最も多いprojectを下回らない(索引の作り直しの負荷が最大になる)。
  expect(bundle.projects['rehearsal-a'].filter(({ path }) => path.includes('/memories/'))).toHaveLength(70);
  expect(syntheticBundle(1)).toEqual(bundle);
});

it('2回目の書き出しに当たるデータは、変更・追加・削除を含む', () => {
  const keys = (variant: 1 | 2) => new Set(syntheticBundle(variant).objects.map(({ key }) => key));
  const [first, second] = [keys(1), keys(2)];
  expect([...first].some((key) => !second.has(key))).toBe(true);
  expect([...second].some((key) => !first.has(key))).toBe(true);
  expect([...second].some((key) => first.has(key))).toBe(true);
});
