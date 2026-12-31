export type Draw = (context: CanvasRenderingContext2D, width: number, height: number, elapsed: number) => void;

interface CanvasOptions {
  /** falseなら、大きさが変わったときだけ1枚描く。 */
  animate: boolean;
  fps?: number;
}

/**
 * canvasを要素の大きさに合わせて描く。最初の1枚は呼び出しの中で描く。
 * tabが隠れている間は`requestAnimationFrame`が止まる。Canvasを使えない環境では何もしない。
 */
export function runCanvas(canvas: HTMLCanvasElement, draw: Draw, { animate, fps = 60 }: CanvasOptions): () => void {
  const context = canvas.getContext('2d');
  if (!context) return () => undefined;
  const start = performance.now();
  const interval = 1000 / fps - 4;
  let last = start;
  let frame = 0;

  function paint(now: number) {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!context || width === 0 || height === 0) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    const [pixelWidth, pixelHeight] = [Math.round(width * ratio), Math.round(height * ratio)];
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    context.globalAlpha = 1;
    draw(context, width, height, Math.max(0, now - start));
  }

  function tick(now: number) {
    if (now - last >= interval) {
      last = now;
      paint(now);
    }
    frame = requestAnimationFrame(tick);
  }

  paint(start);
  if (animate) {
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }
  const onResize = () => paint(start);
  window.addEventListener('resize', onResize);
  return () => window.removeEventListener('resize', onResize);
}

/** 毎回同じ並びになる乱数(0以上1未満)。描くたびに配置が変わらないようにする。 */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
export const easeOut = (value: number) => 1 - (1 - clamp01(value)) ** 3;
