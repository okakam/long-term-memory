import { expect, it } from 'vitest';

import { buildBundle, canonicalJson, MigrationError, rewriteContentKey, type SourceDocument } from '../../scripts/cloudflare/migration/transform';
import { key, sha256, source, telemetry } from './cloudflare-migration-fixture';

const AT = '2026-12-01T00:00:00.000Z';

function codeOf(run: () => unknown): string | null {
  try { run(); return null; } catch (error) {
    expect(error).toBeInstanceOf(MigrationError);
    // messageにpathやkeyを出さない。
    expect((error as MigrationError).message).toBe((error as MigrationError).code);
    return (error as MigrationError).code;
  }
}
const withDocuments = (...extra: SourceDocument[]) => { const input = source(); input.documents.push(...extra); return input; };

it('content_keyからprefixを外す(memories・names・revisions・tombstones)', () => {
  const bundle = buildBundle(source());
  const keys = bundle.projects.alpha.filter((d) => 'content_key' in d.data).map((d) => [d.path.split('/').at(-2), d.data.content_key]);
  expect(Object.fromEntries(keys)).toEqual({
    memories: `alpha/memories/note/${sha256('本文"引用"\n2行目')}.md`,
    names: `alpha/memories/note/${sha256('本文"引用"\n2行目')}.md`,
    revisions: `alpha/maintenance/revisions/${'a'.repeat(64)}/rev1-${sha256('古い本文')}.md`,
    tombstones: `alpha/memories/gone/${sha256('削除した本文')}.md`,
  });
  const live = keys.filter(([collection]) => collection !== 'tombstones');
  expect(bundle.objects.map((object) => object.key)).toEqual([...new Set(live.map(([, value]) => value))].sort());
  expect(bundle.objects.every((object) => object.sha256 === sha256(object.text))).toBe(true);
});

it('複数segmentのprefixと、前後に/があるprefixを扱う', () => {
  expect(rewriteContentKey('a/b/alpha/memories/n/x.md', '/a/b/', 'alpha')).toBe('alpha/memories/n/x.md');
});

it('tombstoneの文書IDを新しいkeyから計算し直す', () => {
  const tombstone = buildBundle(source()).projects.alpha.find((d) => d.path.includes('/tombstones/'))!;
  expect(tombstone.path).toBe(`projects/alpha/tombstones/${sha256(String(tombstone.data.content_key))}`);
});

it('共有領域は文書pathが_shared、projectのkeyが__shared__になり、project文書がなくてもよい', () => {
  const bundle = buildBundle(source());
  expect(Object.keys(bundle.projects)).toEqual(['__shared__', 'alpha']);
  expect(bundle.projects.__shared__.map((d) => d.path)).toEqual(['projects/_shared/curationRuns/r1', 'projects/_shared/curationRuns/r1/pages/p1']);
  expect(bundle.auth.projects).toEqual([{ project_id: 'alpha', owner_user_id: 'u1', created_at: AT, updated_at: AT }]);
  expect(bundle.auth.members).toEqual([{ project_id: 'alpha', user_id: 'u1', role: 'owner' }]);
  expect(bundle.auth.tokens).toHaveLength(1);
});

