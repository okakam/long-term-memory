// 本番(Firestore/GCS)のデータ規模を読み取り専用で数え、識別子を含まない集計だけをstdoutへJSONで出す。
// 実行: GOOGLE_CLOUD_PROJECT=... FIREBASE_PROJECT_ID=... LTM_GCS_BUCKET=... LTM_GCS_PREFIX=... pnpm tsx scripts/cloudflare/measure-production-data.ts
// 認証はユーザーの `gcloud auth application-default login` を使い、サービスアカウント鍵は使わない。
import { Storage } from '@google-cloud/storage';
import { applicationDefault, initializeApp } from 'firebase-admin/app';
import { getFirestore, type CollectionReference, type Firestore } from 'firebase-admin/firestore';

import { summarizeDataSize, type ProjectDataSize } from './data-size';

const TELEMETRY_COLLECTION = 'telemetryEvents';
const TOKENS_COLLECTION = 'mcpTokens';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function count(collection: CollectionReference): Promise<number> {
  return (await collection.count().get()).data().count;
}

async function countRevisions(memories: CollectionReference): Promise<number> {
  let total = 0;
  for (const memory of await memories.listDocuments()) total += await count(memory.collection('revisions'));
  return total;
}

async function markdownSizes(bucketName: string, prefix: string): Promise<Map<string, { objects: number; bytes: number }>> {
  const normalized = prefix.replace(/^\/+|\/+$/g, '');
  const [files] = await new Storage().bucket(bucketName).getFiles({ prefix: `${normalized}/` });
  const byProject = new Map<string, { objects: number; bytes: number }>();
  for (const file of files) {
    // key: <prefix>/<project>/memories/<name>/<sha256>.md
    const project = file.name.slice(normalized.length + 1).split('/')[0];
    const entry = byProject.get(project) ?? { objects: 0, bytes: 0 };
    entry.objects += 1;
    entry.bytes += Number(file.metadata.size ?? 0);
    byProject.set(project, entry);
  }
  return byProject;
}

async function measure(firestore: Firestore): Promise<string> {
  const markdown = await markdownSizes(requiredEnv('LTM_GCS_BUCKET'), process.env.LTM_GCS_PREFIX ?? 'projects');
  const projects: ProjectDataSize[] = [];
  let members = 0;
  for (const project of await firestore.collection('projects').listDocuments()) {
    const memories = project.collection('memories');
    // GCS keyの共有scopeは`__shared__`、Firestoreのdocument IDは`_shared`。
    const gcs = markdown.get(project.id === '_shared' ? '__shared__' : project.id) ?? { objects: 0, bytes: 0 };
    projects.push({
      memories: await count(memories),
      tombstones: await count(project.collection('tombstones')),
      revisions: await countRevisions(memories),
      markdownObjects: gcs.objects,
      markdownBytes: gcs.bytes,
    });
    members += await count(project.collection('members'));
  }
  const summary = summarizeDataSize({
    projects,
    telemetryEvents: await count(firestore.collection(TELEMETRY_COLLECTION)),
    mcpTokens: await count(firestore.collection(TOKENS_COLLECTION)),
    members,
  });
  return JSON.stringify(summary, null, 2);
}

const app = initializeApp({ credential: applicationDefault(), projectId: requiredEnv('FIREBASE_PROJECT_ID') });
console.log(await measure(getFirestore(app)));
