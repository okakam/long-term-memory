import { getOAuthAuthorizationPageCsp } from '@/lib/oauth/authorization-csp';
import { renderOAuthAuthorizationPage } from '@/lib/oauth/authorization-page';
import { getOAuthConfiguration } from '@/lib/oauth/config';
import { authorizationServerMetadata, oauthConfigurationErrorResponse, oauthErrorResponse } from '@/lib/oauth/http';
import {
  DcrClientRegistrationSchema,
  OAuthProtocolError,
  type OAuthAuthorizationRequest,
  type OAuthAuthorizationStart,
} from '@/lib/oauth/service-core';
import { MCP_OAUTH_SCOPE } from '@/lib/oauth/types';

import type { HttpDeps } from './deps';

// Workers-safe: OAuth authorization server(`/.well-known/*`、`/oauth/*`)のhandler。
// Cloud Runのroute.tsとWorkerのHono routeが同じ関数を呼ぶ。status・header・bodyはCloud Runの旧route.tsと同じにする。
// issuer・resourceは`MCP_PUBLIC_URL`(`getOAuthConfiguration()`)だけから作り、`Request.url`・`Host`・forwarded-hostは使わない。

type OAuthConfiguration = ReturnType<typeof getOAuthConfiguration>;
type OAuthDeps = Pick<HttpDeps, 'oauth' | 'secureCookies'>;

const TRANSACTION_PATTERN = /^ltm_oatx_[A-Za-z0-9_-]{43}$/;
const TRANSACTION_COOKIE = 'ltm_oauth_tx';
const CSRF_COOKIE = 'ltm_oauth_csrf';
const NO_STORE = { 'cache-control': 'no-store' } as const;

/** OAuthの設定。無効なら404、不正(`MCP_PUBLIC_URL`がHTTPSでない等)なら500の応答を返す。 */
function enabledConfiguration(): OAuthConfiguration | Response {
  let configuration: OAuthConfiguration;
  try {
    configuration = getOAuthConfiguration();
  } catch {
    return oauthConfigurationErrorResponse();
  }
  if (!configuration.enabled) return new Response('Not Found', { status: 404 });
  return configuration;
}

function hasContentType(request: Request, expected: string): boolean {
  return (request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase() === expected;
}

function formValue(form: FormData, name: string): string | null {
  const value = form.get(name);
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Cookie headerから`name`の値を読む。不正なpercent encodingはcookieがないものとして扱う。 */
function cookieValue(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return null; }
  }
  return null;
}

