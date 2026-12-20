import { nodeHttpDeps } from '@/lib/http/deps-default';
import { postRegister } from '@/lib/http/oauth-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return postRegister(request, nodeHttpDeps());
}
