import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';

import { verifyFirebaseIdToken } from '../src/auth/firebase-token';

const PROJECT = 'test-project';
const NOW = 1_800_000_000;
let privateKey: CryptoKey;
let keys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' }] });
});

async function sign(overrides: JWTPayload & { exp?: number } = {}): Promise<string> {
  const { exp = NOW + 3600, ...claims } = overrides;
  return new SignJWT({ email: 'a@okakam.net', email_verified: true, auth_time: NOW - 60, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(`https://securetoken.google.com/${PROJECT}`)
    .setAudience((claims.aud as string | undefined) ?? PROJECT)
    .setSubject((claims.sub as string | undefined) ?? 'u1')
    .setIssuedAt(NOW - 60)
    .setExpirationTime(exp)
    .sign(privateKey);
}

const verify = (token: string) =>
  verifyFirebaseIdToken(token, { projectId: PROJECT, allowedEmailDomain: 'okakam.net', keys, now: () => NOW });

describe('verifyFirebaseIdToken', () => {
  it('正常なtokenからuidとemailを返す', async () => {
    await expect(verify(await sign())).resolves.toEqual({ uid: 'u1', email: 'a@okakam.net', authTime: NOW - 60 });
  });

  it.each([
    ['別projectのaud', { aud: 'other-project' }, 'invalid_token'],
    ['期限切れ', { exp: NOW - 1 }, 'invalid_token'],
    ['email未確認', { email_verified: false }, 'invalid_token'],
    ['未来のauth_time', { auth_time: NOW + 600 }, 'invalid_token'],
    ['emailなし', { email: undefined }, 'invalid_token'],
    ['許可外domain', { email: 'a@okakam.net.evil.com' }, 'domain_not_allowed'],
    ['subdomain', { email: 'a@sub.okakam.net' }, 'domain_not_allowed'],
    ['@を含むlocal part', { email: 'okakam.net@evil.com' }, 'domain_not_allowed'],
  ])('%sは拒否する', async (_label, claims, code) => {
    await expect(verify(await sign(claims as JWTPayload))).rejects.toMatchObject({ code });
  });

  it('大文字のdomainは許可する', async () => {
    await expect(verify(await sign({ email: 'a@OKAKAM.NET' }))).resolves.toMatchObject({ uid: 'u1' });
  });

  it('別のissuerは拒否する', async () => {
    const token = await new SignJWT({ email: 'a@okakam.net', email_verified: true, auth_time: NOW - 60 })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('https://evil.example.com')
      .setAudience(PROJECT).setSubject('u1').setIssuedAt(NOW - 60).setExpirationTime(NOW + 3600)
      .sign(privateKey);
    await expect(verify(token)).rejects.toMatchObject({ code: 'invalid_token' });
  });

  it('壊れたtokenは拒否する', async () => {
    await expect(verify('not-a-jwt')).rejects.toMatchObject({ code: 'invalid_token' });
  });
});
