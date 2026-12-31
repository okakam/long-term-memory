import { expect, test } from 'vitest';

import { flightShot, GATE, groundAt, HALF, reliefMesh } from '../src/cinema/terrain';
import { sceneFor } from '../src/cinema/scenes';

const paths = ['/', '/sign-in', '/dashboard', '/projects', '/search', '/settings/tokens', '/p/a', '/p/a/graph', '/p/a/memories', '/p/a/memories/b', '/p/a/memories/b/edit', '/nowhere'];

test('どの画面の間を飛んでも、カメラは地面に潜らず、地形の外へ出ない', () => {
  for (const from of paths) {
    for (const to of paths) {
      for (let step = 0; step <= 20; step += 1) {
        const { eye: [x, y, z] } = flightShot(sceneFor(from).shot, sceneFor(to).shot, step / 20);
        expect(y - groundAt(x, z), `${from}→${to} ${step}`).toBeGreaterThan(0.35);
        expect(Math.max(Math.abs(x), Math.abs(z))).toBeLessThan(HALF);
      }
    }
  }
});

test('移動の始点と終点は、それぞれの画面の構図と一致する', () => {
  const [from, to] = [sceneFor('/sign-in').shot, sceneFor('/').shot];
  expect(flightShot(from, to, 0)).toEqual(from);
  expect(flightShot(from, to, 1)).toEqual(to);
});

test('輪の中心と上半分は、ログインのカメラから地面に隠れずに見える', () => {
  const { eye } = sceneFor('/sign-in').shot;
  const arc = [0, 30, 60, 90, 120, 150, 180].map((degree) => (degree * Math.PI) / 180)
    .map((angle) => [GATE.center[0] + Math.cos(angle) * GATE.radius, GATE.center[1] + Math.sin(angle) * GATE.radius, GATE.center[2]]);
  for (const target of [GATE.center, ...arc]) {
    for (let step = 1; step < 20; step += 1) {
      const at = (axis: number) => eye[axis] + ((target[axis] - eye[axis]) * step) / 20;
      expect(at(1)).toBeGreaterThan(groundAt(at(0), at(2)));
    }
  }
});

test('地形は毎回同じ形になり、面は頂点の範囲に収まる', () => {
  const { vertices, indices } = reliefMesh(24);
  expect(vertices).toEqual(reliefMesh(24).vertices);
  expect(vertices.every(Number.isFinite)).toBe(true);
  expect(indices.length).toBe(24 * 24 * 6);
  expect(Math.max(...indices)).toBe(25 * 25 - 1);
});
