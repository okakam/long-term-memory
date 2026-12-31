const OAUTH_TRANSACTION_PATTERN = /^ltm_oatx_[A-Za-z0-9_-]{43}$/;

export function parseOAuthTransaction(value: unknown): string | null {
  return typeof value === 'string' && OAUTH_TRANSACTION_PATTERN.test(value) ? value : null;
}

export function oauthAuthorizationContinuation(value: unknown): string | null {
  const transaction = parseOAuthTransaction(value);
  return transaction ? `/oauth/authorize?oauth_transaction=${encodeURIComponent(transaction)}` : null;
}
