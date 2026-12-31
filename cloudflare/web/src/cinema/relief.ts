import { seededRandom } from './canvas';
import { GATE, groundAt, HALF, reliefMesh, type Shot, type Vec3 } from './terrain';

// `terrain.ts`の地形をWebGL2で描く。ライブラリは使わない。

const SKY_VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1.);
  gl_Position = vec4(corner, 0., 1.);
}`;

const HAZE = `
const vec3 VOID = vec3(.012, .017, .026);
const vec3 HAZE = vec3(.085, .115, .15);
`;

const SKY_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 u_size;
uniform vec3 u_gate;    // 画面上の中心と半径(px)
uniform float u_power, u_horizon, u_time, u_light;
out vec4 color;
${HAZE}
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
// 半径rの細い円。angleで切れ目を回す。
float arc(float d, float r, float width, float angle, float cuts, float turn, float open) {
  float line = 1. - smoothstep(width, width + 1.5, abs(d - r));
  return line * step(open, fract(angle / 6.28318 * cuts + turn));
}
void main() {
  vec2 p = gl_FragCoord.xy;
  float above = (p.y - u_horizon) / u_size.y;
  vec3 c = mix(HAZE, VOID, smoothstep(-.02, .55, above)) * (.45 + .55 * u_light);
  vec2 cell = floor(p / 3.);
  float star = hash(cell);
  c += step(.9986, star) * smoothstep(.02, .3, above) * (.35 + .35 * sin(u_time * (1. + star * 3.) + star * 900.));
  if (u_power > .003) {
    vec2 q = p - u_gate.xy;
    float r = u_gate.z, d = length(q), a = atan(q.y, q.x) + 3.14159;
    vec3 ice = vec3(.74, .88, 1.);
    // 輪の本体。向きによって太さと明るさを変え、金属の輪のように見せる。
    float sheen = .62 + .38 * sin(a * 2. + 1.1 + u_time * .16) * sin(a * 3. - u_time * .1);
    float band = smoothstep(r * .895, r * .925, d) * (1. - smoothstep(r * .985, r, d));
    float grooves = .72 + .28 * step(.5, fract((d / r - .9) * 38.));
    float rim = exp(-abs(d - r) / (r * .006)) + .7 * exp(-abs(d - r * .9) / (r * .005));
    float glow = exp(-abs(d - r * .95) / (r * .13)) * .3 + exp(-abs(d - r * .95) / (r * .5)) * .13;
    c += ice * (band * grooves * sheen * .5 + rim * (.55 + .45 * sheen) + glow) * u_power;
    // 地平を横切る光。
    float streak = exp(-abs(q.y + r * .32) / (r * .011)) * exp(-abs(q.x) / (r * 2.1)) * smoothstep(r * .86, r * 1.02, d);
    c += ice * streak * .7 * u_power;
    // 計器の目盛り。
    float t = u_time * .02;
    float hud = arc(d, r * 1.17, .4, a, 3., t, .3) * .5 + arc(d, r * 1.42, .3, a, 2., -t * 1.6, .42) * .36
      + arc(d, r * .62, .3, a, 4., -t * 2., .25) * .3 + arc(d, r * 1.86, .3, a, 5., t, .5) * .22;
    float tick = step(abs(d - r * 1.23), r * .018) * step(.86, fract(a / 6.28318 * 120. + t * 6.)) * step(.35, fract(a / 6.28318 * 2. - t));
    c += vec3(.62, .82, .9) * (hud + tick * .4) * u_power;
  }
  c += (hash(p + fract(u_time)) - .5) * .012;
  color = vec4(c, 1.);
}`;

const LAND_VERTEX = `#version 300 es
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec2 a_slope;
uniform mat4 u_view;
out vec3 v_position;
out vec3 v_normal;
void main() {
  v_position = a_position;
  v_normal = vec3(a_slope.x, sqrt(max(0., 1. - dot(a_slope, a_slope))), a_slope.y);
  gl_Position = u_view * vec4(a_position, 1.);
}`;

