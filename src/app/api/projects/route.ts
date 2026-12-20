import { nodeHttpDeps } from '@/lib/http/deps-default';
import { createProject, listProjects } from '@/lib/http/project-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req?: Request): Promise<Response> {
  return listProjects(req, nodeHttpDeps());
}

export async function POST(req: Request): Promise<Response> {
  return createProject(req, nodeHttpDeps());
}
