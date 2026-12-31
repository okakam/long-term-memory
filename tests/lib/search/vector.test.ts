import { expect, test } from 'vitest';

import { decodeVector, dot, encodeVector, normalize } from '@/lib/search/vector';

test('正規化した値をlittle endianで往復し、ずれた位置のbufferも読める', () => {
  const vector = normalize([3, 4])!;
  expect([...vector]).toEqual([Math.fround(0.6), Math.fround(0.8)]);
  const bytes = encodeVector(vector);
  expect(new DataView(bytes.buffer, bytes.byteOffset).getFloat32(0, true)).toBeCloseTo(0.6);
  const shifted = new Uint8Array(9);
  shifted.set(bytes, 1);
  expect([...decodeVector(shifted.subarray(1))]).toEqual([...vector]);
  expect([...decodeVector(bytes.slice().buffer)]).toEqual([...vector]);
  expect(dot(vector, vector)).toBeCloseTo(1);
});

test.each([[[0, 0]], [[Number.NaN, 1]], [[Infinity, 1]], [[]]])('正規化できない値はnull: %s', (values) => {
  expect(normalize(values)).toBeNull();
});
