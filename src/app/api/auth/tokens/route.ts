import { createToken, listTokens, revokeToken } from '@/lib/http/auth-handlers';
import { nodeHttpDeps } from '@/lib/http/deps-default';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req?: Request): Promise<Response> {
  return listTokens(req, nodeHttpDeps());
}

export async function POST(req: Request): Promise<Response> {
  return createToken(req, nodeHttpDeps());
}

export async function DELETE(req: Request): Promise<Response> {
  return revokeToken(req, nodeHttpDeps());
}
