import { nodeHttpDeps } from '@/lib/http/deps-default';
import { getAuthorize, postAuthorize } from '@/lib/http/oauth-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return getAuthorize(request, nodeHttpDeps());
}

export async function POST(request: Request): Promise<Response> {
  return postAuthorize(request, nodeHttpDeps());
}
