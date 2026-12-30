import { Hono } from 'hono';

import type { Env } from '../env';

/** file名にcontent hashが入るので、内容が変わればURLも変わる。 */
const IMMUTABLE = 'public, max-age=31536000, immutable';

/**
 * SPAのbuild出力(`/assets/*`)。`run_worker_first`でWorkerを通す。
 * Static AssetsのSPA fallbackは、存在しないfileにもindex.htmlを200で返す。そのまま長期cacheさせると、
 * deploy後に古い画面が消えたJSを読みに行ったとき、HTMLがそのURLのJSとして1年間browserに残る。
 */
export function assetRoutes(): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();
  routes.get('/assets/*', async (c) => {
    const asset = await c.env.ASSETS.fetch(c.req.raw);
    if (asset.headers.get('content-type')?.startsWith('text/html')) {
      await asset.body?.cancel();
      return c.text('Not Found', 404, { 'cache-control': 'no-store' });
    }
    // fetch()の応答はheaderを変更できないので複製する。
    const response = new Response(asset.body, asset);
    if (asset.ok || asset.status === 304) response.headers.set('cache-control', IMMUTABLE);
    return response;
  });
  return routes;
}
