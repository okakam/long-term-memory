/** 長さ1にそろえる。空・長さ0・有限でない値を含むものはnull。 */
export function normalize(values: ArrayLike<number>): Float32Array | null {
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i]! ** 2;
  const length = Math.sqrt(sum);
  if (!Number.isFinite(length) || length === 0) return null;
  return Float32Array.from(values, (value) => value / length);
}

/** 保存用のbyte列(Float32、little endian)。 */
export function encodeVector(vector: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vector.length * 4);
  const view = new DataView(bytes.buffer);
  vector.forEach((value, index) => view.setFloat32(index * 4, value, true));
  return bytes;
}

/** DO SQLiteはArrayBuffer、better-sqlite3はBuffer(4の倍数の位置とは限らない)を返す。 */
export function decodeVector(blob: ArrayBuffer | Uint8Array): Float32Array {
  const view = blob instanceof Uint8Array ? new DataView(blob.buffer, blob.byteOffset, blob.byteLength) : new DataView(blob);
  return Float32Array.from({ length: Math.floor(view.byteLength / 4) }, (_, index) => view.getFloat32(index * 4, true));
}

/** 内積。長さ1どうしなら、コサイン類似度になる。 */
export function dot(left: Float32Array, right: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < left.length; i += 1) sum += left[i]! * right[i]!;
  return sum;
}
