// アプリのロゴ。10×10の枠に描いた自作の文字を、隙間を詰めて積む。
// 形を変えたら`public/favicon.svg`も同じ形にする(`test/cinema.test.tsx`が一致を検査する)。

const GLYPHS: Record<string, string> = {
  L: 'M0 0H3.2V7H10L8.7 10H0Z',
  O: 'M1.8 0H10V8.2L8.2 10H0V1.8ZM3.2 3V7H6.8V3Z',
  N: 'M0 0H3.6L6.8 4.8V0H10V10H6.4L3.2 5.2V10H0Z',
  G: 'M1.8 0H10L8.7 3H3.2V7H6.8V6.3H5V4.1H10V10H0V1.8Z',
  T: 'M0 0H10L8.7 3H6.6V10H3.4V3H0Z',
  E: 'M0 0H10L8.9 2.6H3.2V3.8H8.4V6.2H3.2V7.4H10V10H0Z',
  R: 'M0 0H10V6.2L8.4 6.8L10 10H6.5L5.1 7H3.2V10H0ZM3.2 2.7V4.4H6.8V2.7Z',
  M: 'M0 0H3L5 3L7 0H10V10H7V4.9L5 7.9L3 4.9V10H0Z',
  Y: 'M0 0H3.4L5 3L6.6 0H10L6.6 6.2V10H3.4V6.2Z',
};

const GLYPH = 10;
const COLUMN = 11;
const ROW = 11.4;
/** 横長のときに、LONGとTERMの間へ足す隙間。 */
const WORD_GAP = 4;

export interface Lockup {
  width: number;
  height: number;
  glyphs: { letter: string; d: string; x: number; y: number }[];
  /** 最後の行の余りを埋める帯。積み重なった記憶を表す。座標はロゴ全体が基準。 */
  strata: { x: number; y: number; d: string };
}

const round = (value: number) => Math.round(value * 100) / 100;

const ROWS = {
  square: ['LONG', 'TERM', 'MEMO', 'RY'],
  wide: ['LONGTERM', 'MEMORY'],
  /** favicon用。16pxでも読めるように頭文字だけにする。 */
  mark: ['LT', 'M'],
};

export function lockup(shape: keyof typeof ROWS): Lockup {
  const rows = ROWS[shape];
  const gapAt = shape === 'wide' ? 4 : Infinity;
  const width = (rows[0].length - 1) * COLUMN + GLYPH + (shape === 'wide' ? WORD_GAP : 0);
  const last = rows.length - 1;
  const [x, y] = [rows[last].length * COLUMN, round(last * ROW)];
  const bars = [1, 0.74, 0.48].map((ratio, index) => (
    `M${x} ${round(y + index * 3.7)}H${round(x + (width - x) * ratio)}l-1.1 2.6H${x}Z`
  ));
  return {
    width,
    height: round(last * ROW + GLYPH),
    glyphs: rows.flatMap((row, rowIndex) => [...row].map((letter, column) => ({
      letter,
      d: GLYPHS[letter],
      x: column * COLUMN + (rowIndex === 0 && column >= gapAt ? WORD_GAP : 0),
      y: round(rowIndex * ROW),
    }))),
    strata: { x, y, d: bars.join('') },
  };
}
