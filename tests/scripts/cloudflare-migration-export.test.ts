import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { readBundle, readFirestore, writeBundle, type FirestoreRoot } from '../../scripts/cloudflare/migration/export';
import { buildBundle, type SourceDocument } from '../../scripts/cloudflare/migration/transform';
import { source } from './cloudflare-migration-fixture';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'ltm-migration-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

/** Admin SDKと同じく、下位のcollectionだけがある文書も`listDocuments`で返す。 */
function fakeFirestore(documents: SourceDocument[]): FirestoreRoot & { listed: string[] } {
  const byPath = new Map(documents.map((document) => [document.path, document.data]));
  const listed: string[] = [];
  const children = (parent: string) => [...new Set([...byPath.keys()]
    .filter((path) => parent === '' || path.startsWith(`${parent}/`))
    .map((path) => path.slice(parent === '' ? 0 : parent.length + 1).split('/')[0]))];
  const collection = (path: string) => ({
    id: path.split('/').at(-1)!,
    listDocuments: async () => { listed.push(path); return children(path).map((id) => document(`${path}/${id}`)); },
  });
  const document = (path: string) => ({ path, listCollections: async () => children(path).map((id) => collection(`${path}/${id}`)) });
  return {
    listed,
    listCollections: async () => children('').map(collection),
    getAll: async (...refs) => refs.map(({ path }) => ({ ref: { path }, exists: byPath.has(path), data: () => byPath.get(path) })),
  };
}

it('親の文書がない下位collectionも読み、OAuthのcollectionは読まない', async () => {
  const input = source();
  const firestore = fakeFirestore(input.documents);
  const documents = await readFirestore(firestore);
  const expected = input.documents.filter((document) => !document.path.startsWith('oauth'));
  expect(documents.map((document) => document.path).sort()).toEqual(expected.map((document) => document.path).sort());
  expect(firestore.listed.filter((path) => path.startsWith('oauth'))).toEqual([]);
});

it('bundleを0700のdirectoryと0600のfileへ書き、同じ内容で読み戻せる', async () => {
  const bundle = buildBundle(source());
  const target = join(directory, 'nested', 'bundle');
  await writeBundle(target, bundle);
  expect(statSync(target).mode & 0o777).toBe(0o700);
  expect(statSync(join(target, 'bundle.json')).mode & 0o777).toBe(0o600);
  expect(await readBundle(target)).toEqual(bundle);
});

it('同じ内容なら、読み取った項目の順が違っても同じfileになる', async () => {
  const input = source();
  const reversed = {
    ...input,
    documents: [...input.documents].reverse().map(({ path, data }) => ({ path, data: Object.fromEntries(Object.entries(data).reverse()) })),
  };
  const read = async (name: string, value: typeof input) => {
    await writeBundle(join(directory, name), buildBundle(value));
    return readFileSync(join(directory, name, 'bundle.json'), 'utf8');
  };
  expect(await read('second', reversed)).toBe(await read('first', input));
});

it.each([
  ['PATの下位', 'mcpTokens/token-1/extra/one'],
  ['親の文書がない未知のcollectionの下位', 'unknown/missing/extra/one'],
  ['親の文書がない利用履歴の下位', 'telemetryEvents/missing/extra/one'],
])('%sにある文書を黙って落とさない', async (_name, path) => {
  const input = source();
  const documents = [...input.documents, { path, data: { value: 1 } }];
  await expect(readFirestore(fakeFirestore(documents)).then((read) => buildBundle({ ...input, documents: read }))).rejects.toThrow();
});

it('既存のdirectoryも0700に直す', async () => {
  const target = join(directory, 'existing');
  mkdirSync(target, { mode: 0o755 });
  await writeBundle(target, buildBundle(source()));
  expect(statSync(target).mode & 0o777).toBe(0o700);
});

it('書き出し先が空でなければ上書きしない', async () => {
  writeFileSync(join(directory, 'other'), 'x');
  await expect(writeBundle(directory, buildBundle(source()))).rejects.toThrow('directory_not_empty');
});
