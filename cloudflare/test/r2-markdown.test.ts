import { env } from 'cloudflare:workers';
import { describe, expect, test } from 'vitest';

import { computeHash } from '@/lib/markdown/hash';
import { R2MarkdownStore } from '../src/storage/r2-markdown';

let counter = 0;
const uniqueProject = () => `r2-test-${counter++}`;

describe('R2MarkdownStore', () => {
  test('write/read/head/list/removeとUTF-8のbyte sizeを扱う', async () => {
    const project = uniqueProject();
    const store = new R2MarkdownStore(env.MARKDOWN, { projectId: project });
    const text = '本文𠮷\n';
    const hash = computeHash(text);
    const key = `${project}/memories/example/${hash}.md`;

    const written = await store.write(key, text, { contentHash: hash });
    expect(written).toMatchObject({ key, size: new TextEncoder().encode(text).byteLength, sha256: hash });
    expect(written.etag).toEqual(expect.any(String));
    expect(written.updatedAt).toBeInstanceOf(Date);
    expect(await store.read(key)).toBe(text);
    expect(await store.readIfExists(key)).toBe(text);
    expect(await store.head(key)).toMatchObject({ key, sha256: hash, etag: written.etag });
    expect((await store.list(`${project}/memories/`)).map((object) => object.key)).toEqual([key]);

    await store.remove(key);
    await expect(store.read(key)).rejects.toThrow(/not found/);
    expect(await store.readIfExists(key)).toBeNull();
    await expect(store.head(key)).rejects.toThrow(/not found/);
    await expect(store.remove(key)).resolves.toBeUndefined();
    expect(await store.list(`${project}/memories/`)).toEqual([]);
  });

  test('overwrite=falseの既存keyへの書き込みを拒否し、overwrite=trueなら置き換える', async () => {
    const project = uniqueProject();
    const store = new R2MarkdownStore(env.MARKDOWN, { projectId: project });
    const key = `${project}/memories/a/x.md`;
    await store.write(key, 'one');
    await expect(store.write(key, 'two')).rejects.toThrow('r2 precondition failed');
    expect(await store.read(key)).toBe('one');
    await store.write(key, 'three', { overwrite: true });
    expect(await store.read(key)).toBe('three');
  });

  test('ifMatchはetagが一致したときだけ書き込む', async () => {
    const project = uniqueProject();
    const store = new R2MarkdownStore(env.MARKDOWN, { projectId: project });
    const key = `${project}/memories/a/x.md`;
    const first = await store.write(key, 'one');
    await expect(store.write(key, 'two', { ifMatch: 'not-the-etag' })).rejects.toThrow('r2 precondition failed');
    await store.write(key, 'three', { ifMatch: first.etag });
    expect(await store.read(key)).toBe('three');
  });

  test('contentHashが本文のsha256と違えば書き込まない', async () => {
    const project = uniqueProject();
    const store = new R2MarkdownStore(env.MARKDOWN, { projectId: project });
    const key = `${project}/memories/a/x.md`;
    await expect(store.write(key, 'body', { contentHash: computeHash('other') })).rejects.toThrow(/SHA-256/);
    await expect(store.read(key)).rejects.toThrow(/not found/);
  });

  test('listはprefixの境界を守り、複数pageを読み切る', async () => {
    const project = uniqueProject();
    const store = new R2MarkdownStore(env.MARKDOWN, { projectId: project });
    const keys = Array.from({ length: 1005 }, (_, i) => `${project}/memories/m/${String(i).padStart(4, '0')}.md`);
    for (let i = 0; i < keys.length; i += 50) {
      await Promise.all(keys.slice(i, i + 50).map((key) => env.MARKDOWN.put(key, 'x')));
    }
    await env.MARKDOWN.put(`${project}/memories-other/x.md`, 'x');
    const listed = await store.list(`${project}/memories/`);
    expect(listed).toHaveLength(1005);
    expect(listed.at(-1)!.key).toBe(keys.at(-1));
  });

  test('projectのscope外と不正なkeyを拒否する', async () => {
    const project = uniqueProject();
    const store = new R2MarkdownStore(env.MARKDOWN, { projectId: project });
    await expect(store.read('other/memories/a/x.md')).rejects.toThrow('outside configured scope');
    await expect(store.write(`${project}/../other/x.md`, 'x')).rejects.toThrow('unsafe object key');
    await expect(store.write(`/${project}/x.md`, 'x')).rejects.toThrow('unsafe object key');
    await expect(store.list('other/')).rejects.toThrow('outside configured scope');
  });
});
