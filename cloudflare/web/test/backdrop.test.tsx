import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { Backdrop } from '../src/cinema/Backdrop';
import { createRelief } from '../src/cinema/relief';
import { sceneFor } from '../src/cinema/scenes';
import type { Shot } from '../src/cinema/terrain';

vi.mock('../src/cinema/relief', () => ({ createRelief: vi.fn() }));

let now = 0;
let frames: FrameRequestCallback[] = [];
const draw = vi.fn();
const eye = () => (draw.mock.lastCall![0] as Shot).eye;
const canvas = () => document.querySelector('canvas')!;

/** `late`は、コマの時刻から描き始めるまでの遅れ。 */
function advance(ms: number, late = 0) {
  const due = frames;
  frames = [];
  const stamp = now + ms;
  now = stamp + late;
  act(() => due.forEach((callback) => callback(stamp)));
}

beforeEach(() => {
  [now, frames] = [10_000, []];
  draw.mockReset();
  vi.mocked(createRelief).mockReset().mockReturnValue({ software: false, render: draw, dispose: vi.fn() });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => { frames = []; });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('飛んでいる途中で描画が遅くて止めても、行き先の構図を描いて終わる', () => {
  const { rerender } = render(<Backdrop scene={sceneFor('/search')} />);
  rerender(<Backdrop scene={sceneFor('/')} />);
  for (let index = 0; index < 8; index += 1) advance(210);
  expect(frames).toHaveLength(0);
  expect(eye()).toEqual(sceneFor('/').shot.eye);
});

test('飛び終わる直前に長い処理が重なっても、行き先の構図を描いて止まる', () => {
  const { rerender } = render(<Backdrop scene={sceneFor('/')} />);
  rerender(<Backdrop scene={sceneFor('/search')} />);
  for (let index = 0; index < 30; index += 1) advance(33);
  advance(33, 450);
  for (let index = 0; index < 20; index += 1) advance(33);
  expect(frames).toHaveLength(0);
  expect(eye()).toEqual(sceneFor('/search').shot.eye);
});

test('1秒15枚ほどしか描けないときは、粗くしてから止める', () => {
  render(<Backdrop scene={sceneFor('/')} />);
  for (let index = 0; index < 20; index += 1) advance(66);
  expect(frames).toHaveLength(0);
});

test('1秒30枚で描けていれば、トップは動き続ける', () => {
  render(<Backdrop scene={sceneFor('/')} />);
  for (let index = 0; index < 200; index += 1) advance(33.4);
  expect(frames).toHaveLength(1);
});

test('contextが戻ったら、描画を再開する', () => {
  render(<Backdrop scene={sceneFor('/')} />);
  act(() => { canvas().dispatchEvent(new Event('webglcontextlost')); });
  advance(33);
  frames = [];
  draw.mockClear();
  act(() => { canvas().dispatchEvent(new Event('webglcontextrestored')); });
  advance(40);
  advance(40);
  expect(draw.mock.calls.length).toBeGreaterThan(1);
});

test('背景の準備や描画で例外が出ても、画面は残る', () => {
  const page = <><Backdrop scene={sceneFor('/')} /><p>本文</p></>;
  vi.mocked(createRelief).mockImplementation(() => { throw new Error('blocked'); });
  expect(render(page).getByText('本文')).toBeTruthy();
  cleanup();
  vi.mocked(createRelief).mockReturnValue({ software: false, render: () => { throw new Error('broken'); }, dispose: vi.fn() });
  expect(render(page).getByText('本文')).toBeTruthy();
});
