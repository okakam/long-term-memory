import { getAuthConfig } from '@/lib/http/auth-handlers';
import { nodeHttpDeps } from '@/lib/http/deps-default';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return getAuthConfig(request, nodeHttpDeps());
}
