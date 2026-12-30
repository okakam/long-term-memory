import { defineConfig } from 'vitest/config';

// 設定がないとVitestは親のルートの設定を読み、ルートの依存を入れないCIで失敗する。
export default defineConfig({
  test: { environment: 'node' },
});
