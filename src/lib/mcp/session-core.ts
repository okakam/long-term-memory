import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { randomUUID } from 'node:crypto';
import { LATEST_PROTOCOL_VERSION, type JSONRPCMessage, type RequestId } from '@modelcontextprotocol/sdk/types.js';

import { authRequired } from '@/lib/auth/config';
import type { AuthStoreLike } from '@/lib/auth/sql-store';
import { requireAutomationCredential, type AutomationCredential } from '@/lib/maintenance/auth';
import type { FetchSource } from '@/lib/maintenance/service-core';
import type { MemoryServicePort } from '@/lib/memory/port';
import { getOAuthConfiguration } from '@/lib/oauth/config';
import { oauthInsufficientScopeResponse, oauthUnauthorizedResponse } from '@/lib/oauth/http';
import { OAuthProtocolError, type OAuthServiceCore } from '@/lib/oauth/service-core';
import { recordConnectTo, type TelemetryStoreLike } from '@/lib/telemetry/store-core';

import { grantsSharedWrite } from './auth';
import { createProjectAccessGuard, extractMaintenanceToken, type ToolContext } from './context';
import { resolveMcpPrincipal, type McpPrincipal } from './principal-core';
import { createMcpServer } from './server';

// Workers-safe: `POST /api/mcp`の本体。依存はすべて`McpDeps`で受け取る。
// Cloud Runの既定配線とlocal-session modeのsession cacheは`transport.ts`・`session.ts`。

export class McpRequestTimeoutError extends Error {
  constructor() {
    super('timeout waiting for MCP response');
    this.name = 'McpRequestTimeoutError';
  }
}

export interface McpSession {
  readonly server: ReturnType<typeof createMcpServer>;
  readonly clientTransport: InMemoryTransport;
  send(message: JSONRPCMessage, timeoutMs?: number): Promise<JSONRPCMessage | undefined>;
  acceptInitialize(message: JSONRPCMessage, timeoutMs?: number): Promise<JSONRPCMessage | undefined>;
  initialize(timeoutMs?: number): Promise<void>;
  runWithContext<T>(ctx: ToolContext, operation: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

type Resolver = { resolve: (message: JSONRPCMessage) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

function requestKey(id: RequestId): string {
  return `${typeof id}:${String(id)}`;
}

function messageId(message: JSONRPCMessage): RequestId | undefined {
  if (!('id' in message) || message.id === undefined || message.id === null) return undefined;
  return message.id;
}

let syntheticId = 0;

/**
 * `onTimeout`はrequestがtimeoutしたsessionを閉じる前に呼ぶ(local-session modeのcacheから外すため)。
 */
export async function createMcpSession(ctx: ToolContext, onTimeout?: (session: McpSession) => void): Promise<McpSession> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const sessionContext: ToolContext = { ...ctx };
  const server = createMcpServer(sessionContext);
  const pending = new Map<string, Resolver>();
  let initialization: Promise<void> | null = null;
  let closed = false;
  let contextQueue: Promise<void> = Promise.resolve();

  clientTransport.onmessage = (message) => {
    const id = messageId(message);
    if (id === undefined) return;
    const resolver = pending.get(requestKey(id));
    if (!resolver) return;
    pending.delete(requestKey(id));
    clearTimeout(resolver.timer);
    resolver.resolve(message);
  };
  clientTransport.onerror = (error) => {
    for (const [key, resolver] of pending) {
      pending.delete(key);
      clearTimeout(resolver.timer);
      resolver.reject(error);
    }
  };

  await server.connect(serverTransport);
  await clientTransport.start();

  const session: McpSession = {
    server,
    clientTransport,
    send: async (message, timeoutMs = 30_000) => {
      if (closed) throw new Error('MCP session is closed');
      const id = messageId(message);
      if (id === undefined) {
        await clientTransport.send(message);
        return undefined;
      }
      const key = requestKey(id);
      const response = new Promise<JSONRPCMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(key);
          reject(new McpRequestTimeoutError());
        }, Math.max(0, timeoutMs));
        pending.set(key, { resolve, reject, timer });
      });
      try {
        await clientTransport.send(message);
      } catch (error) {
        const resolver = pending.get(key);
        if (resolver) {
          pending.delete(key);
          clearTimeout(resolver.timer);
          resolver.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
      return response;
    },
    acceptInitialize: async (message, timeoutMs = 30_000) => {
      if (initialization) return session.send(message, timeoutMs);
      const responsePromise = session.send(message, timeoutMs).then(async (response) => {
        const pending = recordConnectTo(sessionContext.telemetry, {
          projectId: '__global__',
          sessionId: sessionContext.sessionId ?? randomUUID(),
          userId: sessionContext.principal?.userId ?? null,
        });
        if (sessionContext.waitUntil) sessionContext.waitUntil(pending);
        else await pending;
        return response;
      });
      initialization = responsePromise.then(() => undefined).catch((error) => {
        initialization = null;
        throw error;
      });
      return responsePromise;
    },
    initialize: async (timeoutMs = 30_000) => {
      if (initialization) return initialization;
      const id = `__ltm_init__${++syntheticId}`;
      initialization = (async () => {
        await session.send({
          jsonrpc: '2.0',
          id,
          method: 'initialize',
          params: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'long-term-memory-bridge', version: '0.1.0' },
          },
        }, timeoutMs);
        await session.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
      })().catch((error) => {
        initialization = null;
        throw error;
      });
      return initialization;
    },
    runWithContext: async (requestContext, operation) => {
      const previous = contextQueue;
      let release!: () => void;
      contextQueue = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        if (closed) throw new Error('MCP session is closed');
        Object.assign(sessionContext, requestContext);
        return await operation();
      } catch (error) {
        if (error instanceof McpRequestTimeoutError) {
          onTimeout?.(session);
          await session.close().catch(() => undefined);
        }
        throw error;
      } finally {
        release();
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      for (const [key, resolver] of pending) {
        pending.delete(key);
        clearTimeout(resolver.timer);
        resolver.reject(new Error('MCP session is closed'));
      }
      await server.close();
    },
  };
  return session;
}

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Telemetry-only connection ID. initialize issues a new one and clients echo it, so
 * calls can be tied to their connection although each request gets its own server.
 */
