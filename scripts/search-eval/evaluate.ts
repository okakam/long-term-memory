// 今の検索・AIなしの検索・意味検索を、同じ写しで比べる。手順はREADME.md。
// 使い方: pnpm tsx --tsconfig tsconfig.json scripts/search-eval/evaluate.ts <作業directory>
// 出力は点数と条件の合否だけにし、質問・記憶名・本文を出さない。条件を1つでも満たさなければ、終了codeを1にする。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Memory } from '@/lib/memory/types';
import { saveEmbedding } from '@/lib/search/embedding-store';

import { hashOf, openMemoryService } from '../../tests/contracts/memory-fixture';
import { localServiceEnv } from '../../tests/support/local-service-env';
import { assertPrivateDirectory, REPOSITORY_ROOT } from './private-directory';
import { gate, score, type Method, type Question } from './score';

const PROJECT = 'project';
const METHODS: Method[] = ['current', 'fallback', 'semantic'];

interface Vectors {
  model: string;
  memories: number[][];
  questions: number[][];
}

function read<T>(directory: string, name: string): T {
  return JSON.parse(readFileSync(join(directory, name), 'utf8')) as T;
}

async function main(): Promise<void> {
  const [directory] = process.argv.slice(2);
  if (!directory) throw new Error('使い方: evaluate.ts <作業directory>');
  assertPrivateDirectory(directory, REPOSITORY_ROOT);
  const questions = read<Question[]>(directory, 'questions.json');
  const memories = read<Memory[]>(directory, 'memories.json');
  const vectors = read<Vectors>(directory, 'vectors.json');
  if (vectors.memories.length !== memories.length || vectors.questions.length !== questions.length) {
    throw new Error('vectors.jsonの件数が、記憶か質問の件数と違います。prepare.tsをやり直してください');
  }
  const names = new Set(memories.map(({ name }) => name));
  const missing = questions.filter(({ a }) => a.length > 0 && !a.some((name) => names.has(name))).length;
  if (missing > 0) console.log(`注意: 正解の記憶が写しにない質問が${missing}件あります`);

  const results: Record<Method, string[][]> = { current: [], fallback: [], semantic: [] };
  await localServiceEnv.run(async (deps) => {
    const { service, index } = await openMemoryService(deps, [PROJECT]);
    for (const [i, memory] of memories.entries()) {
      const { name, description, type, body, tags, links, entities, triples, supersedes } = memory;
      const saved = await service.save(PROJECT, { name, description, type, body, tags, links, entities, triples, supersedes });
      // 新しさも順位に使うので、元の更新日時へ戻す。
      await index.exec('UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?', [memory.created_at, memory.updated_at, saved.id]);
      const contentHash = await hashOf(service, saved);
      await saveEmbedding(index, { memoryId: saved.id, model: vectors.model, contentHash, inputHash: contentHash, vector: Float32Array.from(vectors.memories[i]!) });
    }
    for (const [i, { q, e }] of questions.entries()) {
      const options = { queryEntities: e };
      const queryVector = { model: vectors.model, vector: Float32Array.from(vectors.questions[i]!) };
      // `lexicalRows`は、意味検索と3文字検索を加える前の検索と同じ結果を返す。
      results.current.push((await service['lexicalRows'](PROJECT, q, options)).map(({ name }) => name));
      results.fallback.push((await service.searchAssociative(PROJECT, q, options)).map(({ name }) => name));
      results.semantic.push((await service.searchAssociative(PROJECT, q, { ...options, queryVector })).map(({ name }) => name));
    }
  });

  for (const set of ['tune', 'hold', 'new'] as const) {
    console.table(Object.fromEntries(METHODS.map((method) => [`${set} ${method}`, score(questions, results[method], set)])));
  }
  const byMethod = (method: Method) => ({ hold: score(questions, results[method], 'hold'), new: score(questions, results[method], 'new') });
  const checks = gate({ current: byMethod('current'), fallback: byMethod('fallback'), semantic: byMethod('semantic') });
  for (const { name, ok } of checks) console.log(`${ok ? '合格  ' : '不合格'} ${name}`);
  if (checks.some(({ ok }) => !ok)) process.exitCode = 1;
}

await main();
