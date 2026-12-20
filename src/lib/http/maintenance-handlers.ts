import { z } from 'zod';

import { assertSameOrigin, AuthorizationError } from '@/lib/auth/access-core';
import { authRequired } from '@/lib/auth/config';
import { assertSharedCurator, requestSharedRestore } from '@/lib/curation/restore';
import { errorResponse as textError } from '@/lib/http';
import { encodeMaintenanceEventCursor, MaintenanceCursorError } from '@/lib/maintenance/cursor';
import { MaintenanceSettingsSchema } from '@/lib/maintenance/types';
import { MemoryConflictError } from '@/lib/memory/types';
import { assertProjectId, SHARED_PROJECT_ID, SlugError } from '@/lib/slug';

import type { HttpDeps, WebPrincipal } from './deps';
import { localUserId, requirePrincipal } from './web-auth';

// Workers-safe: `/api/projects/:id/maintenance/*`のhandler。Cloud Runのroute.tsとWorkerのHono routeが同じ関数を呼ぶ。
// status・header・bodyはCloud Runの旧route.tsと同じにする。
// - 自動棚卸しの設定・履歴・archive復元はproject ownerだけ。設定の更新と復元は、書き込みの直前にmembershipを読み直す。
// - `__shared__`の履歴はcurator UIDだけが読める。shared復元はここでは行わず、復元requestの作成だけを許す
//   (次のcurator実行が同じgateを再検証して処理する)。
// - 履歴の応答には記憶の本文・出典URL・内部object key(`content_key`)を含めない。

const HistoryLimitSchema = z.coerce.number().int().min(1).max(100).default(30);
const RestoreRequestLimitSchema = z.coerce.number().int().min(1).max(100).default(50);

const RestoreInput = z.object({
  memory_id: z.string().min(1).max(128),
  revision_id: z.string().min(1).max(128),
  expected_hash: z.string().regex(/^[a-f0-9]{64}$/),
  operation_id: z.string().min(1).max(128),
}).strict();

