// 移行scriptのtestとstagingリハーサルが使う、合成データの小さなFirestore/GCS。
import { createHash } from 'node:crypto';

import type { SourceDocument } from '../../scripts/cloudflare/migration/transform';

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const AT = '2026-12-01T00:00:00.000Z';
const HASH = 'a'.repeat(64);

export const key = (project: string, name: string, text: string): string => `projects/${project}/memories/${name}/${sha256(text)}.md`;

/** project `alpha`(記憶1、revision1、tombstone1)と共有領域。本番と同じく、tombstoneが指す本文は削除済み。共有領域のproject文書は本番と同じく存在しない。 */
export function source(): { documents: SourceDocument[]; objects: Map<string, string>; prefix: string } {
  const text = '本文"引用"\n2行目';
  const oldText = '古い本文';
  const goneText = '削除した本文';
  const memoryKey = key('alpha', 'note', text);
  const goneKey = key('alpha', 'gone', goneText);
  const revisionKey = `projects/alpha/maintenance/revisions/${HASH}/rev1-${sha256(oldText)}.md`;
  return {
    prefix: 'projects',
    objects: new Map([[memoryKey, text], [revisionKey, oldText]]),
    documents: [
      { path: 'projects/alpha', data: { project_id: 'alpha', owner_user_id: 'u1', created_at: AT, updated_at: AT, revision: 3 } },
      { path: 'projects/alpha/members/u1', data: { project_id: 'alpha', user_id: 'u1', role: 'owner' } },
      { path: 'projects/alpha/memories/m1', data: { id: 'm1', project_id: 'alpha', name: 'note', content_key: memoryKey, content_hash: sha256(text) } },
      { path: 'projects/alpha/names/note', data: { memory_id: 'm1', name: 'note', content_key: memoryKey, content_hash: sha256(text) } },
      { path: 'projects/alpha/memories/m1/revisions/rev1', data: { content_key: revisionKey, content_hash: sha256(oldText) } },
      { path: `projects/alpha/tombstones/${sha256(goneKey)}`, data: { project_id: 'alpha', memory_id: 'm0', content_key: goneKey, deleted_at: AT } },
      { path: 'projects/_shared/curationRuns/r1', data: { status: 'completed' } },
      { path: 'projects/_shared/curationRuns/r1/pages/p1', data: { index: 1 } },
      { path: `mcpTokens/${HASH}`, data: {
        id: 't1', user_id: 'u1', token_hash: HASH, token_prefix: 'ltm_', label: "it's \"x\"\n日本語; DROP TABLE projects;--", audience: 'mcp',
        created_at: AT, last_used_at: null, expires_at: null, revoked_at: null,
      } },
      telemetry('b', '2026-12-02T00:00:00.000Z'),
      telemetry('a', '2026-12-02T00:00:00.000Z'),
      telemetry('c', '2026-12-01T00:00:00.000Z'),
      { path: 'oauthClients/c1', data: { client_name: 'OAUTH-MARKER' } },
      { path: 'oauthRefreshTokens/r1', data: { token_hash: 'OAUTH-MARKER' } },
    ],
  };
}

export function telemetry(id: string, ts: string): SourceDocument {
  return { path: `telemetryEvents/${id}`, data: {
    ts, event: 'tool_call', project_id: 'alpha', session_id: id, user_id: null, tool: 'get_memory', kind: 'read', ok: 1,
    error_code: null, duration_ms: 5, result_count: 1, result_chars: 10, maintenance: 0,
    expires_at: { toDate: () => new Date('2028-01-01T00:00:00.000Z') },
  } };
}
