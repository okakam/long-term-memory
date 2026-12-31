import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigation } from 'react-router';

import { clamp01, runCanvas, seededRandom, type Draw } from './canvas';
import { useReducedMotion } from './motion';
import { ACCENT_RGB, sceneFor, type Scene } from './scenes';

const DURATION = 440;

/** 画面全体を覆うブロックが、左上から崩れて消える。 */
function dissolve(scene: Scene): Draw {
  const accent = ACCENT_RGB[scene.accent];
  return (context, width, height, elapsed) => {
    const progress = clamp01(elapsed / DURATION);
    const size = Math.max(34, width / 26);
    const random = seededRandom(7);
    const [columns, rows] = [Math.ceil(width / size), Math.ceil(height / size)];
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const end = 0.16 + 0.42 * ((column / columns + row / rows) / 2) + 0.4 * random();
        const tint = random();
        if (progress >= end) continue;
        const [x, y] = [column * size, row * size];
        // 消える直前に光る。
        const hot = end - progress < 0.12 && progress > 0;
        context.fillStyle = hot
          ? tint > 0.8 ? `rgba(${ACCENT_RGB.amber}, .9)` : `rgba(${accent}, ${0.35 + tint * 0.5})`
          : '#04070c';
        context.fillRect(x, y, size + 1, size + 1);
        if (!hot && tint > 0.7) {
          context.fillStyle = `rgba(${accent}, ${(tint - 0.7) * 0.6})`;
          context.fillRect(x + 1, y + 1, size - 2, size - 2);
        }
      }
    }
  };
}

function Cut({ scene, onEnd }: { scene: Scene; onEnd: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // 新しい画面が一瞬見えないよう、browserが描く前に1枚目を描く。
  useLayoutEffect(() => runCanvas(canvas.current!, dissolve(scene), { animate: true }), [scene]);
  useEffect(() => {
    const timer = setTimeout(onEnd, DURATION);
    return () => clearTimeout(timer);
  }, [onEnd]);
  return (
    <>
      <canvas ref={canvas} />
      <p className="scene-cut" data-accent={scene.accent}><small>{scene.code}</small>{scene.name}</p>
    </>
  );
}

/** 画面(pathname)が変わったときの場面転換。clickは下の画面へ通すので、操作を待たせない。 */
export function SceneTransition() {
  const { pathname } = useLocation();
  const { state } = useNavigation();
  const reduced = useReducedMotion();
  const [current, setCurrent] = useState({ pathname, cut: 0 });
  const [finished, setFinished] = useState(0);

  if (current.pathname !== pathname) setCurrent({ pathname, cut: current.cut + 1 });
  const playing = !reduced && current.cut !== finished;

  return (
    <div className="scene-transition" aria-hidden="true">
      {state === 'idle' ? null : <i className="loading-beam" />}
      {playing ? <Cut key={current.cut} scene={sceneFor(current.pathname)} onEnd={() => setFinished(current.cut)} /> : null}
    </div>
  );
}
