#!/usr/bin/env node
// `wrangler dev`(ローカル)へsmokeの前提(user・project `smoke`・自動棚卸しの有効化・PAT)を作る。
// 裏口のrouteは作らず、ローカルD1へweb sessionの行を1つ入れたあと、そのcookieで実際のweb APIを呼ぶ。
//
// 使い方(cloudflare/で`pnpm dev`を起動した状態で):
//   PAT=$(node cloudflare/scripts/dev-bootstrap.mjs)
//   SESSION=$(node cloudflare/scripts/dev-bootstrap.mjs --web-session)
// 標準出力にはPAT(`--web-session`ではsessionの値)だけを出し、進行状況は標準エラーへ出す。PAT・session IDはファイルへ書かない。
// `--web-session`はWeb UIの画面確認用で、PATを作らず、8時間有効の`ltm_session` cookieの値だけを出して失効させない。
//
// 環境変数(すべて省略可):
//   LTM_DEV_URL            wrangler devのURL(既定 http://localhost:8787)
//   LTM_SMOKE_PROJECT_ID   作るproject(既定 smoke)
//   LTM_DEV_PERSIST_TO     wrangler devに--persist-toを付けたときの同じdirectory
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const baseUrl = (process.env.LTM_DEV_URL ?? 'http://localhost:8787').replace(/\/+$/, '');
const projectId = process.env.LTM_SMOKE_PROJECT_ID ?? 'smoke';
const persistTo = process.env.LTM_DEV_PERSIST_TO;
const webSession = process.argv.includes('--web-session');
// wrangler.jsoncのd1_databases[0].database_name。
const database = 'ltm-core';
// smoke専用のローカルuser。Firebaseには存在しないので、Web UIからはログインできない。
const smokeUser = { uid: 'local-smoke-user', email: 'local-smoke-user@localhost.invalid' };
// `cloudflare/src/routes/same-origin.ts`のsame-origin guardを通すため、状態を変える呼び出しに付ける。
const origin = new URL(baseUrl).origin;
// `src/lib/auth/session-cookie.ts`のSESSION_COOKIE_NAME。
const SESSION_COOKIE_NAME = 'ltm_session';

const log = (message) => process.stderr.write(`[dev-bootstrap] ${message}\n`);

function wrangler(args) {
  const extra = persistTo ? ['--persist-to', persistTo] : [];
  const result = spawnSync(join(packageDir, 'node_modules', '.bin', 'wrangler'), [...args, ...extra], {
    cwd: packageDir,
    encoding: 'utf8',
    // 確認の問い合わせを出さない(CI相当の非対話実行)。
    env: { ...process.env, CI: '1' },
  });
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    throw new Error(`wrangler ${args.slice(0, 3).join(' ')} failed (exit ${result.status})`);
  }
}

/**
 * `cloudflare/src/storage/d1-web-session-store.ts`のsession IDとhashと同じ計算。
 * IDは32 byteの乱数をpaddingなしのbase64url(43文字)にし、D1にはUTF-8のSHA-256の小文字hexだけを保存する(saltなし)。
 */
function newSession() {
  const id = randomBytes(32).toString('base64url');
  return { id, hash: createHash('sha256').update(id, 'utf8').digest('hex') };
}

async function api(method, path, { cookie, body } = {}) {
  const headers = { cookie: `${SESSION_COOKIE_NAME}=${cookie}` };
  if (method !== 'GET') headers.origin = origin;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, text };
}

function expectStatus(label, response, allowed) {
  if (!allowed.includes(response.status)) {
    throw new Error(`${label}: HTTP ${response.status} ${response.text.slice(0, 200)}`);
  }
  log(`${label}: HTTP ${response.status}`);
}

async function waitForServer() {
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // wrangler devの起動待ち。
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`wrangler dev is not reachable at ${baseUrl} (start it with pnpm --dir cloudflare dev)`);
}

async function main() {
  await waitForServer();

  log('applying D1 migrations (local)');
  wrangler(['d1', 'migrations', 'apply', database, '--local']);

  const now = new Date();
  // 既定はbootstrapの間だけ使う短いsession(最後に失効させる)。`--web-session`はbrowserで使うので8時間にする。
  const lifetimeMs = webSession ? 8 * 60 * 60 * 1000 : 10 * 60 * 1000;
  const expiresAt = new Date(now.getTime() + lifetimeMs).toISOString();
  const session = newSession();
  // 値は固定の識別子・ISO時刻・hexだけなので、SQLへそのまま埋め込める。
  const sql = [
    `INSERT INTO users (uid, email, display_name, last_sign_in_at) VALUES ('${smokeUser.uid}', '${smokeUser.email}', NULL, '${now.toISOString()}')`,
    `ON CONFLICT(uid) DO UPDATE SET last_sign_in_at = excluded.last_sign_in_at;`,
    `INSERT INTO web_sessions (id_hash, uid, created_at, expires_at, revoked_at) VALUES ('${session.hash}', '${smokeUser.uid}', '${now.toISOString()}', '${expiresAt}', NULL);`,
  ].join(' ');
  log('inserting the smoke user and a web session (hash only) into local D1');
  wrangler(['d1', 'execute', database, '--local', '--command', sql]);

  const cookie = session.id;
  // `--web-session`でsessionを出力できたときだけtrue(失効させない)。途中で失敗したsessionは失効させる。
  let keepSession = false;
  try {
    expectStatus(`POST /api/projects (${projectId})`, await api('POST', '/api/projects', { cookie, body: { project_id: projectId } }), [201, 409]);

    const current = await api('GET', `/api/projects/${projectId}/maintenance`, { cookie });
    expectStatus('GET maintenance settings', current, [200]);
    const settings = JSON.parse(current.text);
    if (settings.enabled) {
      log('auto maintenance is already enabled');
    } else {
      expectStatus('PATCH maintenance settings (enabled)', await api('PATCH', `/api/projects/${projectId}/maintenance`, {
        cookie,
        body: { ...settings, enabled: true },
      }), [200]);
    }

    if (webSession) {
      process.stdout.write(`${cookie}\n`);
      keepSession = true;
      return;
    }

    const created = await api('POST', '/api/auth/tokens', { cookie, body: { label: `local smoke ${now.toISOString()}` } });
    expectStatus('POST /api/auth/tokens', created, [201]);
    const { token } = JSON.parse(created.text);
    if (typeof token !== 'string' || !token) throw new Error('PAT missing in the response');
    process.stdout.write(`${token}\n`);
  } finally {
    // bootstrapのsessionは使い終わったら失効させる(cookieは返していないが、D1の行も無効にする)。
    // 失効の失敗は警告だけにする。元の例外を隠さず、PATを出力したあとのexit codeも変えない
    // (sessionは10分、`--web-session`では8時間で期限が切れる)。
    if (!keepSession) {
      try {
        expectStatus('DELETE /api/auth/session', await api('DELETE', '/api/auth/session', { cookie }), [204]);
      } catch (cleanupError) {
        log(`warning: failed to revoke the bootstrap session (it expires in ${webSession ? '8 hours' : '10 minutes'}): ${
          cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
    }
  }
}

main().catch((error) => {
  log(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