const LAND_FRAGMENT = `#version 300 es
precision highp float;
in vec3 v_position;
in vec3 v_normal;
uniform vec3 u_eye, u_accent, u_gate;
uniform float u_light, u_power, u_time, u_fog;
out vec4 color;
${HAZE}
// valueが整数になる所に引く、画面上で一定の太さの線。混みすぎる遠くでは消す。
float rule(float value, float width) {
  float unit = fwidth(value);
  return (1. - smoothstep(width - .5, width + .5, abs(fract(value - .5) - .5) / max(unit, 1e-5))) * (1. - smoothstep(.12, .4, unit));
}
void main() {
  vec3 facet = normalize(cross(dFdx(v_position), dFdy(v_position)));
  facet *= sign(facet.y + 1e-4);
  vec3 n = normalize(mix(normalize(v_normal), facet, .35));
  float key = max(dot(n, normalize(vec3(-.78, .5, -.38))), 0.);
  float fill = .5 + .5 * n.y;
  float rise = smoothstep(.35, 2.6, v_position.y);
  vec3 stone = mix(vec3(.13, .16, .195), vec3(.6, .66, .72), rise * .75 + .1);
  vec3 c = stone * (fill * .22 + key * 1.05);
  // 等高線。5本ごとに太くする。
  float level = v_position.y * 12.;
  float lines = rule(level, .5) * .16 * smoothstep(.55, .95, n.y) + rule(level / 5., .7) * .3;
  // 測量の格子。
  lines += (rule(v_position.x / 4., .5) + rule(v_position.z / 4., .5)) * .1;
  // 地形を走査する光。止める画面では、跡が残らないよう出さない。
  float reach = length(v_position.xz - u_eye.xz);
  float wave = mod(u_time * 2.2, 34.);
  float front = reach - wave;
  c += u_accent * (exp(-abs(front) * 9.) * .5 + step(front, 0.) * exp(front * .9) * .1) * (1. - wave / 34.) * smoothstep(.6, .85, u_light);
  // 輪の光を受ける面。
  vec3 toGate = u_gate - v_position;
  c += vec3(.6, .8, 1.) * max(dot(n, normalize(toGate)), 0.) * 9. / (6. + dot(toGate, toGate)) * u_power;
  float distance_ = length(v_position - u_eye);
  float edge = smoothstep(${(HALF - 5).toFixed(1)}, ${HALF.toFixed(1)}, max(abs(v_position.x), abs(v_position.z)));
  float fog = max(1. - exp(-pow(distance_ * u_fog, 1.7)), edge);
  color = vec4(mix(c * u_light + vec3(.5, .64, .74) * lines * (.45 + .55 * u_light), HAZE * (.45 + .55 * u_light), fog), 1.);
}`;

const MARK_VERTEX = `#version 300 es
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec2 a_kind;   // 0: 線 1: 旗 2: 塵, 位相
uniform mat4 u_view;
uniform float u_time, u_ratio;
out vec2 v_kind;
out float v_distance;
void main() {
  vec3 p = a_position;
  if (a_kind.x > 1.5) p += vec3(sin(u_time * .11 + a_kind.y * 40.), sin(u_time * .17 + a_kind.y * 70.) * .5, cos(u_time * .09 + a_kind.y * 90.)) * .8;
  gl_Position = u_view * vec4(p, 1.);
  v_kind = a_kind;
  v_distance = gl_Position.w;
  gl_PointSize = u_ratio * (a_kind.x > 1.5 ? clamp(16. / gl_Position.w, 1., 3.5) : 9.);
}`;

