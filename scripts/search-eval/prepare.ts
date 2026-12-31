// 本番の記憶の写しと、記憶・質問のベクトルを、非公開の作業directoryに作る。手順はREADME.md。
// 使い方: pnpm tsx --tsconfig tsconfig.json scripts/search-eval/prepare.ts <作業directory> <project ID>
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseMemoryString } from '@/lib/markdown/frontmatter';
import type { Memory } from '@/lib/memory/types';
import { embeddingInput, truncateText } from '@/lib/search/embedder';
import { assertProjectId } from '@/lib/slug';

import { assertPrivateDirectory, REPOSITORY_ROOT } from './private-directory';
import type { Question } from './score';
import { questionsHash, type Vectors } from './vectors';

const SOURCE = 'http://127.0.0.1:8791';
const PARALLEL_READS = 10;

async function source(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(SOURCE + path, init);
  // 応答の本文は記憶を含みうるので、messageに入れない。
  if (!response.ok) throw new Error(`${path.split('?')[0]}が失敗しました(HTTP ${response.status})`);
  return response;
}

/** 同じ記憶の古い本文(掃除前のobject)を除き、有効な記憶だけを返す。 */
async function readMemories(projectId: string): Promise<Memory[]> {
  const prefix = `${projectId}/memories/`;
  const objects = await (await source(`/list?prefix=${encodeURIComponent(prefix)}`)).json() as { key: string; uploaded: string }[];
  const latest = new Map<string, Memory>();
  for (let i = 0; i < objects.length; i += PARALLEL_READS) {
    const texts = await Promise.all(objects.slice(i, i + PARALLEL_READS)
      .map(async ({ key }) => (await source(`/get?key=${encodeURIComponent(key)}`)).text()));
    for (const memory of texts.map(parseMemoryString)) {
      const known = latest.get(memory.id);
      if (!known || known.updated_at < memory.updated_at) latest.set(memory.id, memory);
    }
  }
  return [...latest.values()].filter((memory) => (memory.status ?? 'active') === 'active');
}

async function embed(texts: string[]): Promise<{ model: string; vectors: number[][] }> {
  return (await source('/embed', { method: 'POST', body: JSON.stringify({ texts }) })).json() as Promise<{ model: string; vectors: number[][] }>;
}

function writePrivate(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  chmodSync(path, 0o600);
}

async function main(): Promise<void> {
  const [directory, project] = process.argv.slice(2);
  if (!directory || !project) throw new Error('使い方: prepare.ts <作業directory> <project ID>');
  assertPrivateDirectory(directory, REPOSITORY_ROOT);
  const questions = JSON.parse(readFileSync(join(directory, 'questions.json'), 'utf8')) as Question[];
  const memories = await readMemories(assertProjectId(project));
  const documents = await embed(memories.map(embeddingInput));
  // 質問の長さの上限は`DoMemoryRouter`と同じ。
  const queries = await embed(questions.map(({ q }) => truncateText(q, 1000)));
  writePrivate(join(directory, 'memories.json'), memories);
  const vectors: Vectors = {
    model: documents.model,
    memories: documents.vectors,
    questions: queries.vectors,
    questionsHash: questionsHash(questions),
  };
  writePrivate(join(directory, 'vectors.json'), vectors);
  console.log(`記憶 ${memories.length}件、質問 ${questions.length}件`);
}

await main();
