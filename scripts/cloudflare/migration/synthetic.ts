// stagingのリハーサルに使う合成データを、本番の書き出しと同じ変換を通して作る。本番の値は使わない。
// 実行: pnpm exec tsx scripts/cloudflare/migration/synthetic.ts cloudflare/.deploy/migration/<名前> [2]
// 末尾の`2`は、切替を中止したあとの2回目の書き出しに当たるデータ(変更・追加・削除を含む)。
import { createHash } from 'node:crypto';

import { computeHash } from '@/lib/markdown/hash';
import { serializeMemory } from '@/lib/markdown/frontmatter';
import { MemorySchema } from '@/lib/memory/types';

import { isMain, runCli } from './cli';
import { summarize, writeBundle } from './export';
import { buildBundle, MigrationError, type MigrationBundle, type SourceDocument } from './transform';

const AT = '2026-12-01T00:00:00.000Z';
const PREFIX = 'projects';
/** 本番で最も記憶の多いprojectより多くして、索引の作り直しが本番より軽くならないようにする。 */
const MEMORY_COUNTS = { 'rehearsal-a': 70, 'rehearsal-b': 30, 'rehearsal-c': 24, _shared: 6 };
const TELEMETRY_COUNT = 1_500;
const TOKEN_COUNT = 8;

const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function memory(project: string, index: number, variant: 1 | 2): { documents: SourceDocument[]; key: string; text: string } {
  const name = `sample-${String(index).padStart(3, '0')}`;
  const id = `01${digest(`${project}/${name}`).slice(0, 24).toUpperCase()}`;
  const edited = variant === 2 && index % 5 === 0 ? '\n2回目の書き出しまでに編集した行。' : '';
  const value = MemorySchema.parse({
    id, name, description: `合成データの記憶${index}`, type: 'project', tags: ['合成', `組${index % 7}`],
    links: [], supersedes: [], triples: [], entities: [{ name: `概念${index % 9}`, aliases: [] }],
    sources: [{ kind: 'conversation', captured_at: AT }], created_at: AT, updated_at: AT, status: 'active',
    body: `# 記憶${index}\n\n${`移行のリハーサルに使う"合成"データの本文です。検索と索引を確かめます(${index})。\n`.repeat(20 + (index % 40))}${edited}`,
  });
  const text = serializeMemory(value);
  const hash = computeHash(text);
  const key = `${PREFIX}/${project === '_shared' ? '__shared__' : project}/memories/${name}/${hash}.md`;
  return {
    key,
    text,
    documents: [
      { path: `projects/${project}/memories/${id}`, data: {
        id, project_id: project === '_shared' ? '__shared__' : project, name, type: value.type, description: value.description,
        body_chars: value.body.length, content_key: key, content_hash: hash, tags: value.tags, links: [], supersedes: [],
        entities: value.entities, triples: [], status: 'active', created_at: AT, updated_at: AT,
      } },
      { path: `projects/${project}/names/${name}`, data: { memory_id: id, name, content_key: key, content_hash: hash } },
    ],
  };
}

function telemetry(index: number): SourceDocument {
  const ts = new Date(Date.parse('2026-10-01T00:00:00.000Z') + index * 3_600_000);
  return { path: `telemetryEvents/synthetic-${index}`, data: {
    ts: ts.toISOString(), event: 'tool_call', project_id: 'rehearsal-a', session_id: `session-${index % 50}`, user_id: null, tool: 'get_memory',
    kind: 'read', ok: 1, error_code: null, duration_ms: index % 300, result_count: 1, result_chars: 100, maintenance: 0,
    expires_at: { toDate: () => new Date(ts.getTime() + 400 * 86_400_000) },
  } };
}

export function syntheticBundle(variant: 1 | 2): MigrationBundle {
  const documents: SourceDocument[] = [];
  const objects = new Map<string, string>();
  for (const [project, count] of Object.entries(MEMORY_COUNTS)) {
    if (project !== '_shared') {
      documents.push(
        { path: `projects/${project}`, data: { project_id: project, owner_user_id: 'synthetic-user', created_at: AT, updated_at: AT, revision: 1 } },
        { path: `projects/${project}/members/synthetic-user`, data: { project_id: project, user_id: 'synthetic-user', role: 'owner' } },
      );
    }
    // 2回目は先頭の1件を削除し、末尾に1件を足す。
    for (let index = variant; index < count + variant; index += 1) {
      const item = memory(project, index, variant);
      documents.push(...item.documents);
      objects.set(item.key, item.text);
    }
  }
  for (let index = 0; index < TOKEN_COUNT; index += 1) {
    const hash = digest(`synthetic-token-${index}`);
    documents.push({ path: `mcpTokens/${hash}`, data: {
      id: `synthetic-${index}`, user_id: 'synthetic-user', token_hash: hash, token_prefix: 'ltm_', label: `合成'${index}"\n; --`, audience: 'mcp',
      created_at: AT, last_used_at: null, expires_at: null, revoked_at: null,
    } });
  }
  for (let index = 0; index < TELEMETRY_COUNT; index += 1) documents.push(telemetry(index));
  return buildBundle({ documents, objects, prefix: PREFIX });
}

async function main(args: string[]): Promise<void> {
  const [directory, variant = '1', ...rest] = args;
  if (!directory || rest.length > 0 || (variant !== '1' && variant !== '2')) throw new MigrationError('usage: synthetic.ts <directory> [2]');
  const bundle = syntheticBundle(variant === '2' ? 2 : 1);
  await writeBundle(directory, bundle);
  console.log(JSON.stringify(summarize(bundle), null, 2));
}

if (isMain(import.meta.url)) await runCli(main);
