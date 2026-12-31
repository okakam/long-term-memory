import { lockup } from './logo';

const { width, height, glyphs, strata } = lockup('square');

/** 正方形のロゴ。名前は隣の文字が持つので、読み上げない。 */
export function Logo() {
  return (
    <svg className="logo" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <g fill="currentColor" fillRule="evenodd">
        {glyphs.map(({ d, x, y }) => <path key={`${x},${y}`} transform={`translate(${x} ${y})`} d={d} />)}
      </g>
      <path className="logo-strata" d={strata.d} />
    </svg>
  );
}
