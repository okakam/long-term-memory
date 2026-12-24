import { nodeHttpDeps } from '@/lib/http/deps-default';
import { createSharedRestoreRequest, listSharedRestoreRequests } from '@/lib/http/maintenance-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(req: Request, context: RouteContext): Promise<Response> {
  return listSharedRestoreRequests(req, (await context.params).id, nodeHttpDeps());
}

export async function POST(req: Request, context: RouteContext): Promise<Response> {
  return createSharedRestoreRequest(req, (await context.params).id, nodeHttpDeps());
}
