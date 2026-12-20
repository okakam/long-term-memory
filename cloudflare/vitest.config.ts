import { resolve } from 'node:path';

import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

const repoRoot = resolve(import.meta.dirname, '..');

// ルートのsrc/libをWorkers実行環境(workerd)で検証する。
// Node専用依存のない既存テストは、そのままここで実行する。
const sharedRootTests = [
  'tests/lib/rerank.test.ts',
  'tests/lib/slug.test.ts',
  'tests/lib/datetime.test.ts',
  'tests/lib/graph/ppr.test.ts',
  'tests/lib/graph/build-kg-graph.test.ts',
  'tests/lib/graph/kg-view.test.ts',
  'tests/lib/markdown/frontmatter.test.ts',
  'tests/lib/markdown/frontmatter.supersedes.test.ts',
  'tests/lib/memory/mutex.test.ts',
  'tests/lib/memory/rrf.test.ts',
  'tests/lib/maintenance/policy.test.ts',
  'tests/lib/curation/window.test.ts',
  'tests/lib/oauth/crypto.test.ts',
  'tests/lib/oauth/redirect.test.ts',
  'tests/lib/oauth/authorization-csp.test.ts',
  'tests/lib/mcp/auth.test.ts',
  'tests/lib/mcp/compose.test.ts',
  'tests/lib/mcp/schemas.test.ts',
  'tests/lib/mcp/principal-core.test.ts',
  'tests/lib/mcp/session-core.test.ts',
  'tests/lib/mcp/tool-list-cache.test.ts',
  'tests/lib/http/mcp-handlers.test.ts',
  'tests/lib/telemetry/query.test.ts',
  'tests/lib/telemetry/window.test.ts',
  'tests/lib/telemetry/store-core.test.ts',
  'tests/lib/auth/auth-error.test.ts',
  'tests/lib/auth/email-domain.test.ts',
  'tests/lib/auth/access-core.test.ts',
  'tests/lib/eval/metrics.test.ts',
].map((path) => resolve(repoRoot, path));

export default defineConfig({
  plugins: [cloudflareTest(async () => ({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        // test/apply-migrations.tsがD1へ適用する。
        TEST_MIGRATIONS: await readD1Migrations(resolve(import.meta.dirname, 'migrations')),
        // secretsとcuratorのUID(test専用の値)。varsと同じくprocess.envにも入る。
        LTM_CURATOR_USER_ID: 'curator-1',
        LTM_MAINTENANCE_TOKEN: 'test-maintenance-token',
        LTM_AUTO_MAINTENANCE_TOKEN: 'test-auto-maintenance-token',
      },
    },
  }))],
  resolve: { alias: { '@': resolve(repoRoot, 'src') } },
  server: { fs: { allow: [repoRoot] } },
  test: { include: ['test/**/*.test.ts', ...sharedRootTests], setupFiles: ['./test/apply-migrations.ts'], testTimeout: 30_000 },
});
