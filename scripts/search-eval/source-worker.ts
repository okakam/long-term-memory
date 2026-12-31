// 検索の測定のために、本番のR2を読み、Workers AIでベクトルを作るWorker。手元の`wrangler dev`だけで動かし、deployしない。
// R2へ書き込むrouteを作らない。型は`cloudflare/tsconfig.json`で検査する。
import { EmbeddingError } from '../../src/lib/search/embedder';
import { WorkersAiEmbedder } from '../../cloudflare/src/search/workers-ai-embedder';

interface SourceEnv {
  AI: Ai;
  MARKDOWN: R2Bucket;
}

const BATCH = 8;
const TIMEOUT_MS = 30_000;

async function list(bucket: R2Bucket, prefix: string): Promise<{ key: string; uploaded: string }[]> {
  const found: { key: string; uploaded: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    found.push(...page.objects.map(({ key, uploaded }) => ({ key, uploaded: uploaded.toISOString() })));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return found;
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/list') {
      return Response.json(await list(env.MARKDOWN, url.searchParams.get('prefix') ?? ''));
    }
    if (request.method === 'GET' && url.pathname === '/get') {
      const object = await env.MARKDOWN.get(url.searchParams.get('key') ?? '');
      return object ? new Response(object.body) : new Response(null, { status: 404 });
    }
    if (request.method === 'POST' && url.pathname === '/embed') {
      const { texts } = await request.json<{ texts: string[] }>();
      const embedder = new WorkersAiEmbedder(env.AI);
      const vectors: number[][] = [];
      try {
        for (let i = 0; i < texts.length; i += BATCH) {
          const batch = await embedder.embed(texts.slice(i, i + BATCH), { timeoutMs: TIMEOUT_MS });
          vectors.push(...batch.map((vector) => [...vector]));
        }
      } catch (error) {
        return new Response(error instanceof EmbeddingError ? error.reason : 'unknown error', { status: 502 });
      }
      return Response.json({ model: embedder.model, vectors });
    }
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<SourceEnv>;
