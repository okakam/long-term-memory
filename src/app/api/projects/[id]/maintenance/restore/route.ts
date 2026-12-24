import { nodeHttpDeps } from '@/lib/http/deps-default';
import { restoreMaintenanceMemory } from '@/lib/http/maintenance-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(req: Request, context: RouteContext): Promise<Response> {
  return restoreMaintenanceMemory(req, (await context.params).id, nodeHttpDeps());
}
