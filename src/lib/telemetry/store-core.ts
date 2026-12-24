// Workers-safe: telemetryの型、process内のin-memory store、storeを引数に取る記録関数。
// Cloud Runの既定store(Firestore/in-memoryの選択)は`store.ts`、既定storeへ記録する層は`recorder.ts`。

export type TelemetryKind = 'read' | 'write' | 'meta';
export type TelemetryEventName = 'tool_call' | 'connect';
export type TelemetryErrorCode = 'not_found' | 'conflict' | 'validation' | 'internal';

export interface TelemetryRow {
  id: number;
  ts: string;
  event: TelemetryEventName;
  project_id: string;
  session_id: string | null;
  /** Firebase UID. Set only on events without a project; absent on older documents. */
  user_id?: string | null;
  tool: string | null;
  kind: TelemetryKind | null;
  ok: number;
  error_code: TelemetryErrorCode | null;
  duration_ms: number;
  result_count: number | null;
  result_chars: number | null;
  maintenance: number;
}

export interface ToolCallEvent {
  ts?: string;
  projectId: string;
  sessionId?: string | null;
  userId?: string | null;
  tool: string;
  kind: TelemetryKind;
  ok: boolean;
  errorCode?: TelemetryErrorCode | null;
  durationMs: number;
  resultCount?: number | null;
  resultChars?: number | null;
  maintenance?: boolean;
}

export interface ConnectEvent {
  ts?: string;
  projectId: string;
  sessionId: string;
  userId?: string | null;
}

export interface TelemetryStoreLike {
  recordToolCall(event: ToolCallEvent): void | Promise<void>;
  recordConnect(event: ConnectEvent): void | Promise<void>;
  rows(options?: { from?: Date; to?: Date; projectId?: string }): TelemetryRow[] | Promise<TelemetryRow[]>;
  close(): void | Promise<void>;
}

/** Dashboardの最長期間(365日)を覆う保存期間。期限切れの行はFirestoreのTTL、WorkerではCronが消す。 */
export const TELEMETRY_RETENTION_DAYS = 400;
/** 書き込みの上限時間。これを超えた書き込みは打ち切り、MCP呼び出しを待たせない。 */
export const TELEMETRY_WRITE_TIMEOUT_MS = 2_000;

/** storeが保存するfield(`id`はstoreが採番する)。本文・tool inputを持たない。 */
export type TelemetryFields = Omit<TelemetryRow, 'id'>;

export function toolCallFields(event: ToolCallEvent): TelemetryFields {
  return {
    ts: event.ts ?? new Date().toISOString(), event: 'tool_call',
    project_id: event.projectId, session_id: event.sessionId ?? null, user_id: event.userId ?? null, tool: event.tool, kind: event.kind,
    ok: event.ok ? 1 : 0, error_code: event.errorCode ?? null,
    duration_ms: Math.max(0, Math.floor(event.durationMs)), result_count: event.resultCount ?? null,
    result_chars: event.resultChars ?? null, maintenance: event.maintenance ? 1 : 0,
  };
}

export function connectFields(event: ConnectEvent): TelemetryFields {
  return {
    ts: event.ts ?? new Date().toISOString(), event: 'connect',
    project_id: event.projectId, session_id: event.sessionId, user_id: event.userId ?? null, tool: null, kind: null,
    ok: 1, error_code: null, duration_ms: 0, result_count: null, result_chars: null, maintenance: 0,
  };
}

/** `ts`の`TELEMETRY_RETENTION_DAYS`日後。 */
export function telemetryExpiresAt(ts: string): Date {
  return new Date(Date.parse(ts) + TELEMETRY_RETENTION_DAYS * 86_400_000);
}

