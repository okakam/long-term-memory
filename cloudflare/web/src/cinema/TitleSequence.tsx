import { useEffect, useRef } from 'react';

import { cellPhase } from './block-assembly';
import { clamp01, easeOut, runCanvas, seededRandom, type Draw } from './canvas';
import { lockup } from './logo';
import { useReducedMotion } from './motion';

export const INTRO_MS = 2100;

const TAGLINE = 'KEEP THE CONTEXT / CARRY IT FORWARD';

interface Cell { x: number; y: number; covered: boolean; order: number; tint: number }
interface Title { image: HTMLCanvasElement; /** `image`の1pxあたりの画素数。 */ ratio: number; cells: Cell[]; size: number; left: number; top: number; right: number; bottom: number }

/** ロゴを別のcanvasへ描き、区画ごとに文字を含むかを調べる。 */
function buildTitle(width: number, height: number): Title | null {
  const image = document.createElement('canvas');
  // 高精細の画面でも輪郭がぼけないよう、画面の画素に合わせて描く。
  const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
  image.width = Math.round(width * ratio);
  image.height = Math.round(height * ratio);
  const context = image.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  // 狭い幅では正方形に積み、文字を大きく保つ。
  const narrow = width < 720;
  const logo = lockup(narrow ? 'square' : 'wide');
  const scale = Math.min((width * (narrow ? 0.72 : 0.56)) / logo.width, (height * 0.5) / logo.height, 10);
  const [logoWidth, logoHeight] = [logo.width * scale, logo.height * scale];
  const [x0, top] = [(width - logoWidth) / 2, height * 0.54 - logoHeight / 2];
  const gradient = context.createLinearGradient(0, 0, 0, logo.height);
  gradient.addColorStop(0, '#ffffff');
  gradient.addColorStop(0.55, '#eef4f7');
  gradient.addColorStop(1, '#a9bfcc');
  context.setTransform(scale * ratio, 0, 0, scale * ratio, x0 * ratio, top * ratio);
  context.fillStyle = 'rgb(247, 238, 30)';
  context.fill(new Path2D(logo.strata.d));
  context.fillStyle = gradient;
  for (const { d, x, y } of logo.glyphs) {
    const placed = new Path2D();
    placed.addPath(new Path2D(d), new DOMMatrix([1, 0, 0, 1, x, y]));
    context.fill(placed, 'evenodd');
  }

  const size = Math.max(5, Math.round(scale * 1.25));
  const [left, right, bottom] = [x0 - size, x0 + logoWidth + size, top + logoHeight];
  const pixels = context.getImageData(0, 0, image.width, image.height).data;
  const random = seededRandom(11);
  const cells: Cell[] = [];
  for (let y = top; y < bottom; y += size) {
    for (let x = left; x < right; x += size) {
      let covered = false;
      for (let dy = 1; dy < size && !covered; dy += 2) {
        for (let dx = 1; dx < size && !covered; dx += 2) {
          covered = pixels[(Math.floor((y + dy) * ratio) * image.width + Math.floor((x + dx) * ratio)) * 4 + 3] > 40;
        }
      }
      const distance = Math.abs(x - width / 2) / (width / 2);
      const order = clamp01(0.6 * distance + 0.4 * random());
      const tint = random();
      // 文字の外にも一瞬だけブロックを出し、塊から文字が残るように見せる。
      if (covered || tint > 0.5) cells.push({ x, y, covered, order, tint });
    }
  }
  return { image, ratio, cells, size, left, top, right, bottom };
}

