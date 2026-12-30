// `POST /api/mcp`のtest用の依存。Workerの`mcpDeps`(`cloudflare/src/routes/mcp.ts`)と同じ`handleMcpPost`へ渡す。
import { AuthStore } from '@/lib/auth/sql-store';
import { handleMcpPost, type McpDeps } from '@/lib/mcp/session-core';
import type { CloudMemoryService } from '@/lib/memory/cloud-service';
import type { MemoryServicePort } from '@/lib/memory/port';
import type { FirestoreMetadataStore } from '@/lib/storage/firestore-metadata';
import { TelemetryStore } from '@/lib/telemetry/store-core';

import { FailOnceGateway, FakeFirestore } from '../contracts/fakes';
import { openMemoryService } from '../contracts/memory-fixture';
import { openAuthDb } from './auth-db';
import { openLocalDb } from './local-index';

export interface McpTestDeps {
  deps: McpDeps;
  /** `deps.svc`の既定。`overrides.svc`を渡したtestでは使わない。 */
  service: CloudMemoryService;
  metadata: FirestoreMetadataStore;
  authStore: AuthStore;
  telemetry: TelemetryStore;
  close(): void;
}

/** 実物の記憶service・認証DB・process内のtelemetryをつないだ依存。`oauth`の既定は`null`。 */
export async function createMcpTestDeps(overrides: Partial<McpDeps> = {}): Promise<McpTestDeps> {
  const index = openLocalDb();
  const authIndex = openAuthDb();
  const authStore = new AuthStore(authIndex);
  const telemetry = new TelemetryStore();
  const { service, metadata } = await openMemoryService({
    newIndex: async () => index,
    newGateway: () => new FailOnceGateway(new FakeFirestore()),
  }, []);
  return {
    deps: {
      svc: service,
      authStore,
      oauth: null,
      telemetry,
      fetchSource: async () => { throw new Error('fetchSource must not be called'); },
      ...overrides,
    },
    service,
    metadata,
    authStore,
    telemetry,
    close() {
      index.close();
      authIndex.close();
    },
  };
}

/** 一部のmethodだけを持つ記憶service。呼ばれたことや引数を調べるtestで使う。 */
export function stubService(methods: Record<string, unknown>): MemoryServicePort {
  return methods as unknown as MemoryServicePort;
}

export function mcpRequest(message: object, headers: Record<string, string> = {}): Request {
  return new Request('https://example.test/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(message),
  });
}

export async function callTool(
  deps: McpDeps,
  name: string,
  args: object,
  headers: Record<string, string> = {},
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON-RPCの応答。形はtestごとに調べる。
): Promise<{ status: number; body: any }> {
  const response = await handleMcpPost(
    mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, headers),
    deps,
  );
  return { status: response.status, body: await response.json() };
}
