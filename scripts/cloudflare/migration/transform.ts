// Firestoreの文書とGCSの本文を、Cloudflare側の形式へ変換して検査する(入出力なし)。
// 想定外のものは黙って落とさずに失敗させる。例外のmessageは決まったcodeだけで、pathやkeyを含めない。
import type { MemberRecord, ProjectRecord, TokenRecord } from '@/lib/auth/sql-store';
import { computeHash } from '@/lib/markdown/hash';
import type { MigrationDocument, MigrationObject } from '@/lib/migration/format';
import { SHARED_PROJECT_ID } from '@/lib/slug';
import { firestoreProjectPath } from '@/lib/storage/firestore-metadata';
import { normalizePrefix } from '@/lib/storage/object-key';
import type { TelemetryFields } from '@/lib/telemetry/store-core';

export interface SourceDocument {
  path: string;
  data: Record<string, unknown>;
}

export type MigrationTelemetryRow = TelemetryFields & { id: number; expires_at: string };

export interface MigrationBundle {
  /** keyはproject ID(共有領域は`__shared__`)。文書はpath順。 */
  projects: Record<string, MigrationDocument[]>;
  /** 記憶・name・棚卸しのrevisionが参照する本文だけ。key順。 */
  objects: MigrationObject[];
  auth: { projects: ProjectRecord[]; members: MemberRecord[]; tokens: TokenRecord[] };
  telemetry: MigrationTelemetryRow[];
  /** 記憶からもrevisionからも参照されないので移さなかった本文の数。 */
  unreferencedObjects: number;
}

export class MigrationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'MigrationError';
  }
}

/** 移行しない最上位collection(公開URLが変わり、どれも使えなくなる。設計書6.1)。 */
export const EXCLUDED_COLLECTIONS: ReadonlySet<string> = new Set([
  'oauthClients', 'oauthAuthorizationTransactions', 'oauthAuthorizationCodes', 'oauthAccessTokens',
  'oauthRefreshTokens', 'oauthGrants', 'oauthGrantCredentials', 'oauthRateLimits',
]);

/** `projects/<id>`より下のcollection。入れ子は`<親>/*\/<子>`で表す。 */
const PROJECT_COLLECTIONS: ReadonlySet<string> = new Set([
  'members', 'memories', 'names', 'tombstones', 'maintenance', 'maintenanceEvents', 'maintenanceOperations',
  'maintenanceLinkObservations', 'curationRuns', 'sharedCurationCursors', 'deferredCandidates', 'sharedRestoreRequests',
  'memories/*/revisions', 'curationRuns/*/pages',
]);

const SHARED_PATH = firestoreProjectPath(SHARED_PROJECT_ID);
const PROJECT_FIELDS = ['project_id', 'owner_user_id', 'created_at', 'updated_at'] as const;
const MEMBER_FIELDS = ['project_id', 'user_id', 'role'] as const;
const TOKEN_FIELDS = [
  'id', 'user_id', 'token_hash', 'token_prefix', 'label', 'audience', 'created_at', 'last_used_at', 'expires_at', 'revoked_at',
] as const;
const TELEMETRY_FIELDS = [
  'ts', 'event', 'project_id', 'session_id', 'user_id', 'tool', 'kind', 'ok', 'error_code', 'duration_ms',
  'result_count', 'result_chars', 'maintenance', 'expires_at',
] as const;

const byCodeUnit = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** objectのkeyを並べ替えたJSON。保存先でkeyの順が変わっても同じ値になる。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (
    typeof item === 'object' && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => byCodeUnit(left, right)))
      : item
  ));
}

/** GCSのkey(`<prefix>/<project>/…`)をR2のkey(`<project>/…`)にする。別projectのkeyは拒否する。 */
export function rewriteContentKey(key: string, prefix: string, projectId: string): string {
  const scope = `${normalizePrefix(prefix)}/`;
  if (!key.startsWith(`${scope}${projectId}/`)) throw new MigrationError('foreign_object_key');
  return key.slice(scope.length);
}

/** JSONで往復できる値だけを通し、GCSのkeyに見える文字列があれば失敗する。 */
function assertPlain(value: unknown, objectKey: RegExp): void {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (objectKey.test(value)) throw new MigrationError('unexpected_object_key');
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new MigrationError('unsupported_value');
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertPlain(item, objectKey);
    return;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value) as unknown;
    const entries = Object.entries(value);
    if ((prototype === Object.prototype || prototype === null) && !entries.some(([, item]) => typeof item === 'function')) {
      for (const [, item] of entries) assertPlain(item, objectKey);
      return;
    }
  }
  throw new MigrationError('unsupported_value');
}

/** `fields`をすべて持つrecordを、その列だけにして返す。 */
function pick<T>(data: Record<string, unknown>, fields: readonly string[]): T {
  if (fields.some((field) => data[field] === undefined)) throw new MigrationError('invalid_record');
  return Object.fromEntries(fields.map((field) => [field, data[field]])) as T;
}

/** 列が決まっているrecord。知らないfieldは、落とさずに失敗させる。 */
function exact<T>(data: Record<string, unknown>, fields: readonly string[]): T {
  if (Object.keys(data).some((field) => !fields.includes(field))) throw new MigrationError('invalid_record');
  return pick<T>(data, fields);
}

