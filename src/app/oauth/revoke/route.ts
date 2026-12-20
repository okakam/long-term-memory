import { nodeHttpDeps } from '@/lib/http/deps-default';
import { postRevoke } from '@/lib/http/oauth-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return postRevoke(request, nodeHttpDeps());
}
