import type { ProjectStore } from './project-store';

export interface Env {
  ASSETS: Fetcher;
  PROJECT_STORE: DurableObjectNamespace<ProjectStore>;
  MARKDOWN: R2Bucket;
  DB: D1Database;
  FIREBASE_PROJECT_ID: string;
  ALLOWED_EMAIL_DOMAIN: string;
  /** Web UIへ`GET /api/auth/config`で渡すFirebase client設定(公開値)。未設定なら503を返す。 */
  FIREBASE_API_KEY?: string;
  FIREBASE_AUTH_DOMAIN?: string;
  FIREBASE_APP_ID?: string;
}
