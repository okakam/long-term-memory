import { createRemoteJWKSet, customFetch, jwtVerify, type FetchImplementation, type JWTVerifyGetKey } from 'jose';

// FirebaseのID token署名鍵(公開JWKS)。isolate内はjoseの`createRemoteJWKSet`が、isolateをまたぐ分はCache APIが持つ。
const FIREBASE_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let defaultKeys: JWTVerifyGetKey | undefined;

/**
 * JWKSを取得する。Googleの応答をCache API(`caches.default`)へCache-Controlどおりに置き、
 * 新しいisolateでもcacheが有効な間はGoogleへ取りに行かない。cacheへ書けなくても検証は続ける。
 */
export const fetchJwksWithCache: FetchImplementation = async (url, init) => {
  const cache = caches.default;
  const key = new Request(url);
  const cached = await cache.match(key).catch(() => undefined);
  if (cached) return cached;
  const response = await fetch(url, init);
  if (response.ok) await cache.put(key, response.clone()).catch(() => undefined);
  return response;
};

export class FirebaseTokenError extends Error {
  constructor(readonly code: 'invalid_token' | 'domain_not_allowed', message: string) {
    super(message);
    this.name = 'FirebaseTokenError';
  }
}

export interface FirebaseTokenOptions {
  projectId: string;
  allowedEmailDomain: string;
  keys?: JWTVerifyGetKey;
  /** 現在時刻(UNIX秒)。テスト用。 */
  now?: () => number;
}

export interface FirebaseIdentity {
  uid: string;
  email: string;
  authTime: number;
}

/**
 * emailの最後の`@`より後ろが`domain`と一致するか(大文字小文字は区別しない、subdomainは含めない)。
 * 判定はCloud Runの`isAllowedEmailDomain`と同じで、domainだけを引数で受ける。
 */
export function isEmailInDomain(email: string, domain: string): boolean {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  return at > 0 && domain.length > 0 && normalized.slice(at + 1) === domain.toLowerCase();
}

export async function verifyFirebaseIdToken(token: string, options: FirebaseTokenOptions): Promise<FirebaseIdentity> {
  // project IDが未設定なら、issuer・audienceが空のまま検証せずに拒否する。
  if (!options.projectId) throw new FirebaseTokenError('invalid_token', 'Firebase project ID is not configured');
  const now = options.now?.() ?? Math.floor(Date.now() / 1000);
  const keys = options.keys ?? (defaultKeys ??= createRemoteJWKSet(new URL(FIREBASE_JWKS_URL), { [customFetch]: fetchJwksWithCache }));
  let payload;
  try {
    ({ payload } = await jwtVerify(token, keys, {
      algorithms: ['RS256'],
      issuer: `https://securetoken.google.com/${options.projectId}`,
      audience: options.projectId,
      currentDate: new Date(now * 1000),
      requiredClaims: ['exp', 'iat', 'sub', 'auth_time'],
    }));
  } catch (error) {
    throw new FirebaseTokenError('invalid_token', error instanceof Error ? error.message : 'token verification failed');
  }
  const { sub, email, email_verified: emailVerified, auth_time: authTime } = payload as Record<string, unknown>;
  if (typeof sub !== 'string' || sub.length === 0) throw new FirebaseTokenError('invalid_token', 'sub is missing');
  if (typeof authTime !== 'number' || authTime > now) throw new FirebaseTokenError('invalid_token', 'auth_time is invalid');
  if (typeof email !== 'string' || !email.includes('@')) throw new FirebaseTokenError('invalid_token', 'email is missing');
  if (emailVerified !== true) throw new FirebaseTokenError('invalid_token', 'email is not verified');
  if (!isEmailInDomain(email, options.allowedEmailDomain)) {
    throw new FirebaseTokenError('domain_not_allowed', 'email domain is not allowed');
  }
  return { uid: sub, email, authTime };
}
