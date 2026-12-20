import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, test } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../../..');

test('cloudflare/migrations/0001_auth.sqlはsrc/lib/auth/schema.sqlと同じDDLを持つ', () => {
  const schema = readFileSync(resolve(repoRoot, 'src/lib/auth/schema.sql'), 'utf8');
  const migration = readFileSync(resolve(repoRoot, 'cloudflare/migrations/0001_auth.sql'), 'utf8');
  const withoutLeadingComments = migration.split('\n').filter((line, index, lines) =>
    !(line.startsWith('--') && lines.slice(0, index).every((previous) => previous.startsWith('--')))).join('\n');
  expect(withoutLeadingComments).toBe(schema);
});
