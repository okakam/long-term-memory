import { createHash } from 'node:crypto';

import type { Question } from './score';

export interface Vectors {
  model: string;
  memories: number[][];
  questions: number[][];
  /** ベクトルを作ったときの質問の`questionsHash`。 */
  questionsHash: string;
}

/** ベクトルに影響する、質問の文と順序だけのhash。 */
export function questionsHash(questions: Question[]): string {
  return createHash('sha256').update(JSON.stringify(questions.map(({ q }) => q))).digest('hex');
}

/** 質問を書き換えたあとに、古いベクトルのまま判定させない。 */
export function assertCurrentVectors(vectors: Vectors, memoryCount: number, questions: Question[]): void {
  const current = vectors.memories.length === memoryCount
    && vectors.questions.length === questions.length
    && vectors.questionsHash === questionsHash(questions);
  if (!current) throw new Error('vectors.jsonが、今の記憶か質問と合いません。prepare.tsをやり直してください');
}
