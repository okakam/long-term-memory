import { describe, expect, test } from 'vitest';

import { computeHash } from '@/lib/markdown/hash';
import { MAX_DECODED_BYTES } from '@/lib/maintenance/source-policy';

import { createWorkerFetchSource, workerFetchSource } from '../src/maintenance/source-fetcher';
import {
  SHIFT_JIS_BYTES,
  SHIFT_JIS_HASH,
  SHIFT_JIS_TEXT,
  SOURCE_HTML_FIXTURE,
  SOURCE_HTML_HASH,
  SOURCE_HTML_TEXT,
} from '../../tests/lib/maintenance/source-text-fixture';

const NOW = Date.parse('2026-12-20T00:00:00.000Z');
const CHECKED_AT = '2026-12-20T00:00:00.000Z';

type Reply = Response | ((url: string, init: RequestInit) => Response | Promise<Response>);

/** 渡した応答を順に返す`fetch`。呼び出しのURLとinitを記録する。 */
function fakeFetch(replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected fetch');
    return typeof reply === 'function' ? reply(url, init) : reply;
  }) as typeof fetch;
  return { fetcher, calls };
}

function source(replies: Reply[], options: { now?: () => number; timeoutMs?: number } = {}) {
  const fake = fakeFetch(replies);
  return { ...fake, fetchSource: createWorkerFetchSource({ fetch: fake.fetcher, now: options.now ?? (() => NOW), timeoutMs: options.timeoutMs }) };
}

const textResponse = (body: BodyInit, contentType = 'text/plain; charset=utf-8', status = 200) =>
  new Response(body, { status, headers: { 'content-type': contentType } });
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });

/** signalがabortされるまで返らない`fetch`の応答。 */
const untilAborted = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
});

describe('workerFetchSource: URL規則(設計書5.8)', () => {
  test.each([
    ['http', 'http://example.com/', 'unsupported_url'],
    ['credentials', 'https://user:pass@example.com/', 'unsupported_url'],
    ['non-default port', 'https://example.com:8443/', 'unsupported_url'],
    ['not a URL', 'not a url', 'unsupported_url'],
    ['empty label', 'https://foo..example.com/', 'unsupported_url'],
    ['IPv4 literal', 'https://127.0.0.1/', 'blocked_address'],
    ['public IPv4 literal', 'https://93.184.216.34/', 'blocked_address'],
    ['decimal IPv4', 'https://2130706433/', 'blocked_address'],
    ['IPv6 literal', 'https://[::1]/', 'blocked_address'],
    ['localhost', 'https://localhost/', 'blocked_address'],
    ['localhost with trailing dot', 'https://localhost./', 'blocked_address'],
    ['localhost in uppercase', 'https://LOCALHOST/', 'blocked_address'],
    ['subdomain of localhost', 'https://app.localhost/', 'blocked_address'],
    ['.local', 'https://foo.local/', 'blocked_address'],
    ['.internal', 'https://metadata.internal/', 'blocked_address'],
    ['GCE metadata server', 'https://metadata.google.internal/computeMetadata/v1/', 'blocked_address'],
    ['single label', 'https://intranet/', 'blocked_address'],
    ['single label with trailing dot', 'https://intranet./', 'blocked_address'],
  ])('%s (%s) は取得せず%sで失敗する', async (_label, url, code) => {
    const { fetchSource, calls } = source([textResponse('must not be fetched')]);
    expect(await fetchSource(url)).toEqual({ status: 'failed', reason_code: code, checked_at: CHECKED_AT });
    expect(calls).toEqual([]);
  });

  test.each([
    ['https://example.com/article?q=1', 'https://example.com/article?q=1'],
    ['https://Example.COM:443/a', 'https://example.com/a'],
    ['https://localhost.example.com/', 'https://localhost.example.com/'],
    ['https://example.local.example/', 'https://example.local.example/'],
    ['https://internal.example.com/', 'https://internal.example.com/'],
  ])('公開hostの%sは正規化したURLで取得する', async (url, fetched) => {
    const { fetchSource, calls } = source([textResponse('public text')]);
    expect(await fetchSource(url)).toMatchObject({ status: 'ok' });
    expect(calls.map((call) => call.url)).toEqual([fetched]);
  });
});