const MARK_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_kind;
in float v_distance;
uniform float u_survey, u_light, u_time;
uniform bool u_points;
out vec4 color;
void main() {
  float haze = exp(-v_distance * .035);
  if (v_kind.x > 1.5) {
    color = vec4(vec3(.75, .86, .95), .5 * haze * u_light * (.55 + .45 * sin(u_time * .8 + v_kind.y * 60.)));
    return;
  }
  if (u_points) {
    vec2 q = abs(gl_PointCoord - .5);
    if (q.x + q.y > .5) discard;
  }
  color = vec4(1., .27, .23, haze * u_survey * (u_points ? .95 : .62));
}`;

/** 山頂を結ぶ測量線・旗・塵。頂点は`x, y, z, 種類, 位相`。 */
function surveyMarks(): { lines: Float32Array; points: Float32Array } {
  const random = seededRandom(8);
  // 近くの一番高い所へ旗を寄せる。
  const summit = (x: number, z: number): Vec3 => {
    let best: Vec3 = [x, groundAt(x, z), z];
    for (let dx = -1.6; dx <= 1.6; dx += 0.2) {
      for (let dz = -1.6; dz <= 1.6; dz += 0.2) {
        const height = groundAt(x + dx, z + dz);
        if (height > best[1]) best = [x + dx, height, z + dz];
      }
    }
    return best;
  };
  const flags = ([[-12, -11], [-8.6, -9.4], [-4.6, -11.6], [-6, -6.4], [-10.6, -5.4], [-2, -7.4], [9, -9], [12.6, 1], [13, 8], [-13, 4], [-7, 8]] as const).map(([x, z]) => summit(x, z));
  const lines: number[] = [];
  const points: number[] = [];
  for (const [x, y, z] of flags) {
    lines.push(x, y, z, 0, 0, x, y + 0.9, z, 0, 0);
    points.push(x, y + 0.9, z, 1, 0);
  }
  // 旗の間は、地面に沿わせて結ぶ。
  for (const [from, to] of [[0, 1], [1, 2], [1, 3], [3, 4], [2, 5], [3, 5], [0, 4]]) {
    const [a, b] = [flags[from], flags[to]];
    const at = (t: number) => {
      const [x, z] = [a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t];
      return [x, groundAt(x, z) + 0.07, z, 0, 0];
    };
    for (let step = 0; step < 48; step += 1) {
      if (step % 4 !== 3) lines.push(...at(step / 48), ...at((step + 1) / 48));
    }
  }
  for (let index = 0; index < 220; index += 1) {
    points.push((random() - 0.5) * HALF * 1.6, 0.8 + random() * 5, (random() - 0.5) * HALF * 1.6, 2, random());
  }
  return { lines: new Float32Array(lines), points: new Float32Array(points) };
}

type Mat4 = Float32Array;
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: Vec3): Vec3 => {
  const length = Math.hypot(...a) || 1;
  return [a[0] / length, a[1] / length, a[2] / length];
};

/** 縦の画角`focal`(1 / tan)で、`eye`から`look`を見る行列。列優先。 */
function viewMatrix(eye: Vec3, look: Vec3, aspect: number, focal: number): Mat4 {
  const back = unit([eye[0] - look[0], eye[1] - look[1], eye[2] - look[2]]);
  const right = unit(cross([0, 1, 0], back));
  const up = cross(back, right);
  const [near, far] = [0.1, 80];
  const [depth, shift] = [(far + near) / (near - far), (2 * far * near) / (near - far)];
  const [tx, ty, tz] = [-dot(right, eye), -dot(up, eye), -dot(back, eye)];
  const [sx, sy] = [focal / aspect, focal];
  return new Float32Array([
    right[0] * sx, up[0] * sy, back[0] * depth, -back[0],
    right[1] * sx, up[1] * sy, back[1] * depth, -back[1],
    right[2] * sx, up[2] * sy, back[2] * depth, -back[2],
    tx * sx, ty * sy, tz * depth + shift, -tz,
  ]);
}

export interface Relief {
  /** GPUを使えず、CPUで描いている。1枚に0.5秒近くかかるので、動かさない。 */
  software: boolean;
  /** 今のcanvasの大きさで1枚描く。`accent`は0から1のRGB。 */
  render(shot: Shot, accent: Vec3, seconds: number, ratio: number): void;
  dispose(): void;
}

/** 同じcanvasの2回目の`getContext`は、条件を見ずに最初のcontextを返す。初回の判定を覚えておく。 */
const softwareCanvases = new WeakSet<HTMLCanvasElement>();

/** WebGL2を使えない環境では`null`を返す。そのときは`cinema.css`の静かな背景だけになる。 */
export function createRelief(canvas: HTMLCanvasElement): Relief | null {
  // 描く前は透けるので、shaderを使えないときは`cinema.css`の背景が見える。
  const options: WebGLContextAttributes = { alpha: true, antialias: true, powerPreference: 'low-power' };
  const fast = canvas.getContext('webgl2', { ...options, failIfMajorPerformanceCaveat: true });
  const gl = fast ?? canvas.getContext('webgl2', options);
  if (!gl) return null;
  if (!fast) softwareCanvases.add(canvas);
  const software = softwareCanvases.has(canvas);

  function build(vertex: string, fragment: string) {
    const program = gl!.createProgram();
    for (const [type, source] of [[gl!.VERTEX_SHADER, vertex], [gl!.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl!.createShader(type);
      if (!shader) return null;
      gl!.shaderSource(shader, source);
      gl!.compileShader(shader);
      gl!.attachShader(program, shader);
      gl!.deleteShader(shader);
    }
    gl!.linkProgram(program);
    if (!gl!.getProgramParameter(program, gl!.LINK_STATUS)) {
      gl!.deleteProgram(program);
      return null;
    }
    const locations = new Map<string, WebGLUniformLocation | null>();
    const at = (name: string) => {
      if (!locations.has(name)) locations.set(name, gl!.getUniformLocation(program, name));
      return locations.get(name)!;
    };
    return { program, at };
  }

  const [sky, land, mark] = [build(SKY_VERTEX, SKY_FRAGMENT), build(LAND_VERTEX, LAND_FRAGMENT), build(MARK_VERTEX, MARK_FRAGMENT)];
  if (!sky || !land || !mark) return null;

  const buffers: WebGLBuffer[] = [];
  function layout(data: Float32Array) {
    const array = gl!.createVertexArray();
    const buffer = gl!.createBuffer();
    buffers.push(buffer);
    gl!.bindVertexArray(array);
    gl!.bindBuffer(gl!.ARRAY_BUFFER, buffer);
    gl!.bufferData(gl!.ARRAY_BUFFER, data, gl!.STATIC_DRAW);
    gl!.enableVertexAttribArray(0);
    gl!.vertexAttribPointer(0, 3, gl!.FLOAT, false, 20, 0);
    gl!.enableVertexAttribArray(1);
    gl!.vertexAttribPointer(1, 2, gl!.FLOAT, false, 20, 12);
    return array;
  }
  // 狭い幅は処理も弱いことが多いので、面を減らす。
  const mesh = reliefMesh(window.innerWidth < 720 || software ? 200 : 340);
  const ground = layout(mesh.vertices);
  const faces = gl.createBuffer();
  buffers.push(faces);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, faces);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
  const marks = surveyMarks();
  const [lines, points, empty] = [layout(marks.lines), layout(marks.points), gl.createVertexArray()];

  return {
    software,
    render(shot, accent, seconds, ratio) {
      const { width, height } = canvas;
      const aspect = width / height;
      // 縦長の画面では画角を広げ、横に見える範囲を保つ。
      const focal = aspect < 1 ? 1.5 * Math.max(0.62, aspect) : 1.5;
      const view = viewMatrix(shot.eye, shot.look, aspect, focal);
      const project = ([x, y, z]: Vec3) => {
        const at = (row: number) => view[row] * x + view[row + 4] * y + view[row + 8] * z + view[row + 12];
        const depth = at(3);
        return { x: (at(0) / depth / 2 + 0.5) * width, y: (at(1) / depth / 2 + 0.5) * height, depth };
      };
      const gate = project(GATE.center);
      const power = gate.depth > 0.5 ? shot.gate : 0;
      const pitch = Math.atan2(shot.look[1] - shot.eye[1], Math.hypot(shot.look[0] - shot.eye[0], shot.look[2] - shot.eye[2]));
      const horizon = (0.5 - (Math.tan(pitch) * focal) / 2) * height;

      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(sky.program);
      gl.uniform2f(sky.at('u_size'), width, height);
      gl.uniform3f(sky.at('u_gate'), gate.x, gate.y, ((GATE.radius * focal) / Math.max(0.5, gate.depth) / 2) * height);
      gl.uniform1f(sky.at('u_power'), power);
      gl.uniform1f(sky.at('u_horizon'), horizon);
      gl.uniform1f(sky.at('u_time'), seconds);
      gl.uniform1f(sky.at('u_light'), shot.light);
      gl.bindVertexArray(empty);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.enable(gl.DEPTH_TEST);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(land.program);
      gl.uniformMatrix4fv(land.at('u_view'), false, view);
      gl.uniform3f(land.at('u_eye'), ...shot.eye);
      gl.uniform3f(land.at('u_accent'), ...accent);
      gl.uniform3f(land.at('u_gate'), ...GATE.center);
      gl.uniform1f(land.at('u_light'), shot.light);
      gl.uniform1f(land.at('u_power'), shot.gate);
      gl.uniform1f(land.at('u_time'), seconds);
      gl.uniform1f(land.at('u_fog'), 0.055);
      gl.bindVertexArray(ground);
      gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_INT, 0);

      gl.enable(gl.BLEND);
      // 色だけを重ね、canvasは不透明のまま保つ。
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.useProgram(mark.program);
      gl.uniformMatrix4fv(mark.at('u_view'), false, view);
      gl.uniform1f(mark.at('u_time'), seconds);
      gl.uniform1f(mark.at('u_ratio'), ratio);
      gl.uniform1f(mark.at('u_survey'), shot.survey);
      gl.uniform1f(mark.at('u_light'), shot.light);
      gl.uniform1i(mark.at('u_points'), 0);
      gl.bindVertexArray(lines);
      gl.drawArrays(gl.LINES, 0, marks.lines.length / 5);
      gl.uniform1i(mark.at('u_points'), 1);
      gl.bindVertexArray(points);
      gl.drawArrays(gl.POINTS, 0, marks.points.length / 5);
      gl.depthMask(true);
      gl.bindVertexArray(null);
    },
    dispose() {
      for (const buffer of buffers) gl.deleteBuffer(buffer);
      for (const array of [ground, lines, points, empty]) gl.deleteVertexArray(array);
      for (const { program } of [sky, land, mark]) gl.deleteProgram(program);
    },
  };
}