/** `promise`が`timeoutMs`以内に終わらなければ`timed out`で失敗させる。元の処理は止まらない。 */
export async function withTelemetryTimeout<T>(promise: Promise<T>, timeoutMs = TELEMETRY_WRITE_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Process-local telemetry for local development and tests. Cloud mode uses FirestoreTelemetryStore. */
export class TelemetryStore implements TelemetryStoreLike {
  private readonly events: TelemetryRow[] = [];
  private nextId = 1;

  static open(...unused: unknown[]): TelemetryStore {
    void unused;
    return new TelemetryStore();
  }

  static openDefault(): TelemetryStore {
    return new TelemetryStore();
  }

  recordToolCall(event: ToolCallEvent): void {
    this.events.push({ id: this.nextId++, ...toolCallFields(event) });
  }

  recordConnect(event: ConnectEvent): void {
    this.events.push({ id: this.nextId++, ...connectFields(event) });
  }

  rows(options: { from?: Date; to?: Date; projectId?: string } = {}): TelemetryRow[] {
    return this.events.filter((row) => (
      (!options.from || row.ts >= options.from.toISOString())
      && (!options.to || row.ts < options.to.toISOString())
      && (!options.projectId || row.project_id === options.projectId)
    )).map((row) => ({ ...row }));
  }

  close(): void {
    this.events.length = 0;
  }
}

/** 記録側が渡すtool call。`error`は`errorCode`へ変換し、messageは保存しない。 */
export type ToolCallRecord = Omit<ToolCallEvent, 'sessionId' | 'errorCode'> & {
  sessionId?: string | null;
  error?: unknown;
  errorCode?: TelemetryErrorCode | null;
};

/**
 * 書き込みに失敗したstore。停止はstore instanceごとに効く。Cloud Runは既定storeが1つなので、
 * 1回の失敗でprocess内の記録が止まる(従来どおり)。Workerはrequestごとにstoreを作るので、
 * D1の一時的な障害で止まるのはそのrequestの記録だけになる。
 */
let brokenStores = new WeakSet<TelemetryStoreLike>();

/** opt-out(`LTM_TELEMETRY=0`)でなく、`store`を渡したときはそのstoreが停止していなければtrue。 */
export function telemetryEnabled(store?: TelemetryStoreLike): boolean {
  return process.env.LTM_TELEMETRY !== '0' && !(store && brokenStores.has(store));
}

function disableTelemetry(store: TelemetryStoreLike, error: unknown): void {
  if (brokenStores.has(store)) return;
  brokenStores.add(store);
  const reason = error instanceof Error ? `: ${error.message.slice(0, 200)}` : '';
  console.warn(`telemetry disabled after storage failure${reason}`);
}

export function resetRecorderState(): void {
  brokenStores = new WeakSet();
}

export function errorCode(error: unknown): TelemetryErrorCode {
  const name = error instanceof Error ? error.name.toLowerCase() : '';
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (name.includes('notfound') || name.includes('not_found') || message.includes('not found')) return 'not_found';
  if (name.includes('conflict') || message.includes('already exists')) return 'conflict';
  if (name.includes('zod') || name.includes('validation') || message.includes('invalid') || message.includes('slug')) return 'validation';
  return 'internal';
}

/** storeへtool callを記録する。opt-outなら何もせず、storeの失敗はMCP応答へ伝えずにそのstoreへの記録を止める。 */
export async function recordToolCallTo(store: TelemetryStoreLike, event: ToolCallRecord): Promise<void> {
  if (!telemetryEnabled(store)) return;
  try {
    const { error, ...fields } = event;
    await store.recordToolCall({
      ...fields,
      sessionId: event.sessionId ?? null,
      errorCode: event.errorCode ?? (error ? errorCode(error) : null),
    });
  } catch (error) {
    disableTelemetry(store, error);
  }
}

/** storeへconnectを記録する。失敗の扱いは`recordToolCallTo`と同じ。 */
export async function recordConnectTo(store: TelemetryStoreLike, event: ConnectEvent): Promise<void> {
  if (!telemetryEnabled(store)) return;
  try {
    await store.recordConnect(event);
  } catch (error) {
    disableTelemetry(store, error);
  }
}
