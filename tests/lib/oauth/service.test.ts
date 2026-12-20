import Database from 'better-sqlite3';
import { expect, test } from 'vitest';

import { migrateAuthLocal } from '@/lib/auth/migrate';
import { DcrClientRegistrationSchema } from '@/lib/oauth/service';
import { SqliteOAuthStore } from '@/lib/oauth/sqlite-store';
import { LocalIndexStore } from '@/lib/storage/local-index';

import { defineOAuthServiceContract } from '../../contracts/oauth-service.contract';

const callback = 'http://127.0.0.1/callback/codex';

defineOAuthServiceContract('SQLite (better-sqlite3)', async () => {
  const db = new Database(':memory:');
  migrateAuthLocal(db);
  return new SqliteOAuthStore(new LocalIndexStore(db));
});

test('DCR schemaは許可値を正規化し、未知・unsupported metadataを保存しない', () => {
  expect(DcrClientRegistrationSchema.parse({
    client_name: 'Codex', redirect_uris: [callback],
  })).toEqual({
    clientName: 'Codex', redirectUris: [callback], grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'], tokenEndpointAuthMethod: 'none',
  });
  for (const input of [
    { redirect_uris: [callback, callback] },
    { redirect_uris: [callback], grant_types: ['client_credentials'] },
    { redirect_uris: [callback], response_types: ['token'] },
    { redirect_uris: [callback], token_endpoint_auth_method: 'client_secret_post' },
    { redirect_uris: ['http://localhost:0/callback'] },
    { redirect_uris: [callback], unknown: 'discard-me' },
  ]) {
    expect(() => DcrClientRegistrationSchema.parse(input)).toThrow();
  }
});
