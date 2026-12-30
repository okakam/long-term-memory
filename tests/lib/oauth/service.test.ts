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

test('DCR schemaは許可値を正規化し、unsupported metadataを拒否する', () => {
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
  ]) {
    expect(() => DcrClientRegistrationSchema.parse(input)).toThrow();
  }
});

test('DCR schemaは未知のmetadataを無視し、登録内容へ残さない(RFC 7591)', () => {
  expect(DcrClientRegistrationSchema.parse({
    client_name: 'MCP client', redirect_uris: [callback],
    client_uri: 'https://client.example', software_id: 'id', software_version: '1', unknown: 'discard-me',
  })).toEqual({
    clientName: 'MCP client', redirectUris: [callback], grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'], tokenEndpointAuthMethod: 'none',
  });
});

test('application_typeはcallbackの種類と一致するときだけ受け付ける', () => {
  const claude = 'https://claude.ai/api/mcp/auth_callback';
  expect(DcrClientRegistrationSchema.parse({ redirect_uris: [claude], application_type: 'web' }).applicationType).toBe('web');
  expect(DcrClientRegistrationSchema.parse({ redirect_uris: [callback], application_type: 'native' }).applicationType).toBe('native');
  expect(DcrClientRegistrationSchema.parse({ redirect_uris: [claude] })).not.toHaveProperty('applicationType');
  for (const input of [
    { redirect_uris: [claude], application_type: 'native' },
    { redirect_uris: [callback], application_type: 'web' },
    { redirect_uris: [claude], application_type: 'other' },
  ]) {
    expect(() => DcrClientRegistrationSchema.parse(input)).toThrow();
  }
});