function isoTimestamp(value: unknown): string {
  const toDate = (value as { toDate?: unknown } | null | undefined)?.toDate;
  if (typeof toDate !== 'function') throw new MigrationError('invalid_record');
  return (toDate.call(value) as Date).toISOString();
}

export function buildBundle(input: { documents: SourceDocument[]; objects: Map<string, string>; prefix: string }): MigrationBundle {
  const prefix = normalizePrefix(input.prefix);
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const objectKey = new RegExp(`^${escaped}/[^/]+/(?:memories|maintenance)/`);
  const projects = new Map<string, MigrationDocument[]>();
  const objects = new Map<string, MigrationObject>();
  const auth: MigrationBundle['auth'] = { projects: [], members: [], tokens: [] };
  const telemetry: Array<{ documentId: string; row: Omit<MigrationTelemetryRow, 'id'> }> = [];

  const addObject = (sourceKey: string, key: string, contentHash: unknown): void => {
    const text = input.objects.get(sourceKey);
    if (text === undefined) throw new MigrationError('object_missing');
    const sha256 = computeHash(text);
    // keyの末尾は`<hash>.md`(記憶)か`<revision>-<hash>.md`(棚卸しのrevision)。
    const named = /(?:^|[/-])([0-9a-f]{64})\.md$/.exec(key)?.[1];
    if (named !== sha256 || (contentHash !== undefined && contentHash !== sha256)) throw new MigrationError('object_hash_mismatch');
    objects.set(sourceKey, { key, sha256, text });
  };

  const addProjectDocument = (document: SourceDocument, segments: string[]): void => {
    const projectPath = segments.slice(0, 2).join('/');
    const projectId = projectPath === SHARED_PATH ? SHARED_PROJECT_ID : segments[1];
    const collection = segments.slice(2).filter((_segment, index) => index % 2 === 0).join('/*/');
    if (collection !== '' && !PROJECT_COLLECTIONS.has(collection)) throw new MigrationError('unknown_collection');
    const { content_key: contentKey, ...rest } = document.data;
    assertPlain(rest, objectKey);
    if (rest.project_id !== undefined && rest.project_id !== projectId) throw new MigrationError('invalid_record');

    let path = document.path;
    let data = document.data;
    if (contentKey !== undefined) {
      if (typeof contentKey !== 'string') throw new MigrationError('invalid_record');
      const key = rewriteContentKey(contentKey, prefix, projectId);
      data = { ...document.data, content_key: key };
      if (collection === 'tombstones') {
        // 削除した記憶の印。本文は削除済みなので探さない(残っていても移さない)。文書IDはsha256(content_key)。
        path = [...segments.slice(0, -1), computeHash(key)].join('/');
      } else {
        addObject(contentKey, key, rest.content_hash);
      }
    }
    if (collection === '') auth.projects.push(pick<ProjectRecord>(data, PROJECT_FIELDS));
    if (collection === 'members') auth.members.push(exact<MemberRecord>(data, MEMBER_FIELDS));
    projects.set(projectId, [...(projects.get(projectId) ?? []), { path, data }]);
  };

  for (const document of input.documents) {
    const segments = document.path.split('/');
    const root = segments[0];
    if (EXCLUDED_COLLECTIONS.has(root)) continue;
    if (root === 'projects') {
      addProjectDocument(document, segments);
    } else if (root === 'mcpTokens' && segments.length === 2) {
      assertPlain(document.data, objectKey);
      auth.tokens.push(exact<TokenRecord>(document.data, TOKEN_FIELDS));
    } else if (root === 'telemetryEvents' && segments.length === 2) {
      const { expires_at: expiresAt, ...fields } = document.data;
      assertPlain(fields, objectKey);
      // `user_id`は後から足したfieldで、古い文書にはない。
      const row = exact<Omit<MigrationTelemetryRow, 'id'>>({ user_id: null, ...fields, expires_at: isoTimestamp(expiresAt) }, TELEMETRY_FIELDS);
      telemetry.push({ documentId: segments[1], row });
    } else {
      throw new MigrationError('unknown_collection');
    }
  }

  for (const [projectId, documents] of projects) {
    documents.sort((left, right) => byCodeUnit(left.path, right.path));
    if (projectId !== SHARED_PROJECT_ID && !auth.projects.some((project) => project.project_id === projectId)) {
      throw new MigrationError('project_document_missing');
    }
  }
  telemetry.sort((left, right) => byCodeUnit(left.row.ts, right.row.ts) || byCodeUnit(left.documentId, right.documentId));
  auth.projects.sort((left, right) => byCodeUnit(left.project_id, right.project_id));
  auth.members.sort((left, right) => byCodeUnit(left.project_id, right.project_id) || byCodeUnit(left.user_id, right.user_id));
  auth.tokens.sort((left, right) => byCodeUnit(left.id, right.id));
  return {
    projects: Object.fromEntries([...projects].sort(([left], [right]) => byCodeUnit(left, right))),
    objects: [...objects.values()].sort((left, right) => byCodeUnit(left.key, right.key)),
    auth,
    // 切替後の行のIDは0以上になるので、負のIDなら衝突せず、時刻順も保てる。
    telemetry: telemetry.map(({ row }, index) => ({ id: index - telemetry.length, ...row })),
    unreferencedObjects: [...input.objects.keys()].filter((sourceKey) => !objects.has(sourceKey)).length,
  };
}
