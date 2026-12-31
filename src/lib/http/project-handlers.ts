import { z } from 'zod';

import { assertProjectAccess, assertSameOrigin, AuthorizationError } from '@/lib/auth/access-core';
import type { AuthStoreLike } from '@/lib/auth/sql-store';
import { assertMemoryName, assertProjectId, SHARED_PROJECT_ID } from '@/lib/slug';

import type { HttpDeps } from './deps';
import { requirePrincipal } from './web-auth';

// Workers-safe: `/api/projects`と`/api/projects/:id/members`のhandler。WorkerのHono routeが呼ぶ。
// 認可の正本はUIDのmembership(`authStore`)。emailはmember追加の検索と一覧の表示にだけ使う(`users`)。

const CreateProjectInput = z.object({
  project_id: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
}).refine((input) => input.project_id || input.slug, 'project_id or slug is required');

const MemberInput = z.object({
  user_id: z.string().min(1).optional(),
  email: z.string().email().optional(),
  role: z.enum(['owner', 'member']).optional(),
}).refine((input) => Boolean(input.user_id) !== Boolean(input.email), 'email or user_id is required');

const DeleteProjectInput = z.object({ confirm: z.string() });

const RoleInput = z.object({ user_id: z.string().min(1), role: z.enum(['owner', 'member']) });

class MembershipConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'MembershipConflictError';
  }
}

/**
 * 一度もログインしていないuserと許可外domainのemailを区別しない。
 */
class MemberLookupError extends Error {
  readonly status = 400;
  constructor() {
    super('member account was not found');
    this.name = 'MemberLookupError';
  }
}

function errorResponse(error: unknown): Response {
  const status = error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : 400;
  const message = status === 401 ? 'authentication required' : status === 403 ? 'project access denied' : error instanceof Error ? error.message : 'request failed';
  return new Response(message, { status });
}

/**
 * 記憶store側のprojectを用意する(Workerのみ)。失敗してもproject作成は成功とし、`DoMemoryRouter`が最初の書き込みで補う。
 * logにはproject IDを出さない。
 */
async function provisionProject(deps: HttpDeps, projectId: string, ownerUserId: string, createdAt: string): Promise<void> {
  if (!deps.provisionProject) return;
  try {
    await deps.provisionProject(projectId, ownerUserId, createdAt);
  } catch (error) {
    console.warn('project store provisioning failed; it is repaired on the first write', error instanceof Error ? error.name : 'unknown error');
  }
}

/** `GET /api/projects`: 本人がmemberのproject一覧(role付き)。 */
export async function listProjects(request: Request | undefined, deps: HttpDeps): Promise<Response> {
  try {
    const principal = await requirePrincipal(request, deps);
    return Response.json(await deps.authStore.listAccessibleProjects(principal.userId));
  } catch (error) {
    return errorResponse(error);
  }
}

