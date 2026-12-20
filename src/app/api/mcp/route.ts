import { mcpMethodNotAllowed, mcpPreflight } from '@/lib/http/mcp-handlers';
import { handleMcpRequest } from '@/lib/mcp/transport';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: Request): Promise<Response> {
  return handleMcpRequest(req);
}

export async function GET(): Promise<Response> {
  return mcpMethodNotAllowed();
}

export async function DELETE(): Promise<Response> {
  return mcpMethodNotAllowed();
}

export async function OPTIONS(req: Request): Promise<Response> {
  return mcpPreflight(req, process.env.MCP_ALLOWED_ORIGINS ?? process.env.MCP_PUBLIC_URL);
}