function resolveSessionId(req: Request, message: JSONRPCMessage & { method: string }): string | undefined {
  if (message.method === 'initialize') return randomUUID();
  const sent = req.headers.get('mcp-session-id');
  return sent && SESSION_ID_PATTERN.test(sent) ? sent : undefined;
}

function jsonResponse(value: unknown, status = 200, request: Request | null = null, sessionId?: string): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  const responseSessionId = sessionId ?? request?.headers.get('mcp-session-id');
  if (responseSessionId) headers.set('mcp-session-id', responseSessionId);
  return new Response(JSON.stringify(value), { status, headers });
}

function badRequest(message: string): Response {
  return new Response(message, { status: 400 });
}

function errorResponse(id: string | number | null, code: number, message: string): Response {
  return jsonResponse({ jsonrpc: '2.0', id, error: { code, message } });
}

function authenticationErrorResponse(error: unknown, oauthEnabled: boolean, metadataUrl: URL): Response {
  if (error instanceof OAuthProtocolError && error.code === 'insufficient_scope') {
    return oauthInsufficientScopeResponse(metadataUrl, 'mcp:access');
  }
  const status = error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : 401;
  if (oauthEnabled && status === 401) return oauthUnauthorizedResponse(metadataUrl);
  return new Response(status === 403 ? 'project access denied' : 'authentication required', { status });
}

function isJsonRpcRequest(value: unknown): value is JSONRPCMessage & { method: string } {
  return typeof value === 'object' && value !== null && 'jsonrpc' in value && 'method' in value
    && (value as { jsonrpc?: unknown }).jsonrpc === '2.0'
    && typeof (value as { method?: unknown }).method === 'string';
}

function hasId(value: JSONRPCMessage): value is JSONRPCMessage & { id: string | number } {
  return 'id' in value && value.id !== undefined && value.id !== null;
}

async function dispatch(session: McpSession, message: JSONRPCMessage, timeoutMs: number): Promise<JSONRPCMessage | undefined> {
  if ('method' in message && message.method === 'initialize') {
    return session.acceptInitialize(message, timeoutMs);
  }
  await session.initialize(timeoutMs);
  return session.send(message, timeoutMs);
}

/** requestの認証で決まる、記憶serviceへの権限。 */
export interface McpServiceAccess {
  /** `__shared__`へ書けるか(curatorのPATと`LTM_MAINTENANCE_TOKEN`の組、又は認証なしmodeでのmaintenance token)。 */
  canWriteShared: boolean;
}

