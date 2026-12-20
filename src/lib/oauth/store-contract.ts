// Workers-safe: OAuth storeの契約。既定実装の選択(store.ts)とは分ける。
import type {
  ConsumeAuthorizationCodeInput,
  OAuthAccessToken,
  OAuthAuthorizationCode,
  OAuthAuthorizationTransaction,
  OAuthClient,
  OAuthGrantSummary,
  OAuthRateLimitInput,
  OAuthRefreshToken,
  OAuthRefreshTokenRotation,
  OAuthTokenSet,
  RotateRefreshTokenInput,
} from './types';

export interface OAuthStoreLike {
  registerClient(client: OAuthClient): Promise<void>;
  getClient(clientId: string): Promise<OAuthClient | null>;
  createAuthorizationTransaction(value: OAuthAuthorizationTransaction): Promise<void>;
  getAuthorizationTransaction(id: string): Promise<OAuthAuthorizationTransaction | null>;
  consumeAuthorizationTransaction(input: { id: string; csrfHash: string; userId: string }): Promise<OAuthAuthorizationTransaction | null>;
  createAuthorizationCode(value: OAuthAuthorizationCode): Promise<void>;
  consumeAuthorizationCode(input: ConsumeAuthorizationCodeInput): Promise<OAuthAuthorizationCode | null>;
  createTokenSet(value: OAuthTokenSet): Promise<void>;
  findAccessTokenByHash(hash: string): Promise<OAuthAccessToken | null>;
  findRefreshTokenByHash(hash: string): Promise<OAuthRefreshToken | null>;
  rotateRefreshToken(input: RotateRefreshTokenInput): Promise<OAuthRefreshTokenRotation>;
  revokeAccessTokenByHash(tokenHash: string, revokedAt: string): Promise<boolean>;
  revokeRefreshTokenFamilyByHash(tokenHash: string, revokedAt: string): Promise<boolean>;
  revokeByGrantId(grantId: string, revokedAt: string): Promise<void>;
  listGrants(userId: string): Promise<OAuthGrantSummary[]>;
  revokeGrant(userId: string, grantId: string, revokedAt: string): Promise<boolean>;
  takeRateLimit(input: OAuthRateLimitInput): Promise<boolean>;
  close?(): void | Promise<void>;
}
