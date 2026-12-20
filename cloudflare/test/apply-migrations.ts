import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';

// 適用済みのmigrationは記録され、再適用されない。
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
