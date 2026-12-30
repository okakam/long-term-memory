import { describe, expect, it, vi } from 'vitest';

import { MigrationClient } from '../../scripts/cloudflare/migration/client';
import { compare, type NewSide } from '../../scripts/cloudflare/migration/compare';
import { buildBundle } from '../../scripts/cloudflare/migration/transform';
import { sendToWorker } from '../../scripts/cloudflare/migration/import';
import { source } from './cloudflare-migration-fixture';

const bundle = buildBundle(source());
const memories = (project: string) => bundle.projects[project].filter((d) => /^projects\/[^/]+\/memories\/[^/]+$/.test(d.path)).length;

function same(): NewSide {
  return structuredClone({
    objects: new Map(bundle.objects.map((object) => [object.key, object.sha256])),
    documents: new Map(Object.entries(bundle.projects)),
    index: new Map(Object.keys(bundle.projects).map((project) => [project, { documents: memories(project), indexed: memories(project) }])),
    tables: {
      projects: bundle.auth.projects, project_members: bundle.auth.members, mcp_tokens: bundle.auth.tokens, telemetry_events: bundle.telemetry,
    },
  }) as unknown as NewSide;
}

describe('compare', () => {
  it('同じなら差がない。objectのkey順の違いと、読まなかった表は差にしない', () => {
    const actual = same();
    actual.documents.get('alpha')![0].data = Object.fromEntries(Object.entries(actual.documents.get('alpha')![0].data).reverse());
    expect(compare(bundle, actual)).toEqual([]);
    actual.tables = null;
    expect(compare(bundle, actual)).toEqual([]);
  });

  it('本文の欠け・余分・変更を数える', () => {
    const actual = same();
    const [first, second] = [...actual.objects.keys()];
    actual.objects.delete(first);
    actual.objects.set(second, 'x');
    actual.objects.set('alpha/memories/extra/x.md', 'x');
    expect(compare(bundle, actual)).toEqual([{ target: 'objects', missing: 1, extra: 1, changed: 1 }]);
  });

  it('文書の欠け・余分・変更を数え、1つのprojectが丸ごとなくても見つける', () => {
    const actual = same();
    const documents = actual.documents.get('alpha')!;
    documents[0].data = { ...documents[0].data, revision: 99 };
    documents.pop();
    documents.push({ path: 'projects/alpha/names/extra', data: {} });
    expect(compare(bundle, actual)).toEqual([{ target: 'documents', missing: 1, extra: 1, changed: 1 }]);
    actual.documents.delete('alpha');
    expect(compare(bundle, actual)).toEqual([{ target: 'documents', missing: bundle.projects.alpha.length, extra: 0, changed: 0 }]);
  });

  it('索引の件数が記憶の文書数と違えば見つける', () => {
    const actual = same();
    actual.index.set('alpha', { documents: 1, indexed: 0 });
    expect(compare(bundle, actual)).toEqual([{ target: 'index', missing: 0, extra: 0, changed: 1 }]);
  });

  it.each(['projects', 'project_members', 'mcp_tokens', 'telemetry_events'] as const)('%sの欠け・余分・変更を数える', (table) => {
    const missing = same();
    missing.tables![table].pop();
    expect(compare(bundle, missing)).toEqual([{ target: table, missing: 1, extra: 0, changed: 0 }]);
    const extra = same();
    extra.tables![table].push({ id: 'x', project_id: 'x', user_id: 'x' });
    expect(compare(bundle, extra)).toEqual([{ target: table, missing: 0, extra: 1, changed: 0 }]);
    const changed = same();
    Object.assign(changed.tables![table][0] as object, { created_at: 'x', role: 'x', ts: 'x' });
    expect(compare(bundle, changed)).toEqual([{ target: table, missing: 0, extra: 0, changed: 1 }]);
  });
});

describe('MigrationClient', () => {
  const reply = (status: number, json: unknown = {}) => new Response(JSON.stringify(json), { status });
  const client = (fetcher: typeof fetch) => new MigrationClient('https://ltm.example.test', 't'.repeat(32), { fetch: fetcher, retryDelayMs: 0 });

  it('Bearerと同じoriginのOriginを付ける', async () => {
    const fetcher = vi.fn(async () => reply(200, { written: 1 }));
    await client(fetcher as unknown as typeof fetch).putObjects([]);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ltm.example.test/api/migration/objects');
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('origin')).toBe('https://ltm.example.test');
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${'t'.repeat(32)}`);
  });

  it('通信の失敗と5xxは3回まで試し、4xxはすぐ止める', async () => {
    const recovering = vi.fn().mockRejectedValueOnce(new TypeError('x')).mockResolvedValueOnce(reply(503)).mockResolvedValueOnce(reply(200, { written: 0 }));
    await client(recovering).putObjects([]);
    expect(recovering).toHaveBeenCalledTimes(3);
    const failing = vi.fn(async () => reply(500));
    await expect(client(failing as unknown as typeof fetch).putObjects([])).rejects.toThrow('http_500');
    expect(failing).toHaveBeenCalledTimes(3);
    const closed = vi.fn(async () => reply(409));
    await expect(client(closed as unknown as typeof fetch).putObjects([])).rejects.toThrow('http_409');
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('途中で成功したrequestも、やり直した理由と回数を残す', async () => {
    const recovering = vi.fn().mockRejectedValueOnce(new TypeError('x')).mockResolvedValueOnce(reply(503)).mockImplementation(async () => reply(200));
    const target = client(recovering);
    await target.putObjects([]);
    expect(target.failures).toEqual({ network_error: 1, http_503: 1 });
    await target.putObjects([]);
    expect(target.failures).toEqual({ network_error: 1, http_503: 1 });
  });

  it('HTTPSかloopback以外のURLと、短いtokenを拒否する', () => {
    expect(() => new MigrationClient('http://example.test', 't'.repeat(32))).toThrow('invalid_url');
    expect(() => new MigrationClient('https://example.test/path', 't'.repeat(32))).toThrow('invalid_url');
    expect(() => new MigrationClient('http://localhost:8787', 't'.repeat(32))).not.toThrow();
    expect(() => new MigrationClient('https://example.test', 'short')).toThrow('LTM_MIGRATION_TOKEN_required');
  });
});

it('sendToWorkerは本文をすべて送ってから文書を送り、索引の件数が合わなければ失敗する', async () => {
  const calls: string[] = [];
  const target = (indexed: number) => ({
    putObjects: async () => { calls.push('objects'); },
    putDocuments: async (project: string) => { calls.push(`documents:${project}`); },
    reindex: async (project: string) => { calls.push(`reindex:${project}`); return { documents: 1, indexed }; },
  });
  await sendToWorker(bundle, target(1));
  expect(calls).toEqual(['objects', 'documents:__shared__', 'reindex:__shared__', 'documents:alpha', 'reindex:alpha']);
  await expect(sendToWorker(bundle, target(0))).rejects.toThrow('index_incomplete');
});
