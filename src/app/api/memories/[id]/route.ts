import { nodeHttpDeps } from '@/lib/http/deps-default';
import { deleteMemory, updateMemory } from '@/lib/http/memory-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function PUT(req: Request, context: RouteContext): Promise<Response> {
  return updateMemory(req, (await context.params).id, nodeHttpDeps());
}

export async function DELETE(req: Request, context: RouteContext): Promise<Response> {
  return deleteMemory(req, (await context.params).id, nodeHttpDeps());
}
