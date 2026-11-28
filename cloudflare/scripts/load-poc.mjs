// PoC Workerへ4種類のrequestを順番に送り、クライアント側の所要時間を出す。
// CPU時間そのものはCloudflare dashboard(Workers Observability)で読む。
// 使い方: node scripts/load-poc.mjs <base URL> <回数>
const [base, nArg] = process.argv.slice(2);
if (!base || !nArg) {
  console.error('usage: node scripts/load-poc.mjs <base URL> <count>');
  process.exit(2);
}
const n = Number(nArg);
const project = 'poc-load';
let id = 0;
const rpc = (method, params) => fetch(new URL('/api/mcp', base), {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
});

const seed = await fetch(new URL('/api/poc/seed', base), {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ project_id: project, count: 100 }),
});
if (!seed.ok) throw new Error(`seed failed: ${seed.status} ${await seed.text()}`);
console.log('seed', await seed.json());

const kinds = {
  health: () => fetch(new URL('/api/health', base)),
  initialize: () => rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'load-poc', version: '0' } }),
  'tools/list': () => rpc('tools/list'),
  'tools/call': () => rpc('tools/call', { name: 'poc_search', arguments: { project_id: project, query: '長期記憶' } }),
};
const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))];
for (const [kind, send] of Object.entries(kinds)) {
  const ms = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    const res = await send();
    await res.text();
    if (!res.ok) throw new Error(`${kind}: HTTP ${res.status}`);
    ms.push(performance.now() - t);
  }
  ms.sort((a, b) => a - b);
  console.log(kind, { n, p50ms: Math.round(pct(ms, 50)), p99ms: Math.round(pct(ms, 99)) });
}
