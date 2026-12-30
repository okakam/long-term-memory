// Workers-safe: 出典URL取得の上限値と、Node APIを使わないURL規則。
// curatorのrunnerのfetcher(`source-fetcher.ts`。DNS解決とIP固定)とWorkerのfetcher
// (`cloudflare/src/maintenance/source-fetcher.ts`)が共有する。

export const MAX_REDIRECTS = 3;
export const TOTAL_TIMEOUT_MS = 10_000;
export const MAX_DECODED_BYTES = 1_048_576;

export type FetchFailureCode =
  | 'unsupported_url'
  | 'blocked_address'
  | 'redirect_limit'
  | 'timeout'
  | 'size_limit'
  | 'content_type'
  | 'http_error'
  | 'network_error'
  | 'parse_error';

export type SourceFetchResult =
  | { status: 'ok'; text: string; content_hash: string; checked_at: string }
  | { status: 'failed'; reason_code: FetchFailureCode; checked_at: string };

export class FetchFailure extends Error {
  constructor(readonly code: FetchFailureCode) { super(code); }
}

/** URLのhost。IPv6リテラルは角括弧を外す。 */
export function sourceHostname(url: URL): string {
  const hostname = url.hostname;
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/**
 * WHATWG URLのhostnameがIPリテラルか。URL parserはIPv4の10進・8進・16進表記を
 * dotted decimalへ正規化し、IPv6を角括弧つきで返すので、正規化後の形だけを見ればよい。
 */
function isIpLiteralHostname(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
}

/** 出典URLを検査する。https・既定port・credentialsなし・IPリテラルでないhostだけを通す。 */
export function parseSourceUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new FetchFailure('unsupported_url'); }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || (url.port !== '' && url.port !== '443')) {
    throw new FetchFailure('unsupported_url');
  }
  if (sourceHostname(url).length === 0) throw new FetchFailure('unsupported_url');
  // Even public IP literals are rejected: a DNS name is required for a stable
  // TLS identity and to keep every destination behind the same address policy.
  if (isIpLiteralHostname(url.hostname)) throw new FetchFailure('blocked_address');
  return url;
}
