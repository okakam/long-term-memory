// Workers-safe: web sessionのcookie名・期限と、Cookie headerの読み取り。
// Cloud Run(Firebase session cookie)とWorker(D1のweb session)が同じcookieを使う。

export const SESSION_COOKIE_NAME = 'ltm_session';
export const SESSION_COOKIE_MAX_AGE = 5 * 24 * 60 * 60;

/** Cookie headerから`name`の値を読み、URL decodeして返す。不正なpercent encodingはURIErrorを投げる。 */
export function cookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return null;
}
