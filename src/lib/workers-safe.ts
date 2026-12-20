/**
 * Cloudflare Workers(`cloudflare/`)から直接importする`src/lib`のmodule。
 * ここに挙げたmoduleの依存グラフには、Node専用module(better-sqlite3、firebase-admin、
 * @google-cloud/*、next/*、node:fs等)を値としてimportしてはならない。
 * `tests/lib/workers-safe.test.ts`が検査する。
 */
export const WORKERS_SAFE_MODULES = [
  'src/lib/memory/cloud-service.ts',
  'src/lib/memory/rerank.ts',
  'src/lib/storage/firestore-metadata.ts',
  'src/lib/storage/object-key.ts',
  'src/lib/maintenance/firestore-store.ts',
  'src/lib/maintenance/service-core.ts',
  'src/lib/curation/firestore-store.ts',
  'src/lib/curation/service.ts',
  'src/lib/oauth/service-core.ts',
  'src/lib/oauth/sqlite-store.ts',
  'src/lib/auth/sql-store.ts',
  'src/lib/db/migrate-core.ts',
  'src/lib/graph/ppr.ts',
  'src/lib/graph/builder.ts',
  'src/lib/graph/kg-view.ts',
  'src/lib/memory/port.ts',
  'src/lib/auth/access-core.ts',
  'src/lib/mcp/server.ts',
  'src/lib/mcp/session-core.ts',
  'src/lib/mcp/principal-core.ts',
  'src/lib/mcp/context.ts',
  'src/lib/mcp/tools/compose.ts',
  'src/lib/mcp/tools/curation.ts',
  'src/lib/mcp/tools/maintenance.ts',
  'src/lib/mcp/tools/meta.ts',
  'src/lib/mcp/tools/read.ts',
  'src/lib/mcp/tools/setup.ts',
  'src/lib/mcp/tools/util.ts',
  'src/lib/mcp/tools/write.ts',
  'src/lib/telemetry/store-core.ts',
  'src/lib/telemetry/instrument.ts',
  'src/lib/maintenance/source-policy.ts',
  'src/lib/memory/types.ts',
  'src/lib/slug.ts',
] as const;
