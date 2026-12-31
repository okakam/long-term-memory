export const EMBEDDING_MODEL = '@cf/baai/bge-m3';
/** 保存するmodelの識別子。`#`の後ろは入力の作り方の版で、モデルか作り方を変えたら、作り直すために値を変える。 */
export const EMBEDDING_MODEL_ID = `${EMBEDDING_MODEL}#1`;

/** 質問のベクトル。長さ1にそろえてあり、同じ`model`で作った記憶のベクトルとだけ比べる。 */
export interface QueryVector {
  model: string;
  vector: Float32Array;
}

/**
 * `input`は入力が原因の失敗、`response`は応答の形が違う失敗で、入力ごとに分けてやり直す。
 * ほかは、どの入力でも起きる失敗(時間切れ、無料枠の超過、混雑など)。
 */
export type EmbeddingFailure = 'input' | 'response' | 'timeout' | 'limit' | 'capacity' | 'service';

/** 失敗の理由だけを持つ。サービスのエラー文は入力を含むことがあるので、messageにも`cause`にも入れない。 */
export class EmbeddingError extends Error {
  constructor(readonly reason: EmbeddingFailure) {
    super(reason);
    this.name = 'EmbeddingError';
  }
}

export interface Embedder {
  readonly model: string;
  /** 入力と同じ順・同じ数の、長さ1のベクトルを返す。失敗は`EmbeddingError`にする。 */
  embed(texts: string[], options: { timeoutMs: number }): Promise<Float32Array[]>;
}

const MAX_INPUT_CHARS = 6000;

/** 先頭`max`文字。絵文字などの途中で切らないよう、code pointで数える。 */
export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = 0;
  let count = 0;
  for (const char of text) {
    if (count === max) break;
    end += char.length;
    count += 1;
  }
  return text.slice(0, end);
}

/** 記憶から作る入力。作り方を変えたら`EMBEDDING_MODEL_ID`の版を上げる。 */
export function embeddingInput(memory: { name: string; description: string; body: string }): string {
  return truncateText(`${memory.name}\n${memory.description}\n${memory.body}`, MAX_INPUT_CHARS);
}
