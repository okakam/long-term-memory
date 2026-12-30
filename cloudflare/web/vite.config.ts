import { resolve } from 'node:path';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const webRoot = import.meta.dirname;
const repoRoot = resolve(webRoot, '../..');

export default defineConfig({
  root: webRoot,
  // 既定では`web/node_modules/`を作ってしまうので、依存と同じ場所へ置く。
  cacheDir: resolve(webRoot, '../node_modules/.vite'),
  plugins: [react()],
  resolve: {
    // `@/`はWorkerと共有するルートの`src/`。
    alias: { '@': resolve(repoRoot, 'src') },
    dedupe: ['react', 'react-dom'],
  },
  // `cloudflare/dist`はWorkerの出力なので分ける。bundleは分割しない(deploy後に古い画面が消えたchunkを読みに行かない)。
  build: { outDir: resolve(webRoot, '../dist-web'), emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: { fs: { allow: [repoRoot] } },
  test: { environment: 'happy-dom', include: ['test/**/*.test.{ts,tsx}'] },
});
