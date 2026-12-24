import { listOAuthGrants, revokeOAuthGrant } from '@/lib/http/auth-handlers';
import { nodeHttpDeps } from '@/lib/http/deps-default';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request?: Request): Promise<Response> {
  return listOAuthGrants(request, nodeHttpDeps());
}

export async function DELETE(request: Request): Promise<Response> {
  return revokeOAuthGrant(request, nodeHttpDeps());
}
