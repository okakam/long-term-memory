import { deleteSession, postSession } from '@/lib/http/auth-handlers';
import { nodeHttpDeps } from '@/lib/http/deps-default';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return postSession(request, nodeHttpDeps());
}

export async function DELETE(request: Request): Promise<Response> {
  return deleteSession(request, nodeHttpDeps());
}
