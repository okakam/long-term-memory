import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { assertPrivateDirectory } from '../../scripts/search-eval/private-directory';
import { gate, score, type Question, type Score } from '../../scripts/search-eval/score';
import { assertCurrentVectors, questionsHash } from '../../scripts/search-eval/vectors';

describe('score', () => {
  test('上位5件に正解があれば数え、答えのない質問は返った件数の平均にする', () => {
    const questions: Question[] = [
      { k: 'para', s: 'hold', q: 'q1', a: ['x'] },
      { k: 'word', s: 'hold', q: 'q2', a: ['x', 'y'] },
      { k: 'word', s: 'hold', q: 'q3', a: ['x'] },
      { k: 'none', s: 'hold', q: 'q4', a: [] },
      { k: 'none', s: 'hold', q: 'q5', a: [] },
      { k: 'para', s: 'tune', q: 'q6', a: ['x'] },
    ];
    const results = [
      ['1', '2', '3', '4', 'x'],
      ['y'],
      ['1', '2', '3', '4', '5', 'x'],
      ['1', '2', '3'],
      [],
      ['x'],
    ];
    expect(score(questions, results, 'hold')).toEqual({ hit5: 2, answerable: 3, word: 1, noAnswerAverage: 1.5 });
    expect(score(questions, results, 'tune')).toEqual({ hit5: 1, answerable: 1, word: 0, noAnswerAverage: 0 });
  });
});

describe('gate', () => {
  const base: Score = { hit5: 10, answerable: 42, word: 5, noAnswerAverage: 4 };
  const scores = (change: { hold?: Partial<Score>; new?: Partial<Score>; fallback?: Partial<Score> } = {}) => ({
    current: { hold: base, new: base },
    fallback: { hold: { ...base, ...change.fallback }, new: base },
    semantic: { hold: { ...base, hit5: 25, ...change.hold }, new: { ...base, hit5: 11, ...change.new } },
  });
  const failures = (change?: Parameters<typeof scores>[0]) => gate(scores(change)).filter(({ ok }) => !ok).length;

  test('すべての条件を満たせば合格する', () => {
    expect(failures()).toBe(0);
    expect(failures({ hold: { noAnswerAverage: 12 } })).toBe(0);
  });

  test.each([
    ['確認用の差が15問に届かない', { hold: { hit5: 24 } }],
    ['記憶の語を使う質問の正解が減る', { hold: { word: 4 } }],
    ['新しい質問の、記憶の語を使う質問の正解が減る', { new: { word: 4 } }],
    ['新しい質問の正解が増えない', { new: { hit5: 10 } }],
    ['3文字検索で正解が減る', { fallback: { hit5: 9 } }],
    ['答えのない質問に返す件数が多い', { hold: { noAnswerAverage: 12.1 } }],
  ])('%sと不合格にする', (_label, change) => {
    expect(failures(change)).toBe(1);
  });
});

describe('assertCurrentVectors', () => {
  const questions: Question[] = [
    { k: 'para', s: 'new', q: 'q1', a: ['x'] },
    { k: 'para', s: 'new', q: 'q2', a: ['x'] },
  ];
  const vectors = { model: 'm', memories: [[1]], questions: [[1], [1]], questionsHash: questionsHash(questions) };

  test('ベクトルを作ったときと同じ質問なら通す', () => {
    expect(() => assertCurrentVectors(vectors, 1, questions)).not.toThrow();
    // 正解の記憶名は、ベクトルに影響しない。
    expect(() => assertCurrentVectors(vectors, 1, questions.map((question) => ({ ...question, a: ['y'] })))).not.toThrow();
  });

  test('ベクトルを作ったあとに、質問の文か順序が変わっていれば拒否する', () => {
    const edited = [{ ...questions[0]!, q: 'q1 edited' }, questions[1]!];
    for (const changed of [edited, [...questions].reverse()]) {
      expect(() => assertCurrentVectors(vectors, 1, changed)).toThrow('prepare.tsをやり直してください');
    }
  });

  test('件数が違えば拒否する', () => {
    expect(() => assertCurrentVectors(vectors, 2, questions)).toThrow('prepare.tsをやり直してください');
    expect(() => assertCurrentVectors({ ...vectors, questions: [[1]] }, 1, questions)).toThrow('prepare.tsをやり直してください');
  });
});

describe('assertPrivateDirectory', () => {
  let work: string;
  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), 'search-eval-')));
    mkdirSync(join(work, 'repo/inside'), { recursive: true });
    mkdirSync(join(work, 'repo-private'));
    symlinkSync(join(work, 'repo/inside'), join(work, 'link'));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  test('リポジトリの中のdirectoryを拒否する', () => {
    const root = join(work, 'repo');
    for (const path of ['repo', 'repo/inside', 'link']) {
      expect(() => assertPrivateDirectory(join(work, path), root), path).toThrow('リポジトリの外');
    }
    expect(() => assertPrivateDirectory(join(work, 'repo-private'), root)).not.toThrow();
  });
});