export interface McpDeps {
  /**
   * 記憶service。関数なら、認証と`canWriteShared`の判定を終えてから1回だけ呼ぶ
   * (Workerの`DoMemoryRouter`は`grantsSharedWrite`をconstructorで受け、DO側でも`__shared__`の書き込みを拒否する)。
   */
  svc: MemoryServicePort | ((access: McpServiceAccess) => MemoryServicePort);
  authStore: AuthStoreLike;
  /** OAuthが無効な配線ではnull。 */
  oauth: OAuthServiceCore | null;
  telemetry: TelemetryStoreLike;
  fetchSource: FetchSource;
  /**
   * Workersの`ctx.waitUntil`。渡されたらtelemetryの書き込みを待たずに応答する。
   * `ExecutionContext`から外して呼ぶので、`(p) => ctx.waitUntil(p)`のようにbind済みの関数を渡す。
   */
  waitUntil?(promise: Promise<unknown>): void;
}

export interface McpPostOptions {
  timeoutMs?: number;
  /**
   * 省略時はrequestごとにsessionを作って閉じる(stateless)。
   * 渡されたsessionは閉じない(Nodeのlocal-session mode)。
   */
  acquireSession?: (ctx: ToolContext) => Promise<McpSession>;
}

export async function handleMcpPost(req: Request, deps: McpDeps, options: McpPostOptions = {}): Promise<Response> {
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });

  if (new URL(req.url).searchParams.has('project_id')) {
    return badRequest('project_id query is no longer supported; pass project_id in tool arguments');
  }

  let message: unknown;
  try {
    message = await req.json();
  } catch {
    return badRequest('invalid JSON body');
  }
  if (!isJsonRpcRequest(message)) return badRequest('invalid JSON body');

  let oauthConfiguration: ReturnType<typeof getOAuthConfiguration>;
  try {
    oauthConfiguration = getOAuthConfiguration();
  } catch {
    return new Response('OAuth configuration is invalid', { status: 500, headers: { 'cache-control': 'no-store' } });
  }

  const maintenanceToken = extractMaintenanceToken(req);
  const operationMode = req.headers.get('x-ltm-operation-mode');
  let automationCredential: AutomationCredential | undefined;
  let principal: McpPrincipal | undefined;
  if (operationMode === 'maintenance') {
    try {
      automationCredential = await requireAutomationCredential(req);
    } catch {
      return new Response('authentication required', { status: 401 });
    }
  } else if (authRequired()) {
    try {
      principal = await resolveMcpPrincipal(req, { authStore: deps.authStore, oauth: deps.oauth });
    } catch (error) {
      return authenticationErrorResponse(error, oauthConfiguration.enabled, oauthConfiguration.metadataUrl);
    }
  }
  const canWriteShared = grantsSharedWrite(maintenanceToken)
    && !automationCredential
    && (!authRequired()
      || (principal?.credentialKind === 'pat' && principal.userId === process.env.LTM_CURATOR_USER_ID));
  if (operationMode === 'curation' && !canWriteShared) {
    return new Response('curator access required', { status: 403 });
  }
  const sessionId = resolveSessionId(req, message);
  const service = deps.svc;
  const ctx: ToolContext = {
    sessionId,
    svc: typeof service === 'function' ? service({ canWriteShared }) : service,
    authStore: deps.authStore,
    fetchSource: deps.fetchSource,
    telemetry: deps.telemetry,
    waitUntil: deps.waitUntil,
    canWriteShared,
    principal,
    automationCredential,
    operationMode: operationMode === 'maintenance' || operationMode === 'curation' ? operationMode : 'ordinary',
    maintenanceToken,
    requireProjectAccess: createProjectAccessGuard({ authStore: deps.authStore, principal, automationCredential, maintenanceToken }),
  };
  const stateless = !options.acquireSession;
  const timeoutMs = options.timeoutMs ?? 30_000;
  let session: McpSession;
  try {
    session = options.acquireSession ? await options.acquireSession(ctx) : await createMcpSession(ctx);
    const response = await session.runWithContext(ctx, () => dispatch(session, message as JSONRPCMessage, timeoutMs));
    if (!hasId(message as JSONRPCMessage)) {
      if (stateless) await session.close();
      return new Response(null, { status: 202 });
    }
    if (stateless) await session.close();
    return jsonResponse(response, 200, req, sessionId);
  } catch (error) {
    if (stateless && session!) await session.close().catch(() => undefined);
    if (error instanceof McpRequestTimeoutError) {
      const id = hasId(message as JSONRPCMessage) ? (message as { id: string | number }).id : null;
      return errorResponse(id, -32000, 'timeout waiting for MCP response');
    }
    throw error;
  }
}
