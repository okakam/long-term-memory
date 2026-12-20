import { randomBytes, randomUUID } from 'node:crypto';

import { getAuthStore, type AuthStoreLike, type TokenRecord } from './store';
import { hashPat, requirePatPrincipal as requirePatPrincipalWith } from './pat-core';

export { hashPat, UnauthorizedMcpError } from './pat-core';

export class TokenNotFoundError extends Error {
  readonly status = 404;
  constructor() {
    super('MCP token not found');
    this.name = 'TokenNotFoundError';
  }
}

function expiryIso(expiresAt: string | Date | undefined): string | null {
  if (expiresAt === undefined) return null;
  const date = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
    throw new Error('expiresAt must be a future date');
  }
  return date.toISOString();
}

export async function createPat(
  userId: string,
  label: string,
  expiresAt?: string | Date,
  store?: AuthStoreLike,
): Promise<{ token: string; tokenId: string }> {
  if (!userId || !label.trim()) throw new Error('userId and label are required');
  const token = 'ltm_' + randomBytes(32).toString('base64url');
  const tokenId = randomUUID();
  await (store ?? await getAuthStore()).insertToken({
    id: tokenId,
    user_id: userId,
    token_hash: hashPat(token),
    token_prefix: token.slice(0, 12),
    label: label.trim(),
    audience: 'mcp',
    created_at: new Date().toISOString(),
    last_used_at: null,
    expires_at: expiryIso(expiresAt),
    revoked_at: null,
  });
  return { token, tokenId };
}

export async function requirePatPrincipal(
  req: Request,
  store?: AuthStoreLike,
): Promise<{ userId: string; tokenId: string }> {
  // 既定storeはheaderの検査を通った後に開く(現行の順序を保つ)。
  return requirePatPrincipalWith(req, store ?? {
    findTokenByHash: async (hash) => (await getAuthStore()).findTokenByHash(hash),
    touchToken: async (...args) => (await getAuthStore()).touchToken(...args),
  });
}

export async function requireMcpPrincipal(
  req: Request,
  store?: AuthStoreLike,
): Promise<{ userId: string; tokenId: string }> {
  return requirePatPrincipal(req, store);
}

export async function revokePat(userId: string, tokenId: string, store?: AuthStoreLike): Promise<void> {
  const revoked = await (store ?? await getAuthStore()).revokeToken(userId, tokenId);
  if (!revoked) throw new TokenNotFoundError();
}

export async function listPats(userId: string, store?: AuthStoreLike): Promise<Array<Omit<TokenRecord, 'token_hash'>>> {
  return (store ?? await getAuthStore()).listTokens(userId);
}
