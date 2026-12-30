import { defineConfig, globalIgnores } from 'eslint/config';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default defineConfig([
  tseslint.configs.recommended,
  {
    files: ['cloudflare/web/**/*.{ts,tsx}'],
    extends: [react.configs.flat.recommended, react.configs.flat['jsx-runtime'], reactHooks.configs.flat.recommended],
    settings: { react: { version: '19.3' } },
  },
  globalIgnores(['build/**', 'coverage/**', 'functions/lib/**', 'cloudflare/dist/**', 'cloudflare/dist-web/**', 'cloudflare/.wrangler/**']),
]);
