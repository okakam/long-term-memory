import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { AuthStoreLike, TokenRecord } from './sql-store';

// Workers-safe: PATの発行・一覧・失効・検証。storeは呼び出し側が必ず渡す。Cloud Runの既定storeを補う層は`pat.ts`。

export class UnauthorizedMcpError extends Error {
  readonly status = 401;
  constructor() {
    super('invalid MCP credentials');
    this.name = 'UnauthorizedMcpError';
  }
}

export class TokenNotFoundError extends Error {
  readonly status = 404;
  constructor() {
    super('MCP token not found');
    this.name = 'TokenNotFoundError';
  }
}

export function hashPat(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function bearerToken(req: Request): string {
  const header = req.headers.get('authorization');
  if (!header) throw new UnauthorizedMcpError();
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match || !match[1].startsWith('ltm_') || match[1].startsWith('ltm_oat_') || match[1].length <= 4) {
    throw new UnauthorizedMcpError();
  }
  return match[1];
}

function usable(record: TokenRecord | null): record is TokenRecord {
  if (!record || record.audience !== 'mcp' || record.revoked_at !== null) return false;
  if (!record.expires_at) return true;
  const expires = Date.parse(record.expires_at);
  return !Number.isNaN(expires) && expires > Date.now();
}

export async function requirePatPrincipal(
  req: Request,
  store: Pick<AuthStoreLike, 'findTokenByHash' | 'touchToken'>,
): Promise<{ userId: string; tokenId: string }> {
  const token = bearerToken(req);
  const record = await store.findTokenByHash(hashPat(token));
  if (!usable(record)) throw new UnauthorizedMcpError();
  await store.touchToken(record.id, undefined, record.token_hash);
  return { userId: record.user_id, tokenId: record.id };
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
  expiresAt: string | Date | undefined,
  store: Pick<AuthStoreLike, 'insertToken'>,
): Promise<{ token: string; tokenId: string }> {
  if (!userId || !label.trim()) throw new Error('userId and label are required');
  const token = 'ltm_' + randomBytes(32).toString('base64url');
  const tokenId = randomUUID();
  await store.insertToken({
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

/** 本人のPATだけを失効させる。他人のPAT・未知のIDは`TokenNotFoundError`(404)。 */
export async function revokePat(userId: string, tokenId: string, store: Pick<AuthStoreLike, 'revokeToken'>): Promise<void> {
  const revoked = await store.revokeToken(userId, tokenId);
  if (!revoked) throw new TokenNotFoundError();
}

export async function listPats(userId: string, store: Pick<AuthStoreLike, 'listTokens'>): Promise<Array<Omit<TokenRecord, 'token_hash'>>> {
  return store.listTokens(userId);
}
