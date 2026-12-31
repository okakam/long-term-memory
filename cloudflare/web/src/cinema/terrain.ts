import { clamp01, seededRandom } from './canvas';

// 背景の「記憶の地形」。形とカメラの計算だけを持ち、描画は`relief.ts`が行う。

export type Vec3 = [number, number, number];

/** 1つの画面の構図。数値はすべて、画面を移るときに間を補う。 */
export interface Shot {
  eye: Vec3;
  look: Vec3;
  /** 光の輪の強さ。 */
  gate: number;
  /** 地形の明るさ。文字を読む画面では下げる。 */
  light: number;
  /** 赤い測量線の濃さ。 */
  survey: number;
}

/** 地形は、原点を中心とする一辺`HALF * 2`の正方形。 */
export const HALF = 22;
/** ログインの地平に浮かぶ輪。 */
export const GATE = { center: [0, 5.6, 15] as Vec3, radius: 6 };

const lattice = (() => {
  const random = seededRandom(41);
  return Float32Array.from({ length: 65536 }, random);
})();
const smooth = (from: number, to: number, value: number) => {
  const t = clamp01((value - from) / (to - from));
  return t * t * (3 - 2 * t);
};

/** 0以上1未満の、なめらかな乱数の面。 */
function noise(x: number, z: number): number {
  const [x0, z0] = [Math.floor(x), Math.floor(z)];
  const [fx, fz] = [x - x0, z - z0];
  const [u, v] = [fx * fx * (3 - 2 * fx), fz * fz * (3 - 2 * fz)];
  const at = (dx: number, dz: number) => lattice[((z0 + dz) & 255) * 256 + ((x0 + dx) & 255)];
  return (at(0, 0) * (1 - u) + at(1, 0) * u) * (1 - v) + (at(0, 1) * (1 - u) + at(1, 1) * u) * v;
}

const STEP = 0.2;

/** 地面の高さ。平らな海と、板を重ねたような段のある山からなる。 */
export function groundAt(x: number, z: number): number {
  const swell = noise(x * 0.16 + 7, z * 0.16 + 3) * 0.5 + noise(x * 0.4, z * 0.4) * 0.12;
  // ログインのカメラから輪まで、谷を空ける。
  const valley = 1 - smooth(-9, -5, z) * (1 - smooth(1.6, 6.5, Math.abs(x)));
  const mass = smooth(0.44, 0.68, noise(x * 0.13 + 31, z * 0.13 + 12) * 0.75 + noise(x * 0.33 + 5, z * 0.33) * 0.25) * valley;
  if (mass === 0) return swell;
  let ridge = 0;
  let [size, weight] = [0.42, 0.55];
  for (let octave = 0; octave < 4; octave += 1) {
    ridge += (1 - Math.abs(noise(x * size + octave * 17, z * size + octave * 29) * 2 - 1)) * weight;
    size *= 2.07;
    weight *= 0.48;
  }
  const height = mass * ridge * 2.9;
  const level = height / STEP;
  const terrace = (Math.floor(level) + smooth(0.55, 0.95, level - Math.floor(level))) * STEP;
  return swell + height * 0.3 + terrace * 0.7;
}

/** 頂点は`x, 高さ, z, 法線x, 法線z`の並び。 */
export function reliefMesh(cells: number): { vertices: Float32Array; indices: Uint32Array } {
  const side = cells + 1;
  const pitch = (HALF * 2) / cells;
  const heights = new Float32Array(side * side);
  for (let row = 0; row < side; row += 1) {
    for (let column = 0; column < side; column += 1) heights[row * side + column] = groundAt(column * pitch - HALF, row * pitch - HALF);
  }
  const vertices = new Float32Array(side * side * 5);
  const indices = new Uint32Array(cells * cells * 6);
  const height = (column: number, row: number) => heights[Math.min(cells, Math.max(0, row)) * side + Math.min(cells, Math.max(0, column))];
  let index = 0;
  for (let row = 0; row < side; row += 1) {
    for (let column = 0; column < side; column += 1) {
      const vertex = row * side + column;
      const slopeX = (height(column - 1, row) - height(column + 1, row)) / (2 * pitch);
      const slopeZ = (height(column, row - 1) - height(column, row + 1)) / (2 * pitch);
      const length = Math.hypot(slopeX, 1, slopeZ);
      vertices.set([column * pitch - HALF, heights[vertex], row * pitch - HALF, slopeX / length, slopeZ / length], vertex * 5);
      if (row < cells && column < cells) {
        indices.set([vertex, vertex + side, vertex + 1, vertex + 1, vertex + side, vertex + side + 1], index);
        index += 6;
      }
    }
  }
  return { vertices, indices };
}

const mix = (from: number, to: number, t: number) => from + (to - from) * t;
const mixPoint = (from: Vec3, to: Vec3, t: number) => from.map((value, axis) => mix(value, to[axis], t)) as Vec3;

/** 画面を移る途中の構図。山を越えられるよう、離れているほど高く飛ぶ。 */
export function flightShot(from: Shot, to: Shot, progress: number): Shot {
  if (progress <= 0) return from;
  if (progress >= 1) return to;
  const t = progress * progress * (3 - 2 * progress);
  const eye = mixPoint(from.eye, to.eye, t);
  const distance = Math.hypot(to.eye[0] - from.eye[0], to.eye[2] - from.eye[2]);
  eye[1] += Math.sin(progress * Math.PI) * Math.min(3.5, distance * 0.3);
  return {
    eye,
    look: mixPoint(from.look, to.look, t),
    gate: mix(from.gate, to.gate, t),
    light: mix(from.light, to.light, t),
    survey: mix(from.survey, to.survey, t),
  };
}