describe('workerFetchSource: 応答', () => {
  test('公開hostの200は本文とcontent hashを返し、redirectを手動で受けるGETを送る', async () => {
    const { fetchSource, calls } = source([textResponse('public text')]);

    expect(await fetchSource('https://example.com/note')).toEqual({
      status: 'ok', text: 'public text', content_hash: computeHash('public text'), checked_at: CHECKED_AT,
    });
    expect(calls).toHaveLength(1);
    const init = calls[0]!.init;
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get('accept')).toBe('text/html, text/plain;q=0.9');
    expect(new Headers(init.headers).get('user-agent')).toBe('long-term-memory-source-check/1.0');
  });

  test('HTMLのテキスト化とcontent hashはCloud Run(Node)のfetcherと同じ固定例の値になる', async () => {
    const html = source([textResponse(SOURCE_HTML_FIXTURE, 'text/html; charset=UTF-8')]);
    expect(await html.fetchSource('https://example.com/golden')).toEqual({
      status: 'ok', text: SOURCE_HTML_TEXT, content_hash: SOURCE_HTML_HASH, checked_at: CHECKED_AT,
    });

    const shiftJis = source([textResponse(SHIFT_JIS_BYTES, 'text/plain; charset="Shift_JIS"')]);
    expect(await shiftJis.fetchSource('https://example.com/sjis')).toEqual({
      status: 'ok', text: SHIFT_JIS_TEXT, content_hash: SHIFT_JIS_HASH, checked_at: CHECKED_AT,
    });
  });

  test.each([
    ['404', () => textResponse('missing', 'text/plain', 404), 'http_error'],
    ['500', () => textResponse('error', 'text/plain', 500), 'http_error'],
    ['304', () => new Response(null, { status: 304 }), 'http_error'],
    ['redirect without Location', () => new Response(null, { status: 302 }), 'http_error'],
    ['application/json', () => textResponse('{}', 'application/json'), 'content_type'],
    ['no content-type', () => new Response(new Uint8Array([0x61])), 'content_type'],
    ['unknown charset', () => textResponse('x', 'text/plain; charset=no-such-charset'), 'parse_error'],
  ])('%s は%sで失敗する', async (_label, reply, code) => {
    const { fetchSource } = source([reply()]);
    expect(await fetchSource('https://example.com/x')).toEqual({ status: 'failed', reason_code: code, checked_at: CHECKED_AT });
  });

  test('fetchの例外はnetwork_errorにする', async () => {
    const { fetchSource } = source([() => { throw new TypeError('connection refused'); }]);
    expect(await fetchSource('https://example.com/x')).toMatchObject({ status: 'failed', reason_code: 'network_error' });
  });
});

describe('workerFetchSource: redirect', () => {
  test.each([301, 302, 303, 307, 308])('%iの相対Locationは現在のURLを基準に解決して再検査する', async (status) => {
    const { fetchSource, calls } = source([redirect('../next?x=1', status), textResponse('moved text')]);
    expect(await fetchSource('https://example.com/a/b/c')).toMatchObject({ status: 'ok', text: 'moved text' });
    expect(calls.map((call) => call.url)).toEqual(['https://example.com/a/b/c', 'https://example.com/a/next?x=1']);
    expect(calls.every((call) => call.init.redirect === 'manual')).toBe(true);
  });

  test.each([
    ['https://localhost/admin', 'blocked_address'],
    ['//intranet/secret', 'blocked_address'],
    ['https://metadata.google.internal/computeMetadata/v1/', 'blocked_address'],
    ['https://printer.local/', 'blocked_address'],
    ['https://10.0.0.1/', 'blocked_address'],
    ['https://[fd00::1]/', 'blocked_address'],
    ['http://example.com/insecure', 'unsupported_url'],
    ['https://example.com:8443/', 'unsupported_url'],
    ['https://user:pass@example.com/', 'unsupported_url'],
  ])('同じ規則に反するredirect先(%s)へは進まない', async (location, code) => {
    const { fetchSource, calls } = source([redirect(location), textResponse('must not be fetched')]);
    expect(await fetchSource('https://example.com/start')).toMatchObject({ status: 'failed', reason_code: code });
    expect(calls).toHaveLength(1);
  });

  test('redirectは3回まで辿り、4回目のredirectはredirect_limitにする', async () => {
    const three = source([redirect('/1'), redirect('/2'), redirect('/3'), textResponse('third hop')]);
    expect(await three.fetchSource('https://example.com/start')).toMatchObject({ status: 'ok', text: 'third hop' });
    expect(three.calls).toHaveLength(4);

    const four = source([redirect('/1'), redirect('/2'), redirect('/3'), redirect('/4'), textResponse('too far')]);
    expect(await four.fetchSource('https://example.com/start')).toMatchObject({ status: 'failed', reason_code: 'redirect_limit' });
    expect(four.calls).toHaveLength(4);
  });
});

