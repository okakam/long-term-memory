import { nodeHttpDeps } from '@/lib/http/deps-default';
import { getMaintenanceSettings, updateMaintenanceSettings } from '@/lib/http/maintenance-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(req: Request, context: RouteContext): Promise<Response> {
  return getMaintenanceSettings(req, (await context.params).id, nodeHttpDeps());
}

export async function PATCH(req: Request, context: RouteContext): Promise<Response> {
  return updateMaintenanceSettings(req, (await context.params).id, nodeHttpDeps());
}
