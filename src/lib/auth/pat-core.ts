import { createHash } from 'node:crypto';

import type { AuthStoreLike, TokenRecord } from './sql-store';

// Workers-safe: PATの検証。storeは呼び出し側が必ず渡す。Cloud Runの既定storeを補う層は`pat.ts`。

export class UnauthorizedMcpError extends Error {
  readonly status = 401;
  constructor() {
    super('invalid MCP credentials');
    this.name = 'UnauthorizedMcpError';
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