const SharedRestoreRequestInput = z.object({
  memory_id: z.string().min(1).max(128),
  revision_id: z.string().min(1).max(128),
  expected_hash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

const SHARED_SETTINGS_DENIED = 'shared maintenance settings are managed by the curator';
const SHARED_RESTORE_DENIED = 'shared memories cannot be restored through this endpoint';

function jsonNoStore(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

/** DO RPCを越えた例外はclassを失うので、`instanceof`に加えてnameでも見る。 */
function isError(error: unknown, type: abstract new (...args: never[]) => Error, name: string): boolean {
  return error instanceof type || (error instanceof Error && error.name === name);
}

function statusError(error: unknown, forbidden = 'project access denied'): Response | null {
  if (!(error instanceof Error && 'status' in error && typeof error.status === 'number')) return null;
  const status = error.status;
  return textError(status, status === 401 ? 'authentication required' : status === 403 ? forbidden : 'request failed');
}

function settingsError(error: unknown): Response {
  if (error instanceof z.ZodError) return textError(400, 'invalid maintenance settings');
  if (error instanceof SlugError) return textError(400, error.message);
  if (isError(error, MemoryConflictError, 'MemoryConflictError')) return textError(409, 'maintenance settings changed; reload and retry');
  return statusError(error) ?? textError(500, 'request failed');
}

function historyError(error: unknown): Response {
  if (error instanceof z.ZodError) return textError(400, 'invalid history query');
  if (isError(error, MaintenanceCursorError, 'MaintenanceCursorError')) return textError(400, 'invalid history cursor');
  if (error instanceof SlugError) return textError(400, error.message);
  if (error instanceof Error && error.name === 'MemoryNotFoundError') return textError(404, 'memory not found');
  return statusError(error) ?? textError(500, 'request failed');
}

function restoreError(error: unknown): Response {
  if (error instanceof z.ZodError) return textError(400, 'invalid restore request');
  if (error instanceof SlugError) return textError(400, error.message);
  if (error instanceof Error && error.name === 'MemoryNotFoundError') return textError(404, 'memory or revision not found');
  if (isError(error, MemoryConflictError, 'MemoryConflictError')) return textError(409, 'memory changed; reload history and retry');
  return statusError(error) ?? textError(500, 'request failed');
}

function sharedRestoreError(error: unknown): Response {
  if (error instanceof z.ZodError) return textError(400, 'invalid shared restore request');
  if (error instanceof SlugError) return textError(400, error.message);
  if (error instanceof Error && 'status' in error && typeof error.status === 'number') {
    return textError(error.status, error.status === 401 ? 'authentication required'
      : error.status === 403 ? 'shared curator access denied'
        : error.status === 404 ? 'memory or revision not found'
          : error.status === 409 ? 'memory changed; reload history and retry' : 'request failed');
  }
  return textError(500, 'request failed');
}

/**
 * project ownerだけを通す。呼ぶたびにmembershipを読み直す(設定の更新・復元の直前に呼ぶ)。
 * `AUTH_REQUIRED=0`(ローカル開発)ではlocal userだけを通す。
 */
async function requireOwner(projectId: string, request: Request, deps: HttpDeps, sharedDenied: string): Promise<WebPrincipal> {
  if (projectId === SHARED_PROJECT_ID) throw new AuthorizationError(sharedDenied);
  const principal = await requirePrincipal(request, deps);
  if (!authRequired()) {
    if (principal.userId !== localUserId()) throw new AuthorizationError();
    return principal;
  }
  const membership = await deps.authStore.getMembership(projectId, principal.userId);
  if (membership?.role !== 'owner') throw new AuthorizationError();
  return principal;
}

/** projectの履歴はowner、`__shared__`の履歴はcurator UIDだけが読める。 */
async function requireHistoryReader(projectId: string, request: Request, deps: HttpDeps): Promise<WebPrincipal> {
  const principal = await requirePrincipal(request, deps);
  if (projectId === SHARED_PROJECT_ID) {
    if (!process.env.LTM_CURATOR_USER_ID || principal.userId !== process.env.LTM_CURATOR_USER_ID) throw new AuthorizationError();
    return principal;
  }
  if (!authRequired()) {
    if (principal.userId !== localUserId()) throw new AuthorizationError();
    return principal;
  }
  const membership = await deps.authStore.getMembership(projectId, principal.userId);
  if (membership?.role !== 'owner') throw new AuthorizationError();
  return principal;
}

/** shared復元requestは`__shared__`に対してcurator UIDだけが扱える。 */
async function requireSharedCurator(request: Request, projectIdInput: string, deps: HttpDeps): Promise<WebPrincipal> {
  const projectId = assertProjectId(projectIdInput);
  if (projectId !== SHARED_PROJECT_ID) throw Object.assign(new Error('shared project is required'), { status: 404 });
  const principal = await requirePrincipal(request, deps);
  assertSharedCurator(principal);
  return principal;
}

/** archiveした記憶の一覧に返す項目(本文・出典・object keyを含めない)。 */
function archiveSummary(memory: {
  id: string;
  name: string;
  description: string;
  type: string;
  created_at: string;
  updated_at: string;
  archived_at?: string;
  archive_reason?: string;
}, currentHash: string) {
  return {
    memory_id: memory.id,
    name: memory.name,
    description: memory.description,
    type: memory.type,
    created_at: memory.created_at,
    updated_at: memory.updated_at,
    archived_at: memory.archived_at ?? null,
    archive_reason: memory.archive_reason ?? null,
    current_hash: currentHash,
  };
}

/** `GET /api/projects/:id/maintenance`: 自動棚卸しの設定。 */
export async function getMaintenanceSettings(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    const id = assertProjectId(projectIdInput);
    const principal = await requireOwner(id, request, deps, SHARED_SETTINGS_DENIED);
    return jsonNoStore(200, await deps.memory(principal).maintenanceStore.getSettings(id));
  } catch (error) {
    return settingsError(error);
  }
}

/** `PATCH /api/projects/:id/maintenance`: 自動棚卸しの設定を更新する(versionの一致を要する)。 */
export async function updateMaintenanceSettings(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const id = assertProjectId(projectIdInput);
    let raw: unknown;
    try { raw = await request.json(); } catch { return textError(400, 'invalid JSON body'); }
    const input = MaintenanceSettingsSchema.parse(raw);
    // 書き込みの直前にmembershipを読む。
    const principal = await requireOwner(id, request, deps, SHARED_SETTINGS_DENIED);
    const settings = await deps.memory(principal).maintenanceStore.saveSettings(id, input, input.version);
    return jsonNoStore(200, settings);
  } catch (error) {
    return settingsError(error);
  }
}

/** `GET /api/projects/:id/maintenance/history`: 棚卸しのevent・archive・revisionのmetadata。 */
export async function getMaintenanceHistory(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    const projectId = assertProjectId(projectIdInput);
    const principal = await requireHistoryReader(projectId, request, deps);
    const url = new URL(request.url);
    const limit = HistoryLimitSchema.parse(url.searchParams.get('limit') ?? undefined);
    const after = url.searchParams.get('after') ?? undefined;
    const memoryId = url.searchParams.get('memory_id') ?? undefined;
    const memoryService = deps.memory(principal);
    const [events, archivesPage] = await Promise.all([
      memoryService.maintenanceStore.listEvents(projectId, after, limit),
      memoryService.listArchivedMaintenanceMemories(projectId, url.searchParams.get('archive_after') ?? undefined, limit),
    ]);
    let selectedMemory: Record<string, unknown> | null = null;
    if (memoryId) {
      const current = await memoryService.getMaintenanceMemory(projectId, memoryId);
      if (!current) return textError(404, 'memory not found');
      const allRevisions = await memoryService.listRevisionsAsync(projectId, memoryId);
      const revisionAfter = url.searchParams.get('revision_after') ?? undefined;
      const cursorIndex = revisionAfter ? allRevisions.findIndex((item) => item.id === revisionAfter) : -1;
      if (revisionAfter && cursorIndex < 0) return textError(400, 'invalid revision cursor');
      const start = cursorIndex >= 0 ? cursorIndex + 1 : 0;
      const page = allRevisions.slice(start, start + limit + 1);
      const hasMore = page.length > limit;
      selectedMemory = {
        memory_id: current.memory.id,
        name: current.memory.name,
        status: current.memory.status ?? 'active',
        current_hash: current.content_hash,
        revisions: page.slice(0, limit).map((revision) => ({
          id: revision.id,
          memory_id: revision.memory_id,
          content_hash: revision.content_hash,
          created_at: revision.created_at,
          operation_id: revision.operation_id,
          reason_code: revision.reason_code,
        })),
        next_revision_after: hasMore ? page[limit - 1]!.id : null,
      };
    }
    const archiveHasMore = archivesPage.next_after !== null;
    const nextEvent = events.length === limit ? events[events.length - 1] : undefined;
    return jsonNoStore(200, {
      events,
      next_event_after: nextEvent ? encodeMaintenanceEventCursor(nextEvent) : null,
      archives: archivesPage.items.map(({ memory, content_hash }) => archiveSummary(memory, content_hash)),
      next_archive_after: archiveHasMore ? archivesPage.next_after : null,
      selected_memory: selectedMemory,
    });
  } catch (error) {
    return historyError(error);
  }
}

