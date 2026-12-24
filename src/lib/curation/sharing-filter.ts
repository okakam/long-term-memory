/**
 * 共有記憶へ昇格する前の機密情報filter。既知の形だけを検出するので、これを通っても
 * 機密でないとは保証できない。疑わしいものは共有しない側へ倒す。
 */
const SENSITIVE_PATTERNS: readonly RegExp[] = [
  // 秘密鍵
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY/i,
  // 主要serviceとこのserviceのtoken
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/,
  /(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/,
  /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/,
  /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{30,}/,
  /(?<![A-Za-z0-9])ya29\.[A-Za-z0-9_-]{20,}/,
  /(?<![A-Za-z0-9])GOCSPX-[A-Za-z0-9_-]{20,}/,
  /(?<![A-Za-z0-9])xox[a-z]-[A-Za-z0-9-]{10,}/,
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,}/,
  /(?<![A-Za-z0-9])[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /(?<![A-Za-z0-9])ltm_[A-Za-z0-9_-]{30,}/,
  // JWTとBearer header
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}/,
  /\bbearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  // 値の代入(JSONのkeyと、DB_PASSWORDのような接頭辞付きも含む)
  /(?:password|passwd|api[_ -]?key|(?:access|refresh|auth)[_ -]?token|(?:client|api)[_ -]?secret|private[_ -]?key)["'`]?\s*[:=]\s*\S/i,
  /[A-Za-z0-9]_(?:token|secret)["'`]?\s*[:=]\s*\S/i,
  // URL内の認証情報とメールアドレス
  /:\/\/[^\s/:@]*:[^\s/@]+@/,
  /(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  // ローカル・内部のURL、portの付いた内部host、private IPv4
  /:\/\/(?:127(?:\.\d{1,3}){3}|\[::1\]|(?:[a-z0-9-]+\.)*(?:localhost|internal|local))(?![a-z0-9.-])/i,
  /(?<![a-z0-9.-])(?:(?:[a-z0-9-]+\.)*localhost|(?:[a-z0-9-]+\.)+(?:internal|local)):\d/i,
  /(?<![\d.])(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2})(?![\d.]*\d)/,
];

/**
 * 値に含まれる全ての文字列(objectのkeyを含む)を検査する。JSON化した文字列で検査すると
 * 改行が`\n`の2文字になり、行頭のtokenが直前の`n`とつながって見逃されるため、個別に見る。
 */
export function isSafeToShare(value: unknown): boolean {
  if (typeof value === 'string') return !SENSITIVE_PATTERNS.some((pattern) => pattern.test(value));
  if (Array.isArray(value)) return value.every(isSafeToShare);
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).every(([key, item]) => isSafeToShare(key) && isSafeToShare(item));
  }
  return true;
}
