import { nodeHttpDeps } from '@/lib/http/deps-default';
import { getMaintenanceHistory } from '@/lib/http/maintenance-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(req: Request, context: RouteContext): Promise<Response> {
  return getMaintenanceHistory(req, (await context.params).id, nodeHttpDeps());
}
