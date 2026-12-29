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
    // Next.jsと共有するcomponent(`src/components`)を変更せずに使うため、`next/*`をReact Routerのshimへ差し替える。
    alias: {
      '@': resolve(repoRoot, 'src'),
      'next/link': resolve(webRoot, 'src/shims/next-link.tsx'),
      'next/navigation': resolve(webRoot, 'src/shims/next-navigation.ts'),
    },
    // `src/`はルートの、SPAは`cloudflare/`の`node_modules`からReactを解決するので、1つにまとめる。
    dedupe: ['react', 'react-dom'],
  },
  // browserに`process`はない。未設定として扱い、`firebase-client.ts`に`/api/auth/config`から設定を取らせる。
  define: {
    'process.env.NEXT_PUBLIC_FIREBASE_API_KEY': 'undefined',
    'process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN': 'undefined',
    'process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID': 'undefined',
    'process.env.NEXT_PUBLIC_FIREBASE_APP_ID': 'undefined',
  },
  // `cloudflare/dist`はWorkerの出力なので分ける。bundleは分割しない(deploy後に古い画面が消えたchunkを読みに行かない)。
  build: { outDir: resolve(webRoot, '../dist-web'), emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: { fs: { allow: [repoRoot] } },
  test: { environment: 'happy-dom', include: ['test/**/*.test.{ts,tsx}'], setupFiles: ['test/setup.ts'] },
});
