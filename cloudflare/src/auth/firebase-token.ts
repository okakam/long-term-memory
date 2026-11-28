import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

// FirebaseのID token署名鍵(公開JWKS)。isolate内でcacheされる。
const FIREBASE_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let defaultKeys: JWTVerifyGetKey | undefined;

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

function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

export async function verifyFirebaseIdToken(token: string, options: FirebaseTokenOptions): Promise<FirebaseIdentity> {
  const now = options.now?.() ?? Math.floor(Date.now() / 1000);
  const keys = options.keys ?? (defaultKeys ??= createRemoteJWKSet(new URL(FIREBASE_JWKS_URL)));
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
  if (emailDomain(email) !== options.allowedEmailDomain.toLowerCase()) {
    throw new FirebaseTokenError('domain_not_allowed', 'email domain is not allowed');
  }
  return { uid: sub, email, authTime };
}