describe('workerFetchSource: 応答サイズと時間の上限', () => {
  test('復号後の本文が上限ちょうどなら受け付け、1 byteでも超えればsize_limitにする', async () => {
    const exact = source([textResponse('a'.repeat(MAX_DECODED_BYTES))]);
    const accepted = await exact.fetchSource('https://example.com/exact');
    expect(accepted.status).toBe('ok');
    if (accepted.status === 'ok') expect(accepted.text).toHaveLength(MAX_DECODED_BYTES);

    const over = source([textResponse('a'.repeat(MAX_DECODED_BYTES + 1))]);
    expect(await over.fetchSource('https://example.com/over')).toMatchObject({ status: 'failed', reason_code: 'size_limit' });
  });

  test('Content-Lengthを信用せず、読んだbyte数で打ち切る', async () => {
    const lying = new Response('a'.repeat(MAX_DECODED_BYTES + 1), { headers: { 'content-type': 'text/plain', 'content-length': '16' } });
    expect(await source([lying]).fetchSource('https://example.com/lying')).toMatchObject({ status: 'failed', reason_code: 'size_limit' });

    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(65_536).fill(0x61));
      },
    });
    const result = await source([new Response(endless, { headers: { 'content-type': 'text/plain' } })]).fetchSource('https://example.com/endless');
    expect(result).toMatchObject({ status: 'failed', reason_code: 'size_limit' });
    expect(pulls).toBeLessThan(64);
  });

  test('応答が返らないfetchは時間の上限でabortしてtimeoutにする', async () => {
    let signal: AbortSignal | undefined;
    const { fetchSource } = source([(url, init) => { signal = init.signal ?? undefined; return untilAborted(url, init); }], { timeoutMs: 20 });
    expect(await fetchSource('https://example.com/slow')).toMatchObject({ status: 'failed', reason_code: 'timeout' });
    expect(signal?.aborted).toBe(true);
  });

  test('本文が届かない応答も時間の上限でtimeoutにする', async () => {
    const stalled = new ReadableStream<Uint8Array>({ start() { /* 何も送らない */ } });
    const { fetchSource } = source([new Response(stalled, { headers: { 'content-type': 'text/plain' } })], { timeoutMs: 20 });
    expect(await fetchSource('https://example.com/stalled')).toMatchObject({ status: 'failed', reason_code: 'timeout' });
  });

  test('redirectの間に時間を使い切ったら次のhopを取得せずtimeoutにする', async () => {
    let clock = NOW;
    const redirected = source([() => { clock = NOW + 10_001; return redirect('/next'); }, textResponse('late')], { now: () => clock });
    expect(await redirected.fetchSource('https://example.com/start')).toMatchObject({ status: 'failed', reason_code: 'timeout' });
    expect(redirected.calls).toHaveLength(1);

    clock = NOW;
    const slowBody = source([() => { clock = NOW + 10_000; return textResponse('late'); }], { now: () => clock });
    expect(await slowBody.fetchSource('https://example.com/late')).toMatchObject({ status: 'failed', reason_code: 'timeout' });
  });
});

test('既定のworkerFetchSourceも内部向けのhostを取得しない', async () => {
  const result = await workerFetchSource('https://localhost/');
  expect(result).toMatchObject({ status: 'failed', reason_code: 'blocked_address' });
});
