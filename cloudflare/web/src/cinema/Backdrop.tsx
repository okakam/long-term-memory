import { useEffect, useRef } from 'react';

import { runCanvas, seededRandom, type Draw } from './canvas';
import { useReducedMotion } from './motion';
import { ACCENT_RGB, type Scene } from './scenes';

const random = seededRandom(20);
const many = <T,>(count: number, make: () => T): T[] => Array.from({ length: count }, make);

const towers = many(64, () => ({ width: 0.4 + random() * 1.4, height: random() ** 1.8, lit: random(), phase: random() * 7 }));
const marks = many(26, () => ({ x: random(), y: random() * 0.8, size: 4 + random() * 8, phase: random() * 7, warm: random() > 0.55 }));
const embers = many(70, () => ({ x: random(), y: random(), speed: 0.012 + random() * 0.045, size: 0.6 + random() * 1.9, sway: random() * 7 }));
const shafts = many(7, () => ({ x: random(), width: 0.02 + random() * 0.09, speed: 0.004 + random() * 0.012, alpha: 0.03 + random() * 0.07 }));

/** 中心を空けた、4本の斜め線の印。 */
function mark(context: CanvasRenderingContext2D, x: number, y: number, size: number) {
  context.beginPath();
  for (const [dx, dy] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
    context.moveTo(x + dx * size * 0.4, y + dy * size * 0.4);
    context.lineTo(x + dx * size, y + dy * size);
  }
  context.stroke();
}

function contours(context: CanvasRenderingContext2D, width: number, height: number, accent: string, seconds: number) {
  context.lineWidth = 1;
  for (let ring = 0; ring < 9; ring += 1) {
    context.strokeStyle = `rgba(${accent}, ${0.09 - ring * 0.007})`;
    context.beginPath();
    for (let step = 0; step <= 60; step += 1) {
      const angle = (step / 60) * Math.PI * 2;
      const radius = (70 + ring * 46) * (1 + 0.12 * Math.sin(angle * 3 + ring * 0.5 + seconds * 0.12));
      const [x, y] = [width * 0.88 + Math.cos(angle) * radius, height * 0.16 + Math.sin(angle) * radius * 0.8];
      if (step === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    }
    context.stroke();
  }
}

function skyline(context: CanvasRenderingContext2D, width: number, height: number, seconds: number) {
  const base = height * 0.94;
  const glow = context.createLinearGradient(0, height * 0.45, 0, base);
  glow.addColorStop(0, 'rgba(255, 106, 20, 0)');
  glow.addColorStop(1, 'rgba(255, 112, 24, .34)');
  context.fillStyle = glow;
  context.fillRect(0, height * 0.45, width, base - height * 0.45);

  const unit = Math.max(16, width / 64);
  let x = 0;
  for (const tower of towers) {
    const towerWidth = unit * tower.width;
    const top = base - 18 - tower.height * height * 0.2;
    context.fillStyle = 'rgba(5, 7, 11, .9)';
    context.fillRect(x, top, towerWidth, height - top);
    if (tower.lit > 0.45) {
      context.fillStyle = `rgba(255, 150, 60, ${0.18 + 0.2 * (1 + Math.sin(seconds * 0.9 + tower.phase))})`;
      context.fillRect(x, top, towerWidth, 1.5);
      context.fillRect(x + towerWidth * 0.3, top + 8, 2, Math.min(40, (base - top) * 0.5));
    }
    x += towerWidth;
    if (x > width) break;
  }
  context.fillStyle = 'rgba(3, 5, 9, .82)';
  context.fillRect(0, base, width, height - base);
}

function drawScene(scene: Scene): Draw {
  const accent = ACCENT_RGB[scene.accent];
  const full = scene.intensity === 'full';
  return (context, width, height, elapsed) => {
    const seconds = elapsed / 1000;
    // 狭い幅は処理も弱いことが多いので、粒子を減らす。
    const density = width < 720 ? 0.4 : 1;
    contours(context, width, height, accent, full ? seconds : 0);
    if (full) {
      context.globalCompositeOperation = 'lighter';
      for (const shaft of shafts) {
        const x = ((shaft.x + seconds * shaft.speed) % 1.2 - 0.1) * width;
        const gradient = context.createLinearGradient(x, 0, x + shaft.width * width, 0);
        gradient.addColorStop(0, `rgba(${accent}, 0)`);
        gradient.addColorStop(0.5, `rgba(${accent}, ${shaft.alpha})`);
        gradient.addColorStop(1, `rgba(${accent}, 0)`);
        context.fillStyle = gradient;
        context.fillRect(x, 0, shaft.width * width, height);
      }
      context.globalCompositeOperation = 'source-over';
      skyline(context, width, height, seconds);
      for (const ember of embers.slice(0, embers.length * density)) {
        const progress = (ember.y + seconds * ember.speed) % 1;
        context.fillStyle = `rgba(255, ${140 + Math.round(70 * progress)}, 70, ${0.75 * Math.sin(progress * Math.PI)})`;
        context.fillRect(ember.x * width + Math.sin(seconds * 0.6 + ember.sway) * 16, height * (1 - progress * 0.75), ember.size, ember.size);
      }
    }
    context.lineWidth = 1.6;
    for (const item of marks.slice(0, marks.length * (full ? density : 0.4))) {
      const pulse = full ? 0.5 + 0.5 * Math.sin(seconds * 1.3 + item.phase) : 0.4;
      context.strokeStyle = `rgba(${item.warm ? ACCENT_RGB.amber : accent}, ${(full ? 0.5 : 0.22) * pulse})`;
      mark(context, item.x * width, item.y * height, item.size);
    }
  };
}

/** 全画面の背景。`full`の区画だけ動かし続ける。 */
export function Backdrop({ scene }: { scene: Scene }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const reduced = useReducedMotion();
  useEffect(
    () => runCanvas(canvas.current!, drawScene(scene), { animate: scene.intensity === 'full' && !reduced, fps: 30 }),
    [scene, reduced],
  );
  return <canvas ref={canvas} className="backdrop" aria-hidden="true" />;
}
