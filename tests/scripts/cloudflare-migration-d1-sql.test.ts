import { readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

import { renderD1Sql, TABLE_QUERIES } from '../../scripts/cloudflare/migration/d1-sql';
import { buildBundle } from '../../scripts/cloudflare/migration/transform';
import { source } from './cloudflare-migration-fixture';

function openD1(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  for (const name of ['0001_auth.sql', '0002_web.sql']) db.exec(readFileSync(`cloudflare/migrations/${name}`, 'utf8'));
  return db;
}
const readAll = (db: Database.Database) => Object.fromEntries(Object.entries(TABLE_QUERIES).map(([table, sql]) => [table, db.prepare(sql).all()]));

it('記号・改行・日本語・nullを含む行を、そのままD1へ入れる。2回流しても増えない', () => {
  const bundle = buildBundle(source());
  const db = openD1();
  const sql = renderD1Sql(bundle);
  for (let round = 0; round < 2; round += 1) {
    db.exec(sql);
    expect(readAll(db)).toEqual({
      projects: bundle.auth.projects,
      project_members: bundle.auth.members,
      mcp_tokens: bundle.auth.tokens,
      telemetry_events: bundle.telemetry,
    });
  }
  expect(bundle.auth.tokens[0].label).toContain('DROP TABLE');
});

it('SQLの区切りになりうる文字を文に残さず、1行に1文だけを書く', () => {
  const lines = renderD1Sql(buildBundle(source())).trimEnd().split('\n');
  expect(lines).toHaveLength(1 + 1 + 1 + 3);
  for (const line of lines) expect(line).toMatch(/^INSERT INTO [^;]*;$/);
  expect(lines.join('')).not.toContain('--');
});

it('NUL文字を含む文字列は失敗する', () => {
  const bundle = buildBundle(source());
  bundle.auth.tokens[0].label = 'a\0b';
  expect(() => renderD1Sql(bundle)).toThrow('unsupported_value');
});
