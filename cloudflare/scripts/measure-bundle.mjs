// `pnpm build`(wrangler deploy --dry-run --outdir dist)の出力サイズを計測する。
// 2026-09以降のWorkers上限は全プラン非圧縮64MiB。旧Free上限(圧縮後3MB)も参考に出す。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const dir = process.argv[2] ?? new URL('../dist', import.meta.url).pathname;
const files = [];
const walk = (d) => {
  for (const name of readdirSync(d)) {
    const p = join(d, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(m?js|wasm)$/.test(name)) files.push(p);
  }
};
walk(dir);
const raw = Buffer.concat(files.map((f) => readFileSync(f)));
const rawBytes = raw.length;
const gzipBytes = gzipSync(raw, { level: 9 }).length;
const limitBytes = 64 * 1024 * 1024;
console.log(JSON.stringify({ files: files.length, rawBytes, gzipBytes, limitBytes, ratio: rawBytes / limitBytes, legacyFreeGzipLimitBytes: 3_000_000 }, null, 2));
