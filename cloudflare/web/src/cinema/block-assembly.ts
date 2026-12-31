export type CellPhase = 'none' | 'block' | 'glyph';

/** 文字の1区画の状態。`progress`は全体の進み(0〜1)、`order`はその区画が現れる順(0〜1)。 */
export function cellPhase(progress: number, order: number): CellPhase {
  const start = order * 0.6;
  if (progress <= start) return 'none';
  return progress < start + 0.34 ? 'block' : 'glyph';
}
