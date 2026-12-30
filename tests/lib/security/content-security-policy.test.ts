import { expect, test } from 'vitest';

import { buildContentSecurityPolicy } from '@/lib/security/content-security-policy';

test('既定のCSPはFirebaseのendpointを許可し、埋め込みと外部へのform送信を拒否する', () => {
  const csp = buildContentSecurityPolicy();
  expect(csp).toContain('identitytoolkit.googleapis.com');
  expect(csp).toContain("frame-src 'self' https://*.firebaseapp.com https://*.web.app https://accounts.google.com");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp.split(';').map((directive) => directive.trim())).toContain("form-action 'self'");
});
