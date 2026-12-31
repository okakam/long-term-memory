import type { CSSProperties } from 'react';

/** 桁が回転して止まる数字。回転する桁はCSSの擬似要素で描き、文字としては値だけを持つ。 */
export function ReelNumber({ value }: { value: number }) {
  const text = String(value);
  return (
    // 値が変わったら回し直す。
    <span className="reel" key={text}>
      <span className="reel-value">{text}</span>
      <span className="reel-digits" aria-hidden="true">
        {[...text].map((digit, index) => (
          /\d/.test(digit)
            ? <i key={index} style={{ '--digit': Number(digit), '--order': index } as CSSProperties} />
            : <b key={index} data-text={digit} />
        ))}
      </span>
    </span>
  );
}
