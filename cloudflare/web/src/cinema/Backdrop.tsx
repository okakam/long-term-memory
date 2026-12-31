import { useEffect, useRef } from 'react';

import { useReducedMotion } from './motion';
import { createRelief, type Relief } from './relief';
import { ACCENT_RGB, type Scene } from './scenes';
import { flightShot, type Shot, type Vec3 } from './terrain';

/** 場面転換のブロックが消えたあとも、少しだけ飛び続ける長さ。 */
const FLIGHT_MS = 1300;
const FRAME_MS = 1000 / 30;

/** 動かし続ける画面では、カメラをゆっくり左右へ揺らす。 */
function drift(shot: Shot, seconds: number): Shot {
  const [x, y, z] = shot.eye;
  return { ...shot, eye: [x + Math.sin(seconds * 0.1) * 0.7, y + Math.sin(seconds * 0.07) * 0.12, z] };
}

/** 背景は飾りなので、WebGLを妨げる拡張機能などで例外が出ても、画面を巻き込まない。 */
function prepare(canvas: HTMLCanvasElement): Relief | null {
  try {
    return createRelief(canvas);
  } catch {
    return null;
  }
}

/** 背景の地形を描き続ける。画面を移ると、次の構図までカメラが飛ぶ。 */
function runRelief(canvas: HTMLCanvasElement, first: Scene) {
  let relief = prepare(canvas);
  let [scene, from, started] = [first, first.shot, -Infinity];
  let [reduced, frame, last, slow] = [true, 0, 0, 0];
  let sharpness = relief?.software ? 0 : 1.25;
  let shown = first.shot;

  function paint(now: number) {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!relief || width === 0 || height === 0) return;
    const ratio = Math.min(window.devicePixelRatio || 1, sharpness || 0.7);
    const [pixelWidth, pixelHeight] = [Math.round(width * ratio), Math.round(height * ratio)];
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) [canvas.width, canvas.height] = [pixelWidth, pixelHeight];
    const still = reduced || sharpness === 0;
    const seconds = still ? 0 : now / 1000;
    const to = scene.intensity === 'full' && !still ? drift(scene.shot, seconds) : scene.shot;
    shown = flightShot(from, to, (now - started) / FLIGHT_MS);
    try {
      relief.render(shown, ACCENT_RGB[scene.accent].split(',').map((value) => Number(value) / 255) as Vec3, seconds, ratio);
    } catch {
      relief = null;
    }
  }

  function tick(now: number) {
    frame = 0;
    const elapsed = now - last;
    if (elapsed >= FRAME_MS - 4) {
      last = now;
      paint(now);
      // 描画が追いつかない環境では、まず粗くし、それでも遅ければ止める。長い空きはtabを隠していた時間なので数えない。
      if (elapsed < 1000) slow = Math.max(0, slow + (elapsed > 200 ? 3 : elapsed > 50 ? 1 : -1));
      if (slow > 5) [sharpness, slow] = [sharpness > 0.7 ? 0.7 : 0, 0];
    }
    if (moving(now)) frame = requestAnimationFrame(tick);
    else {
      // 途中の視点で止まらないように、行き先の構図を描いて終える。
      started = -Infinity;
      paint(now);
    }
  }

  function moving(now: number) {
    return relief !== null && !reduced && sharpness > 0 && (now - started < FLIGHT_MS || scene.intensity === 'full');
  }

  function request() {
    const now = performance.now();
    if (frame !== 0 || !moving(now)) return;
    // 止まっていた時間を、遅いコマとして数えない。
    last = now;
    frame = requestAnimationFrame(tick);
  }

  const repaint = () => paint(performance.now());

  function onLost(event: Event) {
    event.preventDefault();
    relief = null;
  }
  function onRestored() {
    relief = prepare(canvas);
    repaint();
    request();
  }
  window.addEventListener('resize', repaint);
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);

  return {
    show(next: Scene, nextReduced: boolean) {
      if (next !== scene) [from, started] = [shown, nextReduced || sharpness === 0 ? -Infinity : performance.now()];
      [scene, reduced] = [next, nextReduced];
      repaint();
      request();
    },
    stop() {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', repaint);
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
      relief?.dispose();
    },
  };
}

/** 全画面の背景。`full`の画面だけ動かし続け、ほかは着いたら止める。 */
export function Backdrop({ scene }: { scene: Scene }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const runner = useRef<ReturnType<typeof runRelief>>(undefined);
  const first = useRef(scene);
  const reduced = useReducedMotion();
  useEffect(() => {
    const running = runRelief(canvas.current!, first.current);
    runner.current = running;
    return () => running.stop();
  }, []);
  useEffect(() => runner.current?.show(scene, reduced), [scene, reduced]);
  return <canvas ref={canvas} className="backdrop" data-intensity={scene.intensity} aria-hidden="true" />;
}
