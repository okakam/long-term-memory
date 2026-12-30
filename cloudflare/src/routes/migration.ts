import { timingSafeEqual } from 'node:crypto';

import { Hono } from 'hono';
import { z } from 'zod';

import { computeHash } from '@/lib/markdown/hash';
import { MAX_DOCUMENTS_PER_PAGE, MAX_OBJECTS_PER_PAGE } from '@/lib/migration/format';
import { assertProjectId } from '@/lib/slug';
import { validateRelativePath } from '@/lib/storage/object-key';

import type { Env } from '../env';
import { R2MarkdownStore } from '../storage/r2-markdown';
import type { WorkerContext } from './auth';

const MIN_TOKEN_LENGTH = 32;
const LIST_LIMIT = 500;

const ObjectsBody = z.object({
  objects: z.array(z.object({ key: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/), text: z.string() })).max(MAX_OBJECTS_PER_PAGE),
});
const DocumentsBody = z.object({
  documents: z.array(z.object({ path: z.string(), data: z.record(z.string(), z.unknown()) })).max(MAX_DOCUMENTS_PER_PAGE),
});

const invalid = (c: WorkerContext) => c.json({ error: 'invalid_request' }, 400);

async function parseBody<T>(c: WorkerContext, schema: z.ZodType<T>): Promise<T | null> {
  const parsed = schema.safeParse(await c.req.raw.json().catch(() => null));
  return parsed.success ? parsed.data : null;
}

function isObjectKey(key: string): boolean {
  try {
    validateRelativePath(key);
    const [project, area, ...rest] = key.split('/');
    assertProjectId(project);
    return (area === 'memories' || area === 'maintenance') && rest.length > 0;
  } catch {
    return false;
  }
}

function tokenMatches(header: string | undefined, expected: string): boolean {
  const actual = Buffer.from(/^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '')?.[1] ?? '', 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

/**
 * Cloud Runからのデータ移行(Phase 5)の間だけ開くAPI。R2の本文とDOの文書を入れ、照合のために読み戻す。
 * - 専用secret`LTM_MIGRATION_TOKEN`があるときだけ存在し、なければ未定義のAPIと同じ404を返す。
 * - D1にprojectが1件でもあれば書き込みを拒否する。D1は最後に入れるので、公開後に古いデータで上書きできない。
 * 応答とlogにkey・path・本文を出さない(照合用のGETの応答を除く)。
 */
export function migrationRoutes(): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();
  const store = (c: WorkerContext, projectId: string) => c.env.PROJECT_STORE.get(c.env.PROJECT_STORE.idFromName(projectId));

  routes.use('/api/migration/*', async (c, next) => {
    const expected = c.env.LTM_MIGRATION_TOKEN;
    if (!expected || expected.length < MIN_TOKEN_LENGTH) return c.notFound();
    c.header('cache-control', 'no-store');
    if (!tokenMatches(c.req.header('authorization'), expected)) return c.json({ error: 'unauthorized' }, 401);
    if (c.req.method !== 'GET' && await c.env.DB.prepare('SELECT 1 FROM projects LIMIT 1').first() !== null) {
      return c.json({ error: 'migration_closed' }, 409);
    }
    return next();
  });

  routes.use('/api/migration/projects/:id/*', async (c, next) => {
    try {
      assertProjectId(c.req.param('id'));
    } catch {
      return invalid(c);
    }
    return next();
  });

  routes.post('/api/migration/objects', async (c) => {
    const body = await parseBody(c, ObjectsBody);
    // 1件でも正しくなければ、どれも書かない。
    if (!body || body.objects.some((object) => !isObjectKey(object.key) || computeHash(object.text) !== object.sha256)) return invalid(c);
    const markdown = new R2MarkdownStore(c.env.MARKDOWN);
    await Promise.all(body.objects.map(({ key, text, sha256 }) => markdown.write(key, text, { overwrite: true, contentHash: sha256 })));
    return c.json({ written: body.objects.length });
  });

  routes.get('/api/migration/objects', async (c) => {
    const page = await c.env.MARKDOWN.list({ limit: LIST_LIMIT, cursor: c.req.query('cursor') });
    return c.json({
      // R2が書き込み時に検査して保存したchecksum。ここで計算し直した値ではない。
      objects: page.objects.map(({ key, size, checksums }) => ({ key, size, sha256: checksums.toJSON().sha256 ?? null })),
      cursor: page.truncated ? page.cursor : null,
    });
  });

  routes.post('/api/migration/projects/:id/documents', async (c) => {
    const body = await parseBody(c, DocumentsBody);
    if (!body) return invalid(c);
    const projectId = c.req.param('id');
    const written = await store(c, projectId).importDocuments(projectId, body.documents);
    return written === null ? invalid(c) : c.json({ written });
  });

  routes.get('/api/migration/projects/:id/documents', async (c) => {
    const projectId = c.req.param('id');
    // 文書の中身は`unknown`なので、RPCの型変換を通さずJSON文字列で受け取る。
    return c.body(await store(c, projectId).exportDocuments(projectId, c.req.query('after') ?? null), 200, { 'content-type': 'application/json' });
  });

  routes.post('/api/migration/projects/:id/reindex', async (c) => {
    const projectId = c.req.param('id');
    return c.json(await store(c, projectId).rebuildIndex(projectId));
  });

  // 索引の件数。`reindex`はD1へ入れたあとは閉じるので、最後の照合はこちらで行う。
  routes.get('/api/migration/projects/:id/index', async (c) => {
    const projectId = c.req.param('id');
    return c.json(await store(c, projectId).indexCounts(projectId));
  });
  return routes;
}
