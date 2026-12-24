import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';

test('migrations/の全fileがapplyD1Migrationsで順に適用され、web・telemetryの表ができる', async () => {
  const names = env.TEST_MIGRATIONS.map((migration) => migration.name);
  expect(names.slice(0, 2)).toEqual(['0001_auth.sql', '0002_web.sql']);
  const applied = await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>();
  expect(applied.results.map((row) => row.name)).toEqual(names);
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'web_sessions', 'telemetry_events') ORDER BY name",
  ).all<{ name: string }>();
  expect(tables.results.map((row) => row.name)).toEqual(['telemetry_events', 'users', 'web_sessions']);
});
