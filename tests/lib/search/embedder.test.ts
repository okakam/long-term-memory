import { expect, test } from 'vitest';

import { embeddingInput, EmbeddingError, truncateText } from '@/lib/search/embedder';

test('名前・説明・本文を改行でつなぐ', () => {
  expect(embeddingInput({ name: 'n', description: 'd', body: 'b' })).toBe('n\nd\nb');
});

test('6,000文字で切り、絵文字を途中で切らない', () => {
  const input = embeddingInput({ name: 'n', description: 'd', body: '🎉'.repeat(7000) });
  expect([...input]).toHaveLength(6000);
  expect(input.isWellFormed()).toBe(true);
  expect(truncateText('a🎉b', 2)).toBe('a🎉');
  expect(truncateText('ab', 2)).toBe('ab');
});

test('EmbeddingErrorは理由だけを持つ', () => {
  expect(new EmbeddingError('limit')).toMatchObject({ name: 'EmbeddingError', reason: 'limit', message: 'limit' });
});
