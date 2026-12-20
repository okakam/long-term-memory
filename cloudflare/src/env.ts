import type { ProjectStore } from './project-store';

export interface Env {
  ASSETS: Fetcher;
  PROJECT_STORE: DurableObjectNamespace<ProjectStore>;
  MARKDOWN: R2Bucket;
  FIREBASE_PROJECT_ID: string;
  ALLOWED_EMAIL_DOMAIN: string;
}
