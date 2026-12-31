export const EMBEDDING_MODEL = '@cf/baai/bge-m3';
/** 保存するmodelの識別子。`#`の後ろは入力の作り方の版で、モデルか作り方を変えたら、作り直すために値を変える。 */
export const EMBEDDING_MODEL_ID = `${EMBEDDING_MODEL}#1`;

/** 質問のベクトル。長さ1にそろえてあり、同じ`model`で作った記憶のベクトルとだけ比べる。 */
export interface QueryVector {
  model: string;
  vector: Float32Array;
}
