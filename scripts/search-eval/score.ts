export interface Question {
  /** `para`言い換え、`kw`単語で区切ったもの、`en`英語、`word`記憶の語をそのまま使うもの、`none`答えのないもの。 */
  k: 'para' | 'kw' | 'en' | 'word' | 'none';
  /** `tune`調整用、`hold`確認用、`new`実装後に足した質問。 */
  s: 'tune' | 'hold' | 'new';
  q: string;
  /** 正解の記憶名。どれか1つが見つかればよい。 */
  a: string[];
  /** `query_entities`。 */
  e?: string[];
}

export interface Score {
  /** 上位5件に正解が入った質問の数。 */
  hit5: number;
  /** 答えのある質問の数。 */
  answerable: number;
  /** `hit5`のうち、記憶の語をそのまま使う質問の数。 */
  word: number;
  /** 答えのない質問に返した件数の平均。 */
  noAnswerAverage: number;
}

export type Method = 'current' | 'fallback' | 'semantic';

/** `results[i]`は、`questions[i]`で見つかった記憶名(上位から順)。 */
export function score(questions: Question[], results: string[][], set: Question['s']): Score {
  const total: Score = { hit5: 0, answerable: 0, word: 0, noAnswerAverage: 0 };
  const returned: number[] = [];
  for (const [index, question] of questions.entries()) {
    if (question.s !== set) continue;
    const names = results[index]!;
    if (question.k === 'none') {
      returned.push(names.length);
      continue;
    }
    total.answerable += 1;
    if (!names.slice(0, 5).some((name) => question.a.includes(name))) continue;
    total.hit5 += 1;
    if (question.k === 'word') total.word += 1;
  }
  if (returned.length > 0) total.noAnswerAverage = returned.reduce((sum, count) => sum + count, 0) / returned.length;
  return total;
}

/** 本番で意味検索を有効にする条件(設計書6.2節)。 */
export function gate(scores: Record<Method, Record<'hold' | 'new', Score>>): { name: string; ok: boolean }[] {
  const { current, fallback, semantic } = scores;
  const sets = ['hold', 'new'] as const;
  return [
    { name: '確認用の質問で、正解が今の検索より15問以上多い', ok: semantic.hold.hit5 - current.hold.hit5 >= 15 },
    { name: '記憶の語をそのまま使う質問で、正解が減らない', ok: sets.every((set) => semantic[set].word >= current[set].word) },
    { name: '新しい質問で、正解が今の検索より増える', ok: semantic.new.hit5 > current.new.hit5 },
    { name: 'AIなしの3文字検索で、正解が減らない', ok: sets.every((set) => fallback[set].hit5 >= current[set].hit5) },
    { name: '答えのない質問に返す件数が、平均12件以下', ok: sets.every((set) => semantic[set].noAnswerAverage <= 12) },
  ];
}
