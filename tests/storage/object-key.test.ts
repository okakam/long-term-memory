import { expect, test } from 'vitest';

import { memoryObjectKey, memoryPrefix, normalizePrefix, revisionObjectKey, validateRelativePath } from '@/lib/storage/object-key';

const hash = 'a'.repeat(64);

test.each([
  ['projects', 'projects/demo/'],
  // R2(ProjectStore DO)の形式。先頭に`/`を付けない。
  ['', 'demo/'],
])('prefix(%j)・project・name・hashから決定的なkeyを作る', (prefix, base) => {
  expect(memoryPrefix(prefix, 'demo')).toBe(`${base}memories/`);
  expect(memoryObjectKey(prefix, 'demo', 'note', hash)).toBe(`${base}memories/note/${hash}.md`);
  expect(revisionObjectKey(prefix, 'demo', hash, 'revision-1', hash)).toBe(`${base}maintenance/revisions/${hash}/revision-1-${hash}.md`);
});

test.each(['/absolute.md', '../secret', 'demo/../other/x.md', 'demo/./x.md', 'demo\\x.md', 'demo/x\0.md', ''])('安全でないkey %jを拒否する', (key) => {
  expect(() => validateRelativePath(key)).toThrow('unsafe object key');
});

test('空のprefixは、明示したときだけ許す', () => {
  expect(normalizePrefix('/projects/')).toBe('projects');
  expect(normalizePrefix('', true)).toBe('');
  expect(() => normalizePrefix('')).toThrow('unsafe object key');
});

test('keyの部品にpathの区切りを混ぜられない', () => {
  expect(() => memoryObjectKey('projects', 'demo', 'note', '../hash')).toThrow('invalid content hash');
  expect(() => memoryObjectKey('projects', 'demo', '../note', hash)).toThrow();
  expect(() => memoryPrefix('projects', '../demo')).toThrow();
  expect(() => revisionObjectKey('projects', 'demo', hash, '../../other', hash)).toThrow('unsafe object key');
});
