// 本番のFirestoreとGCSを読み取り専用で書き出し、Cloudflare側の形式へ変換して1つのfileに置く。
// 実行: GOOGLE_CLOUD_PROJECT=... FIREBASE_PROJECT_ID=... LTM_GCS_BUCKET=... LTM_GCS_PREFIX=... \
//       pnpm exec tsx scripts/cloudflare/migration/export.ts cloudflare/.deploy/migration/<名前>
// 認証はユーザーの`gcloud auth application-default login`を使う。標準出力には件数だけを出す。
import { EventEmitter } from 'node:events';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { normalizePrefix } from '@/lib/storage/object-key';

import { isMain, runCli } from './cli';
import { buildBundle, canonicalJson, EXCLUDED_COLLECTIONS, MigrationError, type MigrationBundle, type SourceDocument } from './transform';

const BUNDLE_FILE = 'bundle.json';
const READ_CONCURRENCY = 8;
const GET_ALL_LIMIT = 100;

interface DocumentRef { path: string; listCollections(): Promise<CollectionRef[]> }
interface CollectionRef { id: string; listDocuments(): Promise<DocumentRef[]> }
interface DocumentSnapshot { ref: { path: string }; exists: boolean; data(): Record<string, unknown> | undefined }

/** 書き出しに使うFirestoreの読み取りmethodだけ。 */
export interface FirestoreRoot {
  listCollections(): Promise<CollectionRef[]>;
  getAll(...refs: DocumentRef[]): Promise<DocumentSnapshot[]>;
}

async function mapLimited<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  }));
  return results;
}

/** 移行対象の全文書を読む。知らないcollectionも読み、受け入れるかどうかは`buildBundle`が決める。 */
export async function readFirestore(root: FirestoreRoot): Promise<SourceDocument[]> {
  const documents: SourceDocument[] = [];
  let collections = (await root.listCollections()).filter((collection) => !EXCLUDED_COLLECTIONS.has(collection.id));
  while (collections.length > 0) {
    const refs = (await mapLimited(collections, READ_CONCURRENCY, (collection) => collection.listDocuments())).flat();
    for (let start = 0; start < refs.length; start += GET_ALL_LIMIT) {
      for (const snapshot of await root.getAll(...refs.slice(start, start + GET_ALL_LIMIT))) {
        // `projects/_shared`のように、下位のcollectionだけがある文書は存在しない。
        if (snapshot.exists) documents.push({ path: snapshot.ref.path, data: snapshot.data() ?? {} });
        // それ以外で存在しない文書は、想定していない下位のcollectionを持つ。黙って落とさずに止める。
        else if (!snapshot.ref.path.startsWith('projects/')) throw new MigrationError('unexpected_missing_document');
      }
    }
    // 下位に想定外のcollectionがあれば`buildBundle`が止める。利用履歴だけは、件数が多いので下位を調べない(アプリは書かない)。
    const parents = refs.filter((ref) => !ref.path.startsWith('telemetryEvents/'));
    collections = (await mapLimited(parents, READ_CONCURRENCY, (ref) => ref.listCollections())).flat();
  }
  return documents;
}

/** 同じ内容なら同じfileになる。切替時に2回書き出し、`cmp`で比べて書き込みが止まっていることを確かめる。 */
export async function writeBundle(directory: string, bundle: MigrationBundle): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await readdir(directory)).length > 0) throw new MigrationError('directory_not_empty');
  await chmod(directory, 0o700);
  await writeFile(join(directory, BUNDLE_FILE), canonicalJson(bundle), { mode: 0o600, flag: 'wx' });
}

export async function readBundle(directory: string): Promise<MigrationBundle> {
  return JSON.parse(await readFile(join(directory, BUNDLE_FILE), 'utf8')) as MigrationBundle;
}

/** 画面に出してよい件数だけの要約。 */
export function summarize(bundle: MigrationBundle): Record<string, number> {
  const documents = Object.values(bundle.projects).flat();
  const collections: Record<string, number> = {};
  for (const { path } of documents) {
    const segments = path.split('/');
    const name = segments.length === 2 ? 'projects' : segments.at(-2)!;
    collections[name] = (collections[name] ?? 0) + 1;
  }
  return {
    ...Object.fromEntries(Object.entries(collections).sort()),
    documents: documents.length,
    objects: bundle.objects.length,
    unreferencedObjects: bundle.unreferencedObjects,
    tokens: bundle.auth.tokens.length,
    telemetry: bundle.telemetry.length,
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new MigrationError(`${name}_required`);
  return value;
}

async function readObjects(bucketName: string, prefix: string): Promise<Map<string, string>> {
  const { Storage } = await import('@google-cloud/storage');
  // Storageのdownloadは1つのstreamへ11個以上のlistenerを付け、本文ごとに警告を出す。件数の表示が埋もれるので上限を上げる。
  EventEmitter.defaultMaxListeners = 50;
  const [files] = await new Storage().bucket(bucketName).getFiles({ prefix: `${prefix}/` });
  // UTF-8として読めない本文は、変換後のhashがkeyと合わず`object_hash_mismatch`になる。
  const texts = await mapLimited(files, READ_CONCURRENCY, async (file) => (await file.download())[0].toString('utf8'));
  return new Map(files.map((file, index) => [file.name, texts[index]]));
}

async function main(args: string[]): Promise<void> {
  if (args.length !== 1) throw new MigrationError('usage: export.ts <directory>');
  const [{ applicationDefault, initializeApp }, { getFirestore }] = await Promise.all([
    import('firebase-admin/app'), import('firebase-admin/firestore'),
  ]);
  const prefix = normalizePrefix(process.env.LTM_GCS_PREFIX ?? 'projects');
  const bucket = requiredEnv('LTM_GCS_BUCKET');
  const app = initializeApp({ credential: applicationDefault(), projectId: requiredEnv('FIREBASE_PROJECT_ID') });
  const documents = await readFirestore(getFirestore(app) as unknown as FirestoreRoot);
  const bundle = buildBundle({ documents, objects: await readObjects(bucket, prefix), prefix });
  await writeBundle(args[0], bundle);
  console.log(JSON.stringify(summarize(bundle), null, 2));
}

if (isMain(import.meta.url)) await runCli(main);
