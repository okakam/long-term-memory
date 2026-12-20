import { computeHash } from '@/lib/markdown/hash';
import type { FetchSource } from '@/lib/maintenance/service-core';
import {
  FetchFailure,
  MAX_DECODED_BYTES,
  MAX_REDIRECTS,
  parseSourceUrl,
  sourceHostname,
  TOTAL_TIMEOUT_MS,
  type FetchFailureCode,
  type SourceFetchResult,
} from '@/lib/maintenance/source-policy';
import { decodeSourceText, parseSourceContentType } from '@/lib/maintenance/source-text';

/**
 * Workerの出典URL取得(設計書5.8)。
 * WorkersはDNS解決も接続先IPの固定もできないので、Cloud Runの`source-fetcher.ts`(解決後のIPがpublicか検査し、
 * 接続先をそのIPに固定する)の代わりに、名前の規則で内部向けの宛先を拒否する。fetchはCloudflareのedgeから出るので、
 * 解決先がprivate IPでも利用者の私設網やcloudのmetadata serverには届かない(DNS rebindingの残存リスクは5.8で受け入れた)。
 * 規則:
 * - `source-policy.ts`(Cloud Runと共通): `https:`だけ、credentialsなし、既定port、IPリテラル(IPv4/IPv6)の拒否。
 * - Workerだけ: `localhost`・`*.localhost`・`*.local`・`*.internal`・単一ラベルのhostの拒否。
 * - redirectは`redirect: "manual"`で受け、各hopのURLを同じ規則で再検査する。上限(3回)・時間(10秒)・
 *   復号後の本文サイズ(1 MiB)はCloud Runと同じ値で、本文は読んだbyte数で打ち切る(Content-Lengthを信用しない)。
 * - 本文のテキスト化とcontent hashはCloud Runと共通(`source-text.ts`、sha256)なので、同じ応答から同じhashになる。
 */

export interface WorkerFetchSourceOptions {
  /** testで差し替える。省略時はWorkersの`fetch`。 */
  fetch?: typeof fetch;
  now?: () => number;
  /** 全hopを合わせた時間の上限。testで短くする。 */
  timeoutMs?: number;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** 名前解決が私設網・loopbackを指すことを前提にした名前(RFC 6761/6762と、cloudの内部DNSの慣習)。 */
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal'];
const REQUEST_HEADERS = {
  accept: 'text/html, text/plain;q=0.9',
  'user-agent': 'long-term-memory-source-check/1.0',
};

/** Workerだけの名前の規則。`parseSourceUrl`(共通の規則)を通ったURLに適用する。 */
function assertWorkerSourceHost(url: URL): void {
  // URL parserがhostを小文字・punycodeへ正規化している。末尾の`.`(FQDN表記)は1つだけ外して比べる。
  const hostname = sourceHostname(url).replace(/\.$/, '');
  const labels = hostname.split('.');
  if (labels.some((label) => label.length === 0)) throw new FetchFailure('unsupported_url');
  if (labels.length < 2 || hostname === 'localhost' || BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    throw new FetchFailure('blocked_address');
  }
}

/** 出典URL又はredirect先を、共通の規則とWorkerの規則で検査する。 */
function parseWorkerSourceUrl(value: string): URL {
  const url = parseSourceUrl(value);
  assertWorkerSourceHost(url);
  return url;
}

function timestamp(now: () => number): string {
  const value = now();
  return Number.isFinite(value) ? new Date(value).toISOString() : new Date().toISOString();
}

function assertBeforeDeadline(deadline: number, now: () => number): void {
  const remaining = deadline - now();
  if (!Number.isFinite(remaining) || remaining <= 0) throw new FetchFailure('timeout');
}

/** 使わない本文を閉じる(接続を残さない)。 */
function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

/** 本文を読み、上限を超えた時点で読むのをやめる。 */
async function readLimited(response: Response): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      throw new FetchFailure('network_error');
    }
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > MAX_DECODED_BYTES) {
      reader.cancel().catch(() => undefined);
      throw new FetchFailure('size_limit');
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function fetchRedirectChain(
  value: string,
  deadline: number,
  signal: AbortSignal,
  fetcher: typeof fetch,
  now: () => number,
): Promise<string> {
  let url = parseWorkerSourceUrl(value);
  for (let redirectCount = 0; ; redirectCount += 1) {
    assertBeforeDeadline(deadline, now);
    let response: Response;
    try {
      // 検査した正規化後のURL(href)だけを取得する。redirectはWorkersに辿らせず、ここで1 hopずつ検査する。
      response = await fetcher(url.href, { method: 'GET', redirect: 'manual', headers: REQUEST_HEADERS, signal });
    } catch {
      throw new FetchFailure('network_error');
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      discard(response);
      if (!location) throw new FetchFailure('http_error');
      if (redirectCount >= MAX_REDIRECTS) throw new FetchFailure('redirect_limit');
      let next: URL;
      try { next = new URL(location, url); } catch { throw new FetchFailure('unsupported_url'); }
      url = parseWorkerSourceUrl(next.href);
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      discard(response);
      throw new FetchFailure('http_error');
    }
    let content: ReturnType<typeof parseSourceContentType>;
    try {
      content = parseSourceContentType(response.headers.get('content-type'));
    } catch (error) {
      discard(response);
      throw error;
    }
    // Workersの`fetch`はgzip・brotliのContent-Encodingを外した本文を返すので、読んだbyte数が復号後のサイズになる。
    return decodeSourceText(await readLimited(response), content);
  }
}

export function createWorkerFetchSource(options: WorkerFetchSourceOptions = {}): FetchSource {
  // Workersの`fetch`は`this`なしで呼ぶ必要がある(取り出した参照を別のreceiverで呼ぶと例外になる)。
  const fetcher: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? TOTAL_TIMEOUT_MS;
  return async (value: string): Promise<SourceFetchResult> => {
    const deadline = now() + timeoutMs;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new FetchFailure('timeout'));
        // 応答待ちと本文の読み取りを止める。
        controller.abort();
      }, timeoutMs);
    });
    try {
      const text = await Promise.race([fetchRedirectChain(value, deadline, controller.signal, fetcher, now), timeout]);
      if (now() >= deadline) throw new FetchFailure('timeout');
      return { status: 'ok', text, content_hash: computeHash(text), checked_at: timestamp(now) };
    } catch (error) {
      const reason: FetchFailureCode = error instanceof FetchFailure ? error.code : 'network_error';
      return { status: 'failed', reason_code: reason, checked_at: timestamp(now) };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** `MaintenanceServiceCore`(MCPの`maintenance_apply`)へ渡すWorkerの`FetchSource`。 */
export const workerFetchSource: FetchSource = createWorkerFetchSource();
