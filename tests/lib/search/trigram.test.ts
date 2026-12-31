import { expect, test } from 'vitest';

import { trigramMatch } from '@/lib/search/trigram';

test('日本語は3文字ずつに分け、ひらがなだけの3文字を除く', () => {
  expect(trigramMatch('検索の速さについて')).toBe('"検索の" OR "索の速" OR "の速さ" OR "速さに"');
});

test('英数字の語は分けず、3文字未満の語と重複を除く', () => {
  expect(trigramMatch('deploy D1 Deploy 手順書')).toBe('"deploy" OR "手順書"');
});

test('質問は先頭1,000文字だけを使う', () => {
  expect(trigramMatch(`${'あ'.repeat(1000)}手順書`)).toBeNull();
});

test.each(['', '---', '🎉🎉🎉', 'D1', '検索', 'について'])('候補がなければnull: %s', (query) => {
  expect(trigramMatch(query)).toBeNull();
});
