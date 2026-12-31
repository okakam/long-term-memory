export interface DeckLayout {
  columns: number;
  rows: number;
  /** 斜めから見たときの横幅。1区画の一辺を1とする。 */
  span: number;
  heights: number[];
}

/** 区画の間隔。一辺1に、通路の分を足す。`cinema.css`の`.deck`の位置と同じ値にする。 */
const PITCH = 1.28;

/** 件数を、正方形に近い並びと高さへ変える。件数の差が大きいので、高さは対数で決める。 */
export function deckLayout(values: readonly number[]): DeckLayout {
  const columns = Math.max(1, Math.ceil(Math.sqrt(values.length)));
  const rows = Math.max(1, Math.ceil(values.length / columns));
  const top = Math.log1p(Math.max(1, ...values));
  return {
    columns,
    rows,
    span: Math.max(3.4, ((columns + rows) * PITCH) / Math.SQRT2 + 0.3),
    heights: values.map((value) => 0.1 + 1.4 * (Math.log1p(Math.max(0, value)) / top) ** 1.8),
  };
}
