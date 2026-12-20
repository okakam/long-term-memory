import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { TOOL_CATALOG } from './catalog';
import { errorCode, recordToolCallTo, type TelemetryKind, type TelemetryStoreLike, type ToolCallRecord } from './store-core';

export interface InstrumentContext {
  projectIdForInput?: (input: unknown) => string;
  sessionId?: string | null;
  userId?: string | null;
  maintenance?: boolean;
  /** 記録先。`record`を渡さないときに使う。どちらもなければ記録しない。 */
  telemetry?: TelemetryStoreLike;
  /** 渡されたら記録を待たずにここへ預ける(Workersの`ctx.waitUntil`)。省略時は記録を待ってから応答する。 */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface MeasuredResult {
  resultCount: number | null;
  resultChars: number;
}

type RecordToolCall = (event: ToolCallRecord) => Promise<void>;
type RegisterTool = (name: string, config: unknown, handler: (input: unknown, extra: unknown) => unknown) => unknown;

function resultText(value: unknown): string {
  if (!value || typeof value !== 'object' || !('content' in value)) return '';
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((item): item is { type: 'text'; text: string } => (
      typeof item === 'object' && item !== null
      && (item as { type?: unknown }).type === 'text'
      && typeof (item as { text?: unknown }).text === 'string'
    ))
    .map((item) => item.text)
    .join('');
}

function bestEffortResultCount(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (!value || typeof value !== 'object') return null;
  for (const key of ['nodes', 'memories', 'results', 'projects']) {
    const candidate = (value as Record<string, unknown>)[key];
    if (Array.isArray(candidate)) return candidate.length;
  }
  const text = resultText(value);
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return bestEffortResultCount(parsed);
  } catch {
    return null;
  }
}

export function measure(value: unknown): MeasuredResult {
  const text = resultText(value);
  return {
    resultCount: bestEffortResultCount(value),
    resultChars: [...text].length,
  };
}

function toolKind(name: string, fallback?: TelemetryKind): TelemetryKind {
  return TOOL_CATALOG.find((item) => item.tool === name)?.kind ?? fallback ?? 'meta';
}

function elapsedMs(start: number): number {
  return Math.max(0, Math.round(performance.now() - start));
}

/**
 * Log tool failures without input arguments. Only internal failures include the
 * error message, because user-facing failures can echo memory names.
 */
function logToolError(tool: string, error: unknown): void {
  const code = errorCode(error);
  const name = error instanceof Error ? error.name : typeof error;
  const message = code === 'internal' && error instanceof Error ? `: ${error.message.slice(0, 500)}` : '';
  console.error(`mcp tool error ${tool} [${code}] ${name}${message}`);
}

/**
 * Wrap McpServer.registerTool so every protocol tool invocation is measured.
 * The wrapper records only aggregate fields; input arguments and response bodies
 * are never passed to the recorder.
 */
export function instrumentRegistrar(
  server: McpServer,
  kind?: TelemetryKind,
  record?: RecordToolCall,
  ctx: InstrumentContext = {},
): () => void {
  // ctxのfieldはgetterでもよい(local-sessionではrequestごとに差し替わる)ので、記録のたびに読む。
  const submit = async (event: ToolCallRecord): Promise<void> => {
    const telemetry = ctx.telemetry;
    const pending = record ? record(event) : telemetry ? recordToolCallTo(telemetry, event) : Promise.resolve();
    if (ctx.waitUntil) ctx.waitUntil(pending);
    else await pending;
  };
  const original = server.registerTool.bind(server) as RegisterTool;
  const wrapped = ((name: string, config: unknown, handler: (input: unknown, extra: unknown) => unknown) => (
    original(
      name,
      config,
      async (input: unknown, extra: unknown) => {
        const started = performance.now();
        const projectId = name === 'list_projects'
          ? '__global__'
          : ctx.projectIdForInput?.(input) ?? '__global__';
        const userId = projectId === '__global__' ? ctx.userId ?? null : null;
        try {
          const value = await handler(input, extra);
          const measured = measure(value);
          await submit({
            projectId,
            sessionId: ctx.sessionId,
            userId,
            tool: name,
            kind: toolKind(name, kind),
            ok: true,
            durationMs: elapsedMs(started),
            resultCount: measured.resultCount,
            resultChars: measured.resultChars,
            maintenance: ctx.maintenance ?? false,
          });
          return value;
        } catch (error) {
          logToolError(name, error);
          await submit({
            projectId,
            sessionId: ctx.sessionId,
            userId,
            tool: name,
            kind: toolKind(name, kind),
            ok: false,
            durationMs: elapsedMs(started),
            resultCount: null,
            resultChars: 0,
            maintenance: ctx.maintenance ?? false,
            error,
          });
          throw error;
        }
      },
    )
  )) as RegisterTool;
  server.registerTool = wrapped as typeof server.registerTool;
  return () => {
    server.registerTool = original as typeof server.registerTool;
  };
}