function drawTitle(done: boolean): Draw {
  let title: Title | null = null;
  let builtFor = '';
  return (context, width, height, elapsed) => {
    if (builtFor !== `${width}x${height}`) {
      builtFor = `${width}x${height}`;
      title = buildTitle(width, height);
    }
    if (!title) return;
    const seconds = done ? INTRO_MS / 1000 + elapsed / 1000 : elapsed / 1000;
    const { image, ratio, cells, size, left, top, right, bottom } = title;
    const center = width / 2;

    // 光の柱。落ちて広がり、細い光として残る。
    const fall = easeOut(seconds / 0.32);
    const spread = easeOut((seconds - 0.28) / 0.7);
    const beam = 3 + spread * width * 0.2;
    const light = context.createLinearGradient(center - beam, 0, center + beam, 0);
    const strength = 0.95 - spread * 0.87;
    light.addColorStop(0, 'rgba(45, 212, 245, 0)');
    light.addColorStop(0.5, `rgba(140, 236, 255, ${strength})`);
    light.addColorStop(1, 'rgba(45, 212, 245, 0)');
    context.fillStyle = light;
    context.fillRect(center - beam, 0, beam * 2, height * fall);
    context.fillStyle = `rgba(220, 250, 255, ${0.9 - spread * 0.8})`;
    context.fillRect(center - 1, 0, 2, height * fall);

    // 着地で広がる枠。
    const ring = clamp01((seconds - 0.28) / 0.8);
    if (ring > 0 && ring < 1) {
      context.strokeStyle = `rgba(45, 212, 245, ${0.7 * (1 - ring)})`;
      for (const scale of [1, 0.72, 0.45]) {
        const [w, h] = [width * easeOut(ring) * scale, height * 0.8 * easeOut(ring) * scale];
        context.strokeRect(center - w / 2, height * 0.54 - h / 2, w, h);
      }
    }

    const progress = clamp01((seconds - 0.3) / 1.45);
    // 完成後は、ときどき横にずれる。
    const beat = seconds % 5.2;
    const glitch = seconds > 3 && beat < 0.16;
    if (progress === 1) {
      context.shadowColor = 'rgba(4, 8, 14, .8)';
      context.shadowBlur = 22;
      context.drawImage(image, 0, 0, width, height);
      context.shadowBlur = 0;
      if (glitch) {
        for (const [index, offset] of [[1, 16], [4, -22], [7, 12], [11, -9]]) {
          const y = top + index * size;
          context.clearRect(left - 30, y, right - left + 60, size);
          context.drawImage(image, 0, y * ratio, image.width, size * ratio, offset, y, width, size);
        }
      }
    } else {
      for (const cell of cells) {
        const phase = cellPhase(progress, cell.order);
        if (phase === 'none') continue;
        if (phase === 'glyph') {
          if (cell.covered) context.drawImage(image, cell.x * ratio, cell.y * ratio, size * ratio, size * ratio, cell.x, cell.y, size, size);
          continue;
        }
        const drop = (1 - easeOut((progress - cell.order * 0.6) / 0.16)) * size * 9;
        context.fillStyle = cell.tint > 0.94 ? 'rgba(247, 238, 30, .95)' : `rgba(${60 + cell.tint * 150}, 225, 250, ${cell.covered ? 0.92 : 0.4})`;
        context.fillRect(cell.x + 0.5, cell.y - drop + 0.5, size - 1, size - 1);
      }
    }

    // 角括弧と目盛り。
    const frame = easeOut((seconds - 0.6) / 0.5);
    context.globalAlpha = frame;
    context.strokeStyle = 'rgba(232, 242, 247, .85)';
    context.lineWidth = 3;
    const gap = 16 + (1 - frame) * 60;
    for (const [x, direction] of [[left - gap, 1], [right + gap, -1]]) {
      context.beginPath();
      context.moveTo(x + direction * 9, top);
      context.lineTo(x, top);
      context.lineTo(x, bottom);
      context.lineTo(x + direction * 9, bottom);
      context.stroke();
    }
    const bars = seededRandom(3);
    context.fillStyle = 'rgba(210, 240, 250, .75)';
    for (let x = right - 130; x < right; x += 2 + bars() * 5) context.fillRect(x, bottom + 14, 1 + bars() * 2, 12);
    context.fillStyle = 'rgba(45, 212, 245, .8)';
    context.fillRect(left, bottom + 19, (right - left - 150) * frame, 1.5);
    context.font = '700 12px "Helvetica Neue", Arial, sans-serif';
    context.fillStyle = '#dbe6ec';
    context.fillText(TAGLINE, left, bottom + 44);
    context.globalAlpha = 1;
  };
}

/** ログイン画面の題字。`done`なら完成した状態から描く。 */
export function TitleSequence({ done }: { done: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const reduced = useReducedMotion();
  useEffect(() => runCanvas(canvas.current!, drawTitle(done), { animate: !reduced, fps: done ? 30 : 60 }), [done, reduced]);
  return <div className="title-stage" aria-hidden="true"><canvas ref={canvas} /></div>;
}
