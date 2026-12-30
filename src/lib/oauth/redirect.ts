/**
 * claude.ai(web・Desktop・mobile)のカスタムコネクタが使う公式callback。loopback以外で許可するのはこの1つだけ。
 * https://claude.com/docs/connectors/building/authentication
 */
export const CLAUDE_CONNECTOR_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

/** callbackの種類に対応するOIDCの`application_type`。loopbackは`native`、Claudeコネクタは`web`。 */
export function applicationTypeForRedirectUri(value: string): 'native' | 'web' {
  return value === CLAUDE_CONNECTOR_CALLBACK ? 'web' : 'native';
}

export function validateDcrRedirectUri(value: string): URL {
  // 正規化前の文字列で比べ、大文字・既定port・dot segment等の別表記を拒否する。
  if (value === CLAUDE_CONNECTOR_CALLBACK) return new URL(value);
  const url = parseUrl(value);
  // URL parserの正規化前に生文字列でもhostを固定し、大文字・userinfo等の別表記を拒否する。
  if (!url
    || !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]+)?\//.test(value)
    || !isLoopbackHttp(url)
    || url.port === '0'
    || url.pathname === '/'
    || url.search
    || url.hash
    || url.username
    || url.password) {
    throw new Error('redirect URI must be a valid http://127.0.0.1 or http://localhost callback, or the Claude connector callback');
  }
  return url;
}

export function redirectUriMatches(registered: string, requested: string): boolean {
  const left = parseUrl(registered);
  const right = parseUrl(requested);
  if (!left || !right) return false;

  if (isLoopbackHttp(left) && isLoopbackHttp(right)) {
    try {
      validateDcrRedirectUri(registered);
      validateDcrRedirectUri(requested);
    } catch {
      return false;
    }
    return left.hostname === right.hostname && left.pathname === right.pathname;
  }
  return registered === requested;
}
