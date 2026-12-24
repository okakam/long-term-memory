import {
  connectFields,
  telemetryExpiresAt,
  toolCallFields,
  withTelemetryTimeout,
  TELEMETRY_WRITE_TIMEOUT_MS,
  type ConnectEvent,
  type TelemetryFields,
  type TelemetryRow,
  type TelemetryStoreLike,
  type ToolCallEvent,
} from '@/lib/telemetry/store-core';

import type { D1Sql } from './d1-sql';

const ROW_COLUMNS = 'id, ts, event, project_id, session_id, user_id, tool, kind, ok, error_code, duration_ms, result_count, result_chars, maintenance';
const INSERT_SQL = 'INSERT INTO telemetry_events (ts, event, project_id, session_id, user_id, tool, kind, ok, error_code, duration_ms, ' +
  'result_count, result_chars, maintenance, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

/**
 * D1の`telemetry_events`へ集計fieldだけを書くtelemetry store。1 eventは1文のINSERTで、`expires_at`はtsの400日後。
 * 失敗・`writeTimeoutMs`超過はrejectし、`recordToolCallTo`等がMCP応答へ伝えずにこのinstanceの記録を止める。
 * Workerはrequestごとにinstanceを作るので、D1の一時的な障害で止まるのはそのrequestの記録だけになる。
 */
export class D1TelemetryStore implements TelemetryStoreLike {
  private readonly writeTimeoutMs: number;

  constructor(private readonly sql: D1Sql, options: { writeTimeoutMs?: number } = {}) {
    this.writeTimeoutMs = options.writeTimeoutMs ?? TELEMETRY_WRITE_TIMEOUT_MS;
  }

  async recordToolCall(event: ToolCallEvent): Promise<void> {
    await this.insert(toolCallFields(event));
  }

  async recordConnect(event: ConnectEvent): Promise<void> {
    await this.insert(connectFields(event));
  }

  async rows(options: { from?: Date; to?: Date; projectId?: string } = {}): Promise<TelemetryRow[]> {
    const where: string[] = [];
    const args: string[] = [];
    if (options.from) { where.push('ts >= ?'); args.push(options.from.toISOString()); }
    if (options.to) { where.push('ts < ?'); args.push(options.to.toISOString()); }
    if (options.projectId) { where.push('project_id = ?'); args.push(options.projectId); }
    const filter = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
    return this.sql.query<TelemetryRow>(`SELECT ${ROW_COLUMNS} FROM telemetry_events${filter} ORDER BY ts, id`, args);
  }

  close(): void {}

  private async insert(fields: TelemetryFields): Promise<void> {
    // 本文・tool inputが紛れても保存しないよう、列は明示したfieldだけを渡す。
    const write = this.sql.exec(INSERT_SQL, [
      fields.ts, fields.event, fields.project_id, fields.session_id, fields.user_id ?? null, fields.tool, fields.kind, fields.ok,
      fields.error_code, fields.duration_ms, fields.result_count, fields.result_chars, fields.maintenance,
      telemetryExpiresAt(fields.ts).toISOString(),
    ]);
    await withTelemetryTimeout(write, this.writeTimeoutMs);
  }
}
