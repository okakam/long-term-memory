import type { ProjectStore } from './project-store';

export interface Env {
  ASSETS: Fetcher;
  PROJECT_STORE: DurableObjectNamespace<ProjectStore>;
  MARKDOWN: R2Bucket;
  FIREBASE_PROJECT_ID: string;
  ALLOWED_EMAIL_DOMAIN: string;
  /** PoC限定。"1"のときだけ`POST /api/poc/seed`を有効にする。計測後は未設定で再deployする。 */
  ALLOW_POC_SEED?: string;
}
