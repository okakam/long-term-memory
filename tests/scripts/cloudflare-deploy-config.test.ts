import { readFileSync } from 'node:fs';

import { describe, expect, test } from 'vitest';

import { assertDatabaseMatches, assertDeploySecrets, assertReleaseCommit, parseJsonc, renderDeployConfig } from '../../cloudflare/scripts/deploy-config.mjs';

const base = parseJsonc(readFileSync('cloudflare/wrangler.jsonc', 'utf8'));
const settings = {
  workerName: 'ltm-staging',
  publicUrl: 'https://ltm-staging.example.workers.dev',
  d1DatabaseName: 'ltm-core-staging',
  d1DatabaseId: '11111111-2222-4333-8444-555555555555',
  r2BucketName: 'ltm-markdown-staging',
  curatorUserId: 'curator-uid',
  firebase: { projectId: 'demo-project', apiKey: 'demo-key', authDomain: 'demo-project.firebaseapp.com', appId: '1:1:web:1' },
};

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected a failure');
}

describe('renderDeployConfig', () => {
  test('stagingの値を重ね、認証とOAuthを必ず有効にする', () => {
    const config = renderDeployConfig(base, settings, 'staging');
    expect(config).toMatchObject({
      name: 'ltm-staging',
      d1_databases: [{ binding: 'DB', database_name: 'ltm-core-staging', database_id: settings.d1DatabaseId, migrations_dir: 'migrations' }],
      r2_buckets: [{ binding: 'MARKDOWN', bucket_name: 'ltm-markdown-staging' }],
      vars: {
        AUTH_REQUIRED: '1',
        MCP_OAUTH_ENABLED: '1',
        MCP_PUBLIC_URL: settings.publicUrl,
        MCP_ALLOWED_ORIGINS: settings.publicUrl,
        LTM_CURATOR_USER_ID: 'curator-uid',
        FIREBASE_PROJECT_ID: 'demo-project',
        FIREBASE_API_KEY: 'demo-key',
        FIREBASE_AUTH_DOMAIN: 'demo-project.firebaseapp.com',
        FIREBASE_APP_ID: '1:1:web:1',
        ALLOWED_EMAIL_DOMAIN: 'okakam.net',
      },
    });
    // 設定ファイルは同じdirectoryに置くので、相対pathやmigrationsなど残りの項目はそのまま引き継ぐ。
    for (const key of ['main', 'assets', 'durable_objects', 'migrations', 'observability', 'triggers', 'rules']) {
      expect(config[key]).toEqual(base[key]);
    }
    expect(base.name).toBe('ltm-poc');
  });

  test('semanticSearchがtrueのときだけAI bindingを加える', () => {
    expect(renderDeployConfig(base, { ...settings, semanticSearch: true }, 'staging').ai).toEqual({ binding: 'AI' });
    for (const value of [undefined, false]) {
      expect(renderDeployConfig(base, { ...settings, semanticSearch: value }, 'staging')).not.toHaveProperty('ai');
    }
  });

  test.each(['true', 1, null])('semanticSearchが真偽値でなければ止める: %s', (value) => {
    expect(() => renderDeployConfig(base, { ...settings, semanticSearch: value as never }, 'staging')).toThrow('semanticSearchはtrueかfalseにしてください');
  });

  test('baseに認証を切る値があっても、出力は必ず有効にする', () => {
    const config = renderDeployConfig({ ...base, vars: { ...base.vars, AUTH_REQUIRED: '0', MCP_OAUTH_ENABLED: '0' } }, settings, 'staging');
    expect(config.vars).toMatchObject({ AUTH_REQUIRED: '1', MCP_OAUTH_ENABLED: '1' });
  });

  test.each([
    ['publicUrl', 'http://ltm-staging.example.workers.dev'],
    ['publicUrl', 'https://ltm-staging.example.workers.dev:8443'],
    ['publicUrl', 'https://ltm-staging.example.workers.dev/path'],
    ['publicUrl', 'https://ltm-staging.example.workers.dev/'],
    ['publicUrl', 'https://other.example.workers.dev'],
    ['publicUrl', 'https://ltm-staging.example.com'],
    ['publicUrl', 'not a url'],
    ['d1DatabaseId', '00000000-0000-0000-0000-000000000000'],
    ['d1DatabaseId', 'not-a-uuid'],
    ['d1DatabaseName', ''],
    ['r2BucketName', undefined],
    ['workerName', 'ltm-poc'],
    ['workerName', 'Bad Name'],
    // commit済みの設定にある名前は本番用なので、stagingには使わせない。
    ['r2BucketName', 'ltm-markdown'],
    ['d1DatabaseName', 'ltm-core'],
    ['curatorUserId', ''],
    ['curatorUserId', ' curator-uid'],
    ['r2BucketName', 'ltm-markdown-staging\n'],
  ])('%s=%jを拒否し、値をmessageに出さない', (key, value) => {
    const message = failure(() => renderDeployConfig(base, { ...settings, [key]: value } as typeof settings, 'staging'));
    expect(message).toContain(key);
    if (value) expect(message).not.toContain(value);
  });

  test('本番のWorker名は、publicUrlと一致していても拒否する', () => {
    const message = failure(() => renderDeployConfig(base, { ...settings, workerName: 'ltm', publicUrl: 'https://ltm.example.workers.dev' }, 'staging'));
    expect(message).toContain('workerName');
    expect(message).not.toContain('publicUrl');
  });

  test.each(['projectId', 'apiKey', 'authDomain', 'appId'])('firebase.%sが空なら拒否する', (key) => {
    expect(() => renderDeployConfig(base, { ...settings, firebase: { ...settings.firebase, [key]: '' } }, 'staging')).toThrow(`firebase.${key}`);
  });

  test('見本の設定は、書き換えないままでは使えない', () => {
    const example = JSON.parse(readFileSync('cloudflare/deploy-settings.example.json', 'utf8'));
    expect(Object.keys(example).sort()).toEqual([...Object.keys(settings), 'semanticSearch'].sort());
    expect(Object.keys(example.firebase).sort()).toEqual(Object.keys(settings.firebase).sort());
    expect(() => renderDeployConfig(base, example, 'staging')).toThrow();
  });
});