/** `POST /api/projects/:id/maintenance/restore`: ownerがarchive・変更された記憶をrevisionから復元する。 */
export async function restoreMaintenanceMemory(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const projectId = assertProjectId(projectIdInput);
    if (projectId === SHARED_PROJECT_ID) throw new AuthorizationError(SHARED_RESTORE_DENIED);
    const principal = await requireOwner(projectId, request, deps, SHARED_RESTORE_DENIED);
    let raw: unknown;
    try { raw = await request.json(); } catch { return textError(400, 'invalid JSON body'); }
    const input = RestoreInput.parse(raw);
    const memoryService = deps.memory(principal);
    const current = await memoryService.getMaintenanceMemory(projectId, input.memory_id);
    if (!current) return textError(404, 'memory not found');
    if (current.content_hash !== input.expected_hash) return textError(409, 'memory changed; reload history and retry');
    const revisions = await memoryService.listRevisionsAsync(projectId, input.memory_id);
    if (!revisions.some((revision) => revision.id === input.revision_id)) return textError(404, 'revision not found');

    // 復元を確定する直前にmembershipを読み直す。
    await requireOwner(projectId, request, deps, SHARED_RESTORE_DENIED);
    const result = await memoryService.applyMutationAsync({
      operation_id: input.operation_id,
      project_id: projectId,
      expected_hashes: { [input.memory_id]: input.expected_hash },
      action: { type: 'restore', memory_id: input.memory_id, revision_id: input.revision_id },
      reason_code: 'restored',
      now: new Date().toISOString(),
    });
    if (result.outcome === 'conflict') return textError(409, 'memory changed; reload history and retry');
    return jsonNoStore(200, {
      operation_id: result.operation_id,
      outcome: result.outcome,
      memory_id: input.memory_id,
      status: 'active',
      revision_ids: result.revision_ids,
    });
  } catch (error) {
    return restoreError(error);
  }
}

/** `GET /api/projects/__shared__/maintenance/restore-requests`: shared復元requestの一覧(curatorのみ)。 */
export async function listSharedRestoreRequests(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    const principal = await requireSharedCurator(request, projectIdInput, deps);
    const limit = RestoreRequestLimitSchema.parse(new URL(request.url).searchParams.get('limit') ?? undefined);
    const requests = await deps.memory(principal).curationStore.listRestoreRequests(limit);
    return jsonNoStore(200, { requests });
  } catch (error) {
    return sharedRestoreError(error);
  }
}

/** `POST /api/projects/__shared__/maintenance/restore-requests`: shared復元requestを作る(復元はしない)。 */
export async function createSharedRestoreRequest(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const principal = await requireSharedCurator(request, projectIdInput, deps);
    let raw: unknown;
    try { raw = await request.json(); } catch { return textError(400, 'invalid JSON body'); }
    const input = SharedRestoreRequestInput.parse(raw);
    const created = await requestSharedRestore(principal, input, deps.memory(principal));
    return jsonNoStore(202, { request: created });
  } catch (error) {
    return sharedRestoreError(error);
  }
}
