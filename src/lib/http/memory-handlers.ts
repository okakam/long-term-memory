import { z } from 'zod';

import { assertProjectAccess, assertSameOrigin } from '@/lib/auth/access-core';
import { authRequired } from '@/lib/auth/config';
import { errorResponse, jsonResponse } from '@/lib/http';
import { MemoryNotFoundError } from '@/lib/memory/types';
import { assertProjectId, SHARED_PROJECT_ID, SlugError } from '@/lib/slug';

import type { HttpDeps, WebPrincipal } from './deps';
import { localUserId, requirePrincipal } from './web-auth';

// Workers-safe: `/api/memories/:id?project_id=`(Web UIの記憶編集)のhandler。Cloud Runのroute.tsとWorkerのHono routeが
// 同じ関数を呼ぶ。status・header・bodyはCloud Runの旧route.tsと同じにする。
// 書き込みはproject member(owner・member)だけに許し、`__shared__`は読み取り専用とする。

const PatchSchema = z.object({
  description: z.string().min(1).optional(),
  body: z.string().optional(),
  tags: z.array(z.string()).optional(),
  links: z.array(z.string()).optional(),
}).strict();

const PROJECT_ID_REQUIRED = 'project_id query param required';

function projectIdFrom(request: Request): string {
  const value = new URL(request.url).searchParams.get('project_id');
  if (!value) throw new Error(PROJECT_ID_REQUIRED);
  return assertProjectId(value);
}

function routeError(error: unknown): Response {
  if (error instanceof MemoryNotFoundError || (error instanceof Error && error.name === 'MemoryNotFoundError')) {
    return errorResponse(404, error instanceof Error ? error.message : 'memory not found');
  }
  if (error instanceof SlugError) return errorResponse(400, error.message);
  if (error instanceof Error && error.message === PROJECT_ID_REQUIRED) return errorResponse(400, error.message);
  if (error instanceof Error && 'status' in error && typeof error.status === 'number') {
    return errorResponse(error.status, error.message);
  }
  return errorResponse(500, 'request failed');
}

/**
 * 書き込みの認可。`AUTH_REQUIRED=0`(ローカル開発)ではCloud Runの旧routeと同じくsessionを確かめず、local userとして扱う。
 */
async function authorizeMutation(projectId: string, request: Request, deps: HttpDeps): Promise<WebPrincipal> {
  assertSameOrigin(request);
  let principal: WebPrincipal = { userId: localUserId() };
  if (authRequired()) {
    principal = await requirePrincipal(request, deps);
    await assertProjectAccess(principal, projectId, 'write', deps.authStore);
  }
  if (projectId === SHARED_PROJECT_ID) throw Object.assign(new Error('shared scope is read-only'), { status: 403 });
  return principal;
}

/** `PUT /api/memories/:id?project_id=`: 記憶のdescription・body・tags・linksを更新する。 */
export async function updateMemory(request: Request, idOrName: string, deps: HttpDeps): Promise<Response> {
  try {
    const projectId = projectIdFrom(request);
    const principal = await authorizeMutation(projectId, request, deps);
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return errorResponse(400, 'invalid JSON body');
    }
    const parsed = PatchSchema.safeParse(raw);
    if (!parsed.success) return errorResponse(400, parsed.error.message);
    const memory = await deps.memory(principal).updateAsync(projectId, idOrName, parsed.data);
    return jsonResponse(200, memory);
  } catch (error) {
    return routeError(error);
  }
}

/** `DELETE /api/memories/:id?project_id=`: 記憶を削除する。 */
export async function deleteMemory(request: Request, idOrName: string, deps: HttpDeps): Promise<Response> {
  try {
    const projectId = projectIdFrom(request);
    const principal = await authorizeMutation(projectId, request, deps);
    await deps.memory(principal).forgetAsync(projectId, idOrName);
    return jsonResponse(200, { deleted: true });
  } catch (error) {
    return routeError(error);
  }
}
