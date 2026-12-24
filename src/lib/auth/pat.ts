import { getAuthStore, type AuthStoreLike, type TokenRecord } from './store';
import {
  createPat as createPatWith,
  listPats as listPatsWith,
  requirePatPrincipal as requirePatPrincipalWith,
  revokePat as revokePatWith,
} from './pat-core';

export { hashPat, TokenNotFoundError, UnauthorizedMcpError } from './pat-core';

export async function createPat(
  userId: string,
  label: string,
  expiresAt?: string | Date,
  store?: AuthStoreLike,
): Promise<{ token: string; tokenId: string }> {
  // 既定storeは入力の検査を通った後に開く(現行の順序を保つ)。
  if (!userId || !label.trim()) throw new Error('userId and label are required');
  return createPatWith(userId, label, expiresAt, store ?? await getAuthStore());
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
  return revokePatWith(userId, tokenId, store ?? await getAuthStore());
}

export async function listPats(userId: string, store?: AuthStoreLike): Promise<Array<Omit<TokenRecord, 'token_hash'>>> {
  return listPatsWith(userId, store ?? await getAuthStore());
}
