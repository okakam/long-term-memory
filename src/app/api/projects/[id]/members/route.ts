import { nodeHttpDeps } from '@/lib/http/deps-default';
import { addMember, changeMemberRole, listMembers, removeMember } from '@/lib/http/project-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(req: Request, context: RouteContext): Promise<Response> {
  return listMembers(req, (await context.params).id, nodeHttpDeps());
}

export async function POST(req: Request, context: RouteContext): Promise<Response> {
  return addMember(req, (await context.params).id, nodeHttpDeps());
}

export async function PATCH(req: Request, context: RouteContext): Promise<Response> {
  return changeMemberRole(req, (await context.params).id, nodeHttpDeps());
}

export async function DELETE(req: Request, context: RouteContext): Promise<Response> {
  return removeMember(req, (await context.params).id, nodeHttpDeps());
}