describe('productionのrenderDeployConfig', () => {
  const production = {
    ...settings,
    workerName: 'ltm',
    publicUrl: 'https://ltm.example.workers.dev',
    d1DatabaseName: 'ltm-core',
    r2BucketName: 'ltm-markdown',
  };

  test('本番の名前だけを受け付け、認証とOAuthを有効にする', () => {
    expect(renderDeployConfig(base, production, 'production')).toMatchObject({
      name: 'ltm',
      d1_databases: [{ binding: 'DB', database_name: 'ltm-core', database_id: settings.d1DatabaseId }],
      r2_buckets: [{ binding: 'MARKDOWN', bucket_name: 'ltm-markdown' }],
      vars: { AUTH_REQUIRED: '1', MCP_OAUTH_ENABLED: '1', MCP_PUBLIC_URL: production.publicUrl, MCP_ALLOWED_ORIGINS: production.publicUrl },
    });
  });

  test.each([
    ['workerName', { workerName: 'ltm-staging', publicUrl: settings.publicUrl }],
    ['d1DatabaseName', { d1DatabaseName: 'ltm-core-staging' }],
    ['r2BucketName', { r2BucketName: 'ltm-markdown-staging' }],
  ])('stagingの%sを拒否する', (key, override) => {
    const message = failure(() => renderDeployConfig(base, { ...production, ...override }, 'production'));
    expect(message).toContain(key);
    expect(message).not.toContain('staging');
  });

  test('知らない環境名を拒否する', () => {
    expect(() => renderDeployConfig(base, production, 'prod' as 'production')).toThrow('環境');
  });
});

describe('assertReleaseCommit', () => {
  const release = { clean: true, head: 'a'.repeat(40), main: 'a'.repeat(40) };

  test('変更がなく、HEADがorigin/mainと同じときだけ通す', () => {
    expect(() => assertReleaseCommit(release)).not.toThrow();
  });

  test.each([
    ['未commitの変更', { clean: false }],
    ['origin/main', { head: 'b'.repeat(40) }],
    // gitの出力を取れなかったときに、空どうしの一致で通さない。
    ['origin/main', { head: '', main: '' }],
  ])('%sの条件を満たさなければ拒否する', (reason, override) => {
    expect(() => assertReleaseCommit({ ...release, ...override })).toThrow(reason);
  });
});

describe('assertDeploySecrets', () => {
  const secrets = { LTM_MAINTENANCE_TOKEN: 'secret-value-a', LTM_AUTO_MAINTENANCE_TOKEN: 'secret-value-b' };

  test('2つのsecretがそろっていれば通す', () => {
    expect(() => assertDeploySecrets(secrets)).not.toThrow();
  });

  test.each(['LTM_MAINTENANCE_TOKEN', 'LTM_AUTO_MAINTENANCE_TOKEN'])('%sがない・空なら拒否し、値をmessageに出さない', (key) => {
    for (const value of [undefined, '', '  ', 'secret-value-c\n']) {
      const message = failure(() => assertDeploySecrets({ ...secrets, [key]: value }));
      expect(message).toContain(key);
      expect(message).not.toContain('secret-value');
    }
  });

  test('2つに同じ値を使うと、通常棚卸しと共有集約の権限が分かれないので拒否する', () => {
    const message = failure(() => assertDeploySecrets({ ...secrets, LTM_AUTO_MAINTENANCE_TOKEN: secrets.LTM_MAINTENANCE_TOKEN }));
    expect(message).toContain('LTM_AUTO_MAINTENANCE_TOKEN');
    expect(message).not.toContain('secret-value');
  });
});

test.each(['x'.repeat(40), '', null])('終わったデータ移行のtokenがsecrets fileに残っていれば(%j)、deployを止める', (value) => {
  const secrets = { LTM_MAINTENANCE_TOKEN: 'm'.repeat(40), LTM_AUTO_MAINTENANCE_TOKEN: 'n'.repeat(40) };
  expect(() => assertDeploySecrets(secrets)).not.toThrow();
  const message = failure(() => assertDeploySecrets({ ...secrets, LTM_MIGRATION_TOKEN: value }));
  expect(message).toContain('LTM_MIGRATION_TOKENは使わなくなったので');
  expect(message).not.toMatch(/x{40}/);
});

describe('assertDatabaseMatches', () => {
  const other = { name: 'another-app', uuid: '99999999-2222-4333-8444-555555555555' };
  const staging = { name: settings.d1DatabaseName, uuid: settings.d1DatabaseId };

  test('d1DatabaseNameとd1DatabaseIdが同じD1を指すときだけ通す', () => {
    expect(() => assertDatabaseMatches([other, staging], settings)).not.toThrow();
  });

  test('別のD1のIDや、存在しない名前を拒否し、値をmessageに出さない', () => {
    const wrongId = failure(() => assertDatabaseMatches([other, staging], { ...settings, d1DatabaseId: other.uuid }));
    const missing = failure(() => assertDatabaseMatches([other], settings));
    for (const message of [wrongId, missing]) {
      expect(message).toContain('d1DatabaseId');
      expect(message).not.toMatch(/9999|1111|another-app/);
    }
  });
});
