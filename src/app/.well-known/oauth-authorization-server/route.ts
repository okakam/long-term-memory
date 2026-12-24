import { getAuthorizationServerMetadata } from '@/lib/http/oauth-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return getAuthorizationServerMetadata();
}
