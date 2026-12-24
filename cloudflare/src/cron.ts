import { SHARED_PROJECT_ID } from '@/lib/slug';

import type { Env } from './env';

/**
 * Cron Triggers(`wrangler.jsonc`の`17 3 * * *`、設計書5.9)の日次処理。
 * 1. D1の期限切れ行(telemetry、OAuthのtransaction・code・access token・refresh token、rate limit、web session)を削除する。
 * 2. R2の孤立object(projectのDOのmetadataが参照しない本文)を、作成から24時間以上経ったものに限って削除する。
 *
 * どの段の失敗も他の段を止めず、例外を外へ出さない。logにはerror名と件数だけを出し、project ID・key・messageは出さない。
 */

export type CronEnv = Pick<Env, 'DB' | 'MARKDOWN' | 'PROJECT_STORE'>;

/** 期限切れ行を削除する表。各表を1文で削除し、1つの表の失敗で他の表を止めない。 */
export const EXPIRING_TABLES = [
  'telemetry_events',
  'oauth_authorization_transactions',
  'oauth_authorization_codes',
  'oauth_access_tokens',
  'oauth_refresh_tokens',
  'oauth_rate_limits',
  'web_sessions',
] as const;

export type ExpiringTable = (typeof EXPIRING_TABLES)[number];

/** 書き込み中の本文(R2へputしてからDOのmetadataを確定するまで)を消さないための猶予。 */
export const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

/** 1回の実行で削除するobject数の上限(R2の`delete`が1回で受ける最大数と同じ)。 */
export const MAX_ORPHAN_DELETES_PER_RUN = 1000;

export interface OrphanReport {
  deleted: number;
  /** 参照keyの取得・一覧・削除のどれかに失敗して、objectを1つも消さずに飛ばしたproject数。 */
  skipped_projects: number;
  /** project一覧(D1)又はR2のprefix一覧に失敗し、孤立objectの削除を行わなかった。 */
  failed: boolean;
}

export interface CronReport {
  /** 表ごとの削除行数。失敗した表は`null`。 */
  expired_rows: Record<ExpiringTable, number | null>;
  orphans: OrphanReport;
}

export interface RunScheduledOptions {
  /** 削除するobject数の上限。`MAX_ORPHAN_DELETES_PER_RUN`を超える値は上限に丸める。 */
  maxDeletes?: number;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** `expires_at`(ISO 8601、toISOStringの形)が`now`より前の行を、表ごとに1文で削除する。 */
export async function cleanupExpiredRows(db: D1Database, now: Date): Promise<Record<ExpiringTable, number | null>> {
  const cutoff = now.toISOString();
  const result = {} as Record<ExpiringTable, number | null>;
  for (const table of EXPIRING_TABLES) {
    try {
      const outcome = await db.prepare(`DELETE FROM ${table} WHERE expires_at < ?`).bind(cutoff).run();
      result[table] = outcome.meta.changes;
    } catch (error) {
      result[table] = null;
      console.error('scheduled: expired row cleanup failed', { table, error: errorName(error) });
    }
  }
  return result;
}

/** R2直下のprefix(`<project_id>/`)を列挙する。 */
async function topLevelPrefixes(bucket: R2Bucket): Promise<string[]> {
  const prefixes: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ delimiter: '/', cursor });
    prefixes.push(...page.delimitedPrefixes);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return prefixes;
}

/** prefixの下で、作成から猶予以上経ったMarkdown本文のkey。 */
async function staleMarkdownKeys(bucket: R2Bucket, prefix: string, cutoff: number): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    for (const object of page.objects) {
      if (object.key.endsWith('.md') && object.uploaded.getTime() <= cutoff) keys.push(object.key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/**
 * D1に登録されたproject(と`__shared__`)のprefixだけを対象に、DOの`referencedContentKeys`に含まれない古い本文を削除する。
 * D1にないprefixと直下のobjectは、何のdataか分からないので触らない。
 * DOの呼び出し(未初期化のDOを含む)や一覧が失敗したprojectは、参照を空とみなさずに丸ごと飛ばす。
 */
async function collectOrphanObjects(env: CronEnv, now: Date, maxDeletes: number): Promise<OrphanReport> {
  const report: OrphanReport = { deleted: 0, skipped_projects: 0, failed: false };
  let prefixes: string[];
  const known = new Set<string>([SHARED_PROJECT_ID]);
  try {
    const rows = await env.DB.prepare('SELECT project_id FROM projects').all<{ project_id: string }>();
    for (const row of rows.results) known.add(row.project_id);
    prefixes = await topLevelPrefixes(env.MARKDOWN);
  } catch (error) {
    report.failed = true;
    console.error('scheduled: orphan cleanup could not list projects', { error: errorName(error) });
    return report;
  }

  const cutoff = now.getTime() - ORPHAN_GRACE_MS;
  for (const prefix of prefixes) {
    if (report.deleted >= maxDeletes) break;
    const projectId = prefix.slice(0, -1);
    if (!known.has(projectId)) continue;
    try {
      const stale = await staleMarkdownKeys(env.MARKDOWN, prefix, cutoff);
      if (stale.length === 0) continue;
      const stub = env.PROJECT_STORE.get(env.PROJECT_STORE.idFromName(projectId));
      const referenced = new Set(await stub.referencedContentKeys(projectId));
      const orphans = stale.filter((key) => !referenced.has(key)).slice(0, maxDeletes - report.deleted);
      if (orphans.length === 0) continue;
      await env.MARKDOWN.delete(orphans);
      report.deleted += orphans.length;
    } catch (error) {
      report.skipped_projects += 1;
      console.error('scheduled: orphan cleanup skipped a project', { error: errorName(error) });
    }
  }
  return report;
}

export async function runScheduled(env: CronEnv, now: Date, options: RunScheduledOptions = {}): Promise<CronReport> {
  const maxDeletes = Math.max(0, Math.min(options.maxDeletes ?? MAX_ORPHAN_DELETES_PER_RUN, MAX_ORPHAN_DELETES_PER_RUN));
  const expired_rows = await cleanupExpiredRows(env.DB, now);
  const orphans = await collectOrphanObjects(env, now, maxDeletes);
  console.log('scheduled: finished', { expired_rows, orphans });
  return { expired_rows, orphans };
}

/** `scheduled` handlerの本体。`runScheduled`の想定外の例外も外へ出さない。 */
export async function handleScheduled(controller: Pick<ScheduledController, 'scheduledTime'>, env: CronEnv): Promise<void> {
  try {
    await runScheduled(env, new Date(controller.scheduledTime));
  } catch (error) {
    console.error('scheduled: failed', { error: errorName(error) });
  }
}
