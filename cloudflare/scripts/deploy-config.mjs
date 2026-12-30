// deploy用のwrangler設定を、commit済みの`wrangler.jsonc`と非公開の設定(`.deploy/<env>.json`)から作る。
// publicリポジトリなので、例外のmessageには項目名だけを入れ、値は入れない(CIやissueへ貼られても漏れないようにする)。
import ts from 'typescript';

/**
 * @typedef {object} DeploySettings
 * @property {string} workerName
 * @property {string} publicUrl https://<workerName>.<subdomain>.workers.dev (末尾の/なし)
 * @property {string} d1DatabaseName
 * @property {string} d1DatabaseId
 * @property {string} r2BucketName
 * @property {string} curatorUserId
 * @property {{ projectId: string, apiKey: string, authDomain: string, appId: string }} firebase
 */

const POC_WORKER_NAME = 'ltm-poc';
const DUMMY_DATABASE_ID = '00000000-0000-0000-0000-000000000000';
const SECRET_NAMES = ['LTM_MAINTENANCE_TOKEN', 'LTM_AUTO_MAINTENANCE_TOKEN'];

/**
 * @param {string} text
 * @returns {Record<string, any>}
 */
export function parseJsonc(text) {
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', text);
  if (error) throw new Error('wrangler.jsoncを読めません');
  return config;
}

/**
 * @param {unknown} value
 * @param {string} key
 * @returns {string}
 */
function required(value, key) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key}が空です`);
  // 貼り付けで混ざった空白や改行は、UIDやtokenが黙って一致しない原因になる。
  if (value !== value.trim()) throw new Error(`${key}の前後に空白か改行があります`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} key
 * @param {string} reserved `wrangler.jsonc`にある名前(本番用)。stagingと取り違えないように拒否する。
 */
function resourceName(value, key, reserved) {
  const name = required(value, key);
  if (name === reserved) throw new Error(`${key}に、wrangler.jsoncと同じ名前は使えません`);
  return name;
}

/**
 * @param {unknown} value
 * @param {string} workerName
 */
function publicOrigin(value, workerName) {
  const text = required(value, 'publicUrl');
  const url = URL.canParse(text) ? new URL(text) : null;
  // originと完全に一致させ、http・port・path・query・末尾の/を拒否する(OAuthのissuerになる)。
  if (!url || url.protocol !== 'https:' || url.port !== '' || url.origin !== text) {
    throw new Error('publicUrlはportもpathも付けないHTTPSのoriginにしてください');
  }
  const [name, subdomain, ...rest] = url.hostname.split('.');
  if (name !== workerName || !subdomain || rest.join('.') !== 'workers.dev') {
    throw new Error('publicUrlは、workerNameと同じ名前のworkers.devのURLにしてください');
  }
  return text;
}

/**
 * @param {Record<string, any>} base `wrangler.jsonc`の内容。変更しない。
 * @param {DeploySettings} settings
 * @returns {Record<string, any>}
 */
export function renderDeployConfig(base, settings) {
  const workerName = required(settings.workerName, 'workerName');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workerName)) throw new Error('workerNameの形式が正しくありません');
  if (workerName === POC_WORKER_NAME) throw new Error('workerNameにPoC用のWorkerの名前は使えません');
  const publicUrl = publicOrigin(settings.publicUrl, workerName);
  const databaseId = required(settings.d1DatabaseId, 'd1DatabaseId');
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(databaseId) || databaseId === DUMMY_DATABASE_ID) {
    throw new Error('d1DatabaseIdが実在するD1のUUIDではありません');
  }
  const [database] = base.d1_databases;
  const [bucket] = base.r2_buckets;
  return {
    ...base,
    name: workerName,
    d1_databases: [{ ...database, database_name: resourceName(settings.d1DatabaseName, 'd1DatabaseName', database.database_name), database_id: databaseId }],
    r2_buckets: [{ ...bucket, bucket_name: resourceName(settings.r2BucketName, 'r2BucketName', bucket.bucket_name) }],
    vars: {
      ...base.vars,
      // 公開URLでは認証とOAuthを切れないようにし、設定項目にも持たせない。
      AUTH_REQUIRED: '1',
      MCP_OAUTH_ENABLED: '1',
      MCP_PUBLIC_URL: publicUrl,
      MCP_ALLOWED_ORIGINS: publicUrl,
      LTM_CURATOR_USER_ID: required(settings.curatorUserId, 'curatorUserId'),
      FIREBASE_PROJECT_ID: required(settings.firebase?.projectId, 'firebase.projectId'),
      FIREBASE_API_KEY: required(settings.firebase?.apiKey, 'firebase.apiKey'),
      FIREBASE_AUTH_DOMAIN: required(settings.firebase?.authDomain, 'firebase.authDomain'),
      FIREBASE_APP_ID: required(settings.firebase?.appId, 'firebase.appId'),
    },
  };
}

/**
 * wranglerは設定に`database_id`があると名前を照合しないので、別アプリのD1のIDを貼るとそこへmigrationが流れる。
 * @param {Array<{ name: string, uuid: string }>} databases `wrangler d1 list --json`の結果
 * @param {Pick<DeploySettings, 'd1DatabaseName' | 'd1DatabaseId'>} settings
 */
export function assertDatabaseMatches(databases, settings) {
  const database = databases.find((item) => item.name === settings.d1DatabaseName);
  if (database?.uuid.toLowerCase() !== settings.d1DatabaseId.toLowerCase()) {
    throw new Error('d1DatabaseNameとd1DatabaseIdが、同じD1を指していません');
  }
}

/** @param {Record<string, unknown>} secrets `.deploy/<env>.secrets.json`の内容。 */
export function assertDeploySecrets(secrets) {
  for (const name of SECRET_NAMES) required(secrets[name], name);
  if (secrets.LTM_MAINTENANCE_TOKEN === secrets.LTM_AUTO_MAINTENANCE_TOKEN) {
    throw new Error('LTM_AUTO_MAINTENANCE_TOKENには、LTM_MAINTENANCE_TOKENと別の値を使ってください');
  }
}