function cookie(name: string, value: string, maxAge: number, secureCookies: boolean): string {
  const secure = secureCookies ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax; Path=/${secure}`;
}

function appendAuthorizationCookies(response: Response, start: OAuthAuthorizationStart, secureCookies: boolean): void {
  response.headers.append('set-cookie', cookie(TRANSACTION_COOKIE, start.transactionId, 600, secureCookies));
  response.headers.append('set-cookie', cookie(CSRF_COOKIE, start.csrfToken, 600, secureCookies));
}

function clearAuthorizationCookies(response: Response, secureCookies: boolean): void {
  response.headers.append('set-cookie', cookie(TRANSACTION_COOKIE, '', 0, secureCookies));
  response.headers.append('set-cookie', cookie(CSRF_COOKIE, '', 0, secureCookies));
}

/** ログイン画面への戻り先。公開issuer(`MCP_PUBLIC_URL`)の`/sign-in`へtransactionだけを渡す。 */
function redirectToSignIn(issuer: URL, transactionId: string): Response {
  const location = new URL('/sign-in', issuer);
  location.searchParams.set('oauth_transaction', transactionId);
  return new Response(null, { status: 302, headers: { location: location.href } });
}

function authorizationInput(request: Request, configuration: OAuthConfiguration): OAuthAuthorizationRequest {
  const url = new URL(request.url);
  const clientId = url.searchParams.get('client_id');
  const redirectUri = url.searchParams.get('redirect_uri');
  const responseType = url.searchParams.get('response_type');
  const codeChallenge = url.searchParams.get('code_challenge');
  const codeChallengeMethod = url.searchParams.get('code_challenge_method');
  if (!clientId || !redirectUri || !responseType || !codeChallenge || !codeChallengeMethod) {
    throw new OAuthProtocolError('invalid_request', 'authorization parameters are incomplete');
  }
  return {
    clientId,
    redirectUri,
    responseType: responseType as 'code',
    scope: (url.searchParams.get('scope') ?? MCP_OAUTH_SCOPE) as typeof MCP_OAUTH_SCOPE,
    resource: url.searchParams.get('resource') ?? configuration.resource.href,
    state: url.searchParams.get('state'),
    codeChallenge,
    codeChallengeMethod: codeChallengeMethod as 'S256',
  };
}

/** 同意画面。CSPの`form-action`には、transactionに保存済みで再検証したcallbackのoriginだけを加える。 */
function renderAuthorizationPage(start: OAuthAuthorizationStart): Response {
  const markup = renderOAuthAuthorizationPage(start);
  return new Response(`<!doctype html>${markup}`, {
    status: 200,
    headers: {
      'cache-control': 'no-store',
      'content-security-policy': getOAuthAuthorizationPageCsp(start.redirectUri),
      'content-type': 'text/html; charset=utf-8',
    },
  });
}

/** `GET /.well-known/oauth-authorization-server`(RFC 8414)。OAuthの設定だけに依存する。 */
export async function getAuthorizationServerMetadata(): Promise<Response> {
  const configuration = enabledConfiguration();
  if (configuration instanceof Response) return configuration;
  return Response.json(authorizationServerMetadata(configuration), { headers: NO_STORE });
}

/** `GET /.well-known/oauth-protected-resource/api/mcp`(RFC 9728)。OAuthの設定だけに依存する。 */
export async function getProtectedResourceMetadata(): Promise<Response> {
  const configuration = enabledConfiguration();
  if (configuration instanceof Response) return configuration;
  return Response.json({
    resource: configuration.resource.href,
    authorization_servers: [configuration.issuer.origin],
    scopes_supported: [MCP_OAUTH_SCOPE],
    resource_name: 'long-term-memory',
  }, { headers: NO_STORE });
}

/**
 * `POST /oauth/register`(DCR)。public clientと、loopback又はClaudeコネクタのcallback 1つだけを登録する。未知のfieldは無視する。
 * `scope`は省略可能で指定時は`mcp:access`だけ、`application_type`は省略可能で指定時はcallbackの種類と一致する値(loopbackは`native`、Claudeコネクタは`web`)だけを受け付ける。
 * 応答の`scope`は常に`mcp:access`で、`application_type`は指定したときだけ返す。
 */
export async function postRegister(request: Request, deps: Pick<HttpDeps, 'oauth'>): Promise<Response> {
  const configuration = enabledConfiguration();
  if (configuration instanceof Response) return configuration;

  try {
    if (!hasContentType(request, 'application/json')) throw new OAuthProtocolError('invalid_request', 'JSON content type is required');
    const parsed = DcrClientRegistrationSchema.safeParse(await request.json());
    if (!parsed.success) throw new OAuthProtocolError('invalid_client_metadata', 'client metadata is invalid');
    const client = await deps.oauth().registerPublicClient(parsed.data, request);
    return Response.json({
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: client.grant_types,
      response_types: client.response_types,
      scope: MCP_OAUTH_SCOPE,
      ...(parsed.data.applicationType !== undefined ? { application_type: parsed.data.applicationType } : {}),
      token_endpoint_auth_method: client.token_endpoint_auth_method,
    }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return oauthErrorResponse(error);
  }
}

/**
 * `GET /oauth/authorize`。新しい認可要求か、sign-in後の`oauth_transaction`からの再開を受ける。
 * identity provider(`deps.oauth().identityProvider`)の認証主体がなければ、`MCP_PUBLIC_URL`の`/sign-in`へ戻す。
 */
export async function getAuthorize(request: Request, deps: OAuthDeps): Promise<Response> {
  const configuration = enabledConfiguration();
  if (configuration instanceof Response) return configuration;

  try {
    const service = deps.oauth();
    const existingTransaction = new URL(request.url).searchParams.get('oauth_transaction');
    let start: OAuthAuthorizationStart;
    if (existingTransaction !== null) {
      if (!TRANSACTION_PATTERN.test(existingTransaction) || cookieValue(request, TRANSACTION_COOKIE) !== existingTransaction) {
        throw new OAuthProtocolError('invalid_request', 'OAuth transaction is invalid');
      }
      const csrfToken = cookieValue(request, CSRF_COOKIE);
      if (!csrfToken) throw new OAuthProtocolError('invalid_request', 'OAuth transaction is invalid');
      start = await service.resumeAuthorization(existingTransaction, csrfToken);
    } else {
      start = await service.beginAuthorization(authorizationInput(request, configuration), request);
    }

    if (!await service.identityProvider.getPrincipal(request)) {
      const response = redirectToSignIn(configuration.issuer, start.transactionId);
      appendAuthorizationCookies(response, start, deps.secureCookies);
      return response;
    }
    const response = renderAuthorizationPage(start);
    appendAuthorizationCookies(response, start, deps.secureCookies);
    return response;
  } catch (error) {
    return oauthErrorResponse(error);
  }
}

/**
 * `POST /oauth/authorize`。同意画面のform(approve/deny)を受け、transactionに保存済みのcallbackへ302する。
 * formとcookieのtransaction・CSRF tokenの一致を確かめ、認証主体がなければcodeを発行せずsign-inへ戻す。
 */
export async function postAuthorize(request: Request, deps: OAuthDeps): Promise<Response> {
  const configuration = enabledConfiguration();
  if (configuration instanceof Response) return configuration;

  try {
    if (!hasContentType(request, 'application/x-www-form-urlencoded')) {
      throw new OAuthProtocolError('invalid_request', 'form-urlencoded content type is required');
    }
    const form = await request.formData();
    const transactionId = formValue(form, 'transaction_id');
    const csrfToken = formValue(form, 'csrf_token');
    const decision = formValue(form, 'decision');
    if (!transactionId || !csrfToken || !TRANSACTION_PATTERN.test(transactionId) || decision === null || !['approve', 'deny'].includes(decision)) {
      throw new OAuthProtocolError('invalid_request', 'authorization form is invalid');
    }
    if (cookieValue(request, TRANSACTION_COOKIE) !== transactionId || cookieValue(request, CSRF_COOKIE) !== csrfToken) {
      throw new OAuthProtocolError('invalid_request', 'authorization form is invalid');
    }
    const service = deps.oauth();
    const principal = await service.identityProvider.getPrincipal(request);
    if (!principal) return redirectToSignIn(configuration.issuer, transactionId);
    const approval = await service.approveAuthorization({
      transactionId, csrfToken, userId: principal.userId, approved: decision === 'approve',
    });
    const location = new URL(approval.redirectUri);
    if (approval.state !== null) location.searchParams.set('state', approval.state);
    if (approval.code) location.searchParams.set('code', approval.code);
    if (approval.error) location.searchParams.set('error', approval.error);
    const response = new Response(null, { status: 302, headers: { location: location.href } });
    clearAuthorizationCookies(response, deps.secureCookies);
    return response;
  } catch (error) {
    return oauthErrorResponse(error);
  }
}

/** `POST /oauth/token`。authorization code(PKCE S256)とrefresh token(rotation)を受ける。 */
export async function postToken(request: Request, deps: Pick<HttpDeps, 'oauth'>): Promise<Response> {
  const configuration = enabledConfiguration();
  if (configuration instanceof Response) return configuration;

  try {
    if (!hasContentType(request, 'application/x-www-form-urlencoded')) {
      throw new OAuthProtocolError('invalid_request', 'form-urlencoded content type is required');
    }
    const form = await request.formData();
    const grantType = formValue(form, 'grant_type');
    const clientId = formValue(form, 'client_id');
    if (!grantType || !clientId) throw new OAuthProtocolError('invalid_request', 'grant_type and client_id are required');
    const service = deps.oauth();
    const token = grantType === 'authorization_code'
      ? await service.exchangeAuthorizationCode({
        clientId,
        code: formValue(form, 'code') ?? '',
        redirectUri: formValue(form, 'redirect_uri') ?? '',
        codeVerifier: formValue(form, 'code_verifier') ?? '',
      }, request)
      : grantType === 'refresh_token'
        ? await service.refreshAccessToken({
          clientId,
          refreshToken: formValue(form, 'refresh_token') ?? '',
          resource: formValue(form, 'resource'),
        }, request)
        : (() => { throw new OAuthProtocolError('invalid_request', 'grant_type is not supported'); })();
    return Response.json({
      access_token: token.accessToken,
      token_type: 'Bearer',
      expires_in: token.expiresIn,
      refresh_token: token.refreshToken,
      scope: token.scope,
    }, { headers: NO_STORE });
  } catch (error) {
    return oauthErrorResponse(error);
  }
}

/** `POST /oauth/revoke`(RFC 7009)。未知のtokenも204を返し、存在を開示しない。 */
export async function postRevoke(request: Request, deps: Pick<HttpDeps, 'oauth'>): Promise<Response> {
  const configuration = enabledConfiguration();
  if (configuration instanceof Response) return configuration;

  try {
    if (!hasContentType(request, 'application/x-www-form-urlencoded')) {
      throw new OAuthProtocolError('invalid_request', 'form-urlencoded content type is required');
    }
    const form = await request.formData();
    const token = form.get('token');
    if (typeof token !== 'string' || token.length === 0) throw new OAuthProtocolError('invalid_request', 'token is required');
    await deps.oauth().revokeToken(token, request);
    return new Response(null, { status: 204, headers: NO_STORE });
  } catch (error) {
    return oauthErrorResponse(error);
  }
}
