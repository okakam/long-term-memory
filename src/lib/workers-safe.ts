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
] as const;