/** `POST /api/projects`: projectを作り、作成者をownerにする。 */
export async function createProject(request: Request, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const principal = await requirePrincipal(request, deps);
    const raw = CreateProjectInput.parse(await request.json());
    const id = assertMemoryName(raw.slug ?? raw.project_id);
    if (id === SHARED_PROJECT_ID) throw new AuthorizationError('shared scope cannot be created');
    if (await deps.authStore.getProject(id)) return new Response('project already exists', { status: 409 });
    const createdAt = deps.now();
    await deps.authStore.createProject(id, principal.userId, createdAt);
    await provisionProject(deps, id, principal.userId, createdAt);
    return Response.json({ project_id: id, owner_user_id: principal.userId }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** member管理とprojectの削除はproject単位でownerだけに許す。membershipはこの時点で読み直す。 */
async function requireOwner(projectId: string, request: Request, deps: HttpDeps): Promise<void> {
  if (projectId === SHARED_PROJECT_ID) throw new AuthorizationError('shared scope has no owner');
  const principal = await requirePrincipal(request, deps);
  await assertProjectAccess(principal, projectId, 'write', deps.authStore);
  const membership = await deps.authStore.getMembership(projectId, principal.userId);
  if (membership?.role !== 'owner') throw new AuthorizationError();
}

/**
 * `DELETE /api/projects/:id`: ownerがprojectを中身ごと消す(元に戻せない)。本文の`confirm`にproject IDを要する。
 * membershipを最後に消すので、途中で失敗してもownerがもう一度削除できる。
 */
export async function deleteProject(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const id = assertProjectId(projectIdInput);
    await requireOwner(id, request, deps);
    const input = DeleteProjectInput.safeParse(await request.json().catch(() => null));
    if (input.data?.confirm !== id) return new Response('confirm must match project_id', { status: 400 });
    const project = await deps.authStore.getProject(id);
    if (!project) throw new AuthorizationError();
    try {
      await deps.destroyProject(id, project.created_at);
      await deps.authStore.deleteProject(id, project.created_at);
    } catch (error) {
      // messageはproject IDを含み得るので、logにも応答にも出さない。
      console.error('project deletion failed', { error: error instanceof Error ? error.name : 'unknown error' });
      return new Response('project deletion failed', { status: 503 });
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** 登録済み(一度ログインした)許可domainのuserだけをemailで引く。 */
async function requestedUserId(input: z.infer<typeof MemberInput>, deps: HttpDeps): Promise<string> {
  if (input.user_id) return input.user_id;
  const user = await deps.users.findByEmail(input.email!);
  if (!user) throw new MemberLookupError();
  return user.uid;
}

async function displayEmail(userId: string, deps: HttpDeps): Promise<string | null> {
  return (await deps.users.get(userId))?.email ?? null;
}

/** 最後のownerを削除・member化しない。 */
async function assertOwnerRemains(store: AuthStoreLike, projectId: string, userId: string): Promise<void> {
  const current = await store.getMembership(projectId, userId);
  if (current?.role !== 'owner') return;
  const owners = (await store.listMembers(projectId)).filter((member) => member.role === 'owner');
  if (owners.length <= 1) throw new MembershipConflictError('at least one owner is required');
}

/** `GET /api/projects/:id/members`: projectのmember一覧(表示用email付き)。memberなら読める。 */
export async function listMembers(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    const id = assertProjectId(projectIdInput);
    const principal = await requirePrincipal(request, deps);
    await assertProjectAccess(principal, id, 'read', deps.authStore);
    const members = await deps.authStore.listMembers(id);
    return Response.json(await Promise.all(members.map(async (member) => ({
      user_id: member.user_id,
      email: await displayEmail(member.user_id, deps),
      role: member.role,
    }))));
  } catch (error) {
    return errorResponse(error);
  }
}

/** `POST /api/projects/:id/members`: ownerがemail(又はUID)でmemberを追加する。 */
export async function addMember(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const id = assertProjectId(projectIdInput);
    await requireOwner(id, request, deps);
    const input = MemberInput.parse(await request.json());
    const userId = await requestedUserId(input, deps);
    const role = input.role ?? 'member';
    const existing = await deps.authStore.getMembership(id, userId);
    if (existing && existing.role !== role) throw new MembershipConflictError('member already has a different role');
    if (!existing) await deps.authStore.addMember(id, userId, role);
    return Response.json({
      project_id: id,
      user_id: userId,
      email: await displayEmail(userId, deps),
      role,
    }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** `PATCH /api/projects/:id/members`: ownerがmemberのroleを変える。 */
export async function changeMemberRole(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const id = assertProjectId(projectIdInput);
    await requireOwner(id, request, deps);
    const input = RoleInput.parse(await request.json());
    if (input.role !== 'owner') await assertOwnerRemains(deps.authStore, id, input.user_id);
    await deps.authStore.setMemberRole(id, input.user_id, input.role);
    return Response.json({ project_id: id, user_id: input.user_id, role: input.role });
  } catch (error) {
    return errorResponse(error);
  }
}

/** `DELETE /api/projects/:id/members?user_id=`: ownerがmemberを外す。 */
export async function removeMember(request: Request, projectIdInput: string, deps: HttpDeps): Promise<Response> {
  try {
    assertSameOrigin(request);
    const id = assertProjectId(projectIdInput);
    await requireOwner(id, request, deps);
    const userId = new URL(request.url).searchParams.get('user_id');
    if (!userId) return new Response('user_id is required', { status: 400 });
    await assertOwnerRemains(deps.authStore, id, userId);
    await deps.authStore.removeMember(id, userId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}
