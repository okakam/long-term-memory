import { describe, expect, test } from 'vitest';

import { CLAUDE_CONNECTOR_CALLBACK, redirectUriMatches, validateDcrRedirectUri } from '@/lib/oauth/redirect';

describe('OAuth redirect URI', () => {
  test('loopback callbackはportだけを可変にする', () => {
    expect(redirectUriMatches(
      'http://127.0.0.1/callback/abc',
      'http://127.0.0.1:53124/callback/abc',
    )).toBe(true);
    expect(redirectUriMatches(
      'http://127.0.0.1:49210/callback/abc',
      'http://127.0.0.1:53124/callback/abc',
    )).toBe(true);
    expect(redirectUriMatches(
      'http://127.0.0.1/callback/abc',
      'http://127.0.0.1:53124/callback/other',
    )).toBe(false);
    expect(redirectUriMatches(
      'http://localhost/callback',
      'http://localhost:53124/callback',
    )).toBe(true);
    expect(redirectUriMatches(
      'http://localhost:49210/callback',
      'http://127.0.0.1:49210/callback',
    )).toBe(false);
    expect(redirectUriMatches(
      'http://localhost/callback',
      'http://localhost:53124/other',
    )).toBe(false);
  });

  test('DCRはportの有無を問わず127.0.0.1とlocalhostの非root callbackを受け入れる', () => {
    expect(validateDcrRedirectUri('http://127.0.0.1/callback/abc').href)
      .toBe('http://127.0.0.1/callback/abc');
    expect(validateDcrRedirectUri('http://127.0.0.1:53124/callback/abc').href)
      .toBe('http://127.0.0.1:53124/callback/abc');
    expect(validateDcrRedirectUri('http://localhost:53124/callback').href)
      .toBe('http://localhost:53124/callback');

    for (const value of [
      'http://127.0.0.1/',
      'http://127.0.0.1:0/callback/abc',
      'http://localhost/',
      'http://localhost:0/callback',
      'http://LOCALHOST/callback',
      'http://localhost.example/callback',
      'https://localhost/callback',
      'http://[::1]/callback/abc',
      'https://127.0.0.1/callback/abc',
      'com.example.app:/callback',
      'http://127.0.0.1/callback/abc#fragment',
      'http://127.0.0.1/callback/abc?state=one',
    ]) {
      expect(() => validateDcrRedirectUri(value), value).toThrow(/redirect/i);
    }
  });

  test('Claudeコネクタの公式callbackだけを完全一致で受け入れる', () => {
    expect(CLAUDE_CONNECTOR_CALLBACK).toBe('https://claude.ai/api/mcp/auth_callback');
    expect(validateDcrRedirectUri(CLAUDE_CONNECTOR_CALLBACK).href).toBe(CLAUDE_CONNECTOR_CALLBACK);
    expect(redirectUriMatches(CLAUDE_CONNECTOR_CALLBACK, CLAUDE_CONNECTOR_CALLBACK)).toBe(true);

    for (const value of [
      'http://claude.ai/api/mcp/auth_callback',
      'https://claude.ai:443/api/mcp/auth_callback',
      'https://claude.ai:8443/api/mcp/auth_callback',
      'https://CLAUDE.ai/api/mcp/auth_callback',
      'https://claude.ai/api/mcp/auth_callback/',
      'https://claude.ai/api/mcp/auth_callback?next=1',
      'https://claude.ai/api/mcp/auth_callback#frag',
      'https://claude.ai/api/mcp/../mcp/auth_callback',
      'https://claude.ai/other',
      'https://claude.ai/',
      'https://user@claude.ai/api/mcp/auth_callback',
      'https://evil.claude.ai/api/mcp/auth_callback',
      'https://claude.ai.example/api/mcp/auth_callback',
      'https://claude.com/api/mcp/auth_callback',
      ' https://claude.ai/api/mcp/auth_callback',
    ]) {
      expect(() => validateDcrRedirectUri(value), value).toThrow(/redirect/i);
      expect(redirectUriMatches(CLAUDE_CONNECTOR_CALLBACK, value), value).toBe(false);
    }
    expect(redirectUriMatches(CLAUDE_CONNECTOR_CALLBACK, 'http://localhost/api/mcp/auth_callback')).toBe(false);
    expect(redirectUriMatches('http://localhost/api/mcp/auth_callback', CLAUDE_CONNECTOR_CALLBACK)).toBe(false);
  });

  test('redirect URIの比較はpathとqueryを完全一致させる', () => {
    expect(redirectUriMatches(
      'https://client.example/callback',
      'https://client.example/callback',
    )).toBe(true);
    expect(redirectUriMatches(
      'https://client.example/callback',
      'https://client.example/callback?different=1',
    )).toBe(false);
    expect(redirectUriMatches('not a URL', 'https://client.example/callback')).toBe(false);
  });
});