it.each([
  ['project文書がない', { path: 'projects/beta/members/u1', data: { project_id: 'beta', user_id: 'u1', role: 'owner' } }, 'project_document_missing'],
  ['知らない下位collection', { path: 'projects/alpha/newThing/x', data: {} }, 'unknown_collection'],
  ['知らない入れ子collection', { path: 'projects/alpha/names/note/pages/x', data: {} }, 'unknown_collection'],
  ['知らない最上位collection', { path: 'newThing/x', data: {} }, 'unknown_collection'],
  ['content_key以外のGCS key', { path: 'projects/alpha/maintenanceEvents/e1', data: { nested: [{ extra: key('alpha', 'note', 'x') }] } }, 'unexpected_object_key'],
  ['利用履歴のGCS key', { ...telemetry('z', AT), data: { ...telemetry('z', AT).data, session_id: key('alpha', 'note', 'x') } }, 'unexpected_object_key'],
  ['別projectのkey', { path: 'projects/alpha/names/other', data: { content_key: key('beta', 'n', 'x') } }, 'foreign_object_key'],
  ['prefixのないkey', { path: 'projects/alpha/names/other', data: { content_key: `alpha/memories/n/${sha256('x')}.md` } }, 'foreign_object_key'],
  ['本文がない', { path: 'projects/alpha/names/other', data: { content_key: key('alpha', 'n', 'x') } }, 'object_missing'],
  ['JSONにできない値', { path: 'projects/alpha/maintenanceEvents/e1', data: { at: { toDate: () => new Date() } } }, 'unsupported_value'],
  ['有限でない数', { path: 'projects/alpha/maintenanceEvents/e1', data: { n: Number.NaN } }, 'unsupported_value'],
  ['project_idの不一致', { path: 'projects/alpha/members/u2', data: { project_id: 'beta', user_id: 'u2', role: 'member' } }, 'invalid_record'],
  ['利用履歴のexpires_atがない', { path: 'telemetryEvents/z', data: { ts: AT } }, 'invalid_record'],
] as Array<[string, SourceDocument, string]>)('%sなら失敗する', (_name, document, code) => {
  expect(codeOf(() => buildBundle(withDocuments(document)))).toBe(code);
});

it('本文のhashがkey又はcontent_hashと違えば失敗する', () => {
  const broken = source();
  broken.objects.set([...broken.objects.keys()][0], '書き換わった本文');
  expect(codeOf(() => buildBundle(broken))).toBe('object_hash_mismatch');
  const mismatch = source();
  mismatch.documents.find((d) => d.path.endsWith('/memories/m1'))!.data.content_hash = 'b'.repeat(64);
  expect(codeOf(() => buildBundle(mismatch))).toBe('object_hash_mismatch');
});

it('OAuthのcollectionは移行しない', () => {
  expect(JSON.stringify(buildBundle(source()))).not.toContain('OAUTH-MARKER');
});

it('参照されない本文は移さず、数だけ残す', () => {
  const input = source();
  input.objects.set(key('alpha', 'orphan', 'x'), 'x');
  const bundle = buildBundle(input);
  expect(bundle.unreferencedObjects).toBe(1);
  expect(bundle.objects).toHaveLength(2);
});

it('tombstoneだけが指す本文が残っていても、削除済みの記憶なので移さない', () => {
  const input = source();
  input.objects.set(key('alpha', 'gone', '削除した本文'), '削除した本文');
  const bundle = buildBundle(input);
  expect(bundle.unreferencedObjects).toBe(1);
  expect(JSON.stringify(bundle.objects)).not.toContain('削除した本文');
});

it('利用履歴はts・文書ID順に-N〜-1のidを持ち、expires_atはISO文字列になる', () => {
  const rows = buildBundle(source()).telemetry;
  expect(rows.map((row) => [row.id, row.session_id])).toEqual([[-3, 'c'], [-2, 'a'], [-1, 'b']]);
  expect(rows[0].expires_at).toBe('2028-01-01T00:00:00.000Z');
});

it('user_idのない古い利用履歴はnullで補い、知らないfieldがあれば失敗する', () => {
  const old = telemetry('z', AT);
  delete old.data.user_id;
  expect(buildBundle(withDocuments(old)).telemetry.find((row) => row.session_id === 'z')!.user_id).toBeNull();
  const extra = telemetry('z', AT);
  extra.data.body = 'x';
  expect(codeOf(() => buildBundle(withDocuments(extra)))).toBe('invalid_record');
});

it('canonicalJsonはobjectのkey順だけを無視する', () => {
  expect(canonicalJson({ b: [2, 1], a: { d: null, c: 'x' } })).toBe('{"a":{"c":"x","d":null},"b":[2,1]}');
});
