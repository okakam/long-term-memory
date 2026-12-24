import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema, type AnySchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';

// Workers-safe: `tools/list`のJSON Schema変換をisolate(process)単位でcacheする。
// statelessの`POST /api/mcp`はrequestごとに`McpServer`を作るので、SDK既定のhandlerでは
// requestごとに全toolのzod→JSON Schema変換をやり直す(Workersの初回CPU時間の主な要因、設計書5.2)。
// zodのinput schemaは`schemas.ts`のmodule定数をそのまま`registerTool`へ渡しているので、
// そのobjectをkeyに変換結果を保持し、requestをまたいで再利用する。

type JsonSchema = Tool['inputSchema'];

/** SDK(`server/mcp.js`)の`EMPTY_OBJECT_JSON_SCHEMA`と同じ値。 */
const EMPTY_OBJECT_JSON_SCHEMA: JsonSchema = Object.freeze({ type: 'object' as const, properties: Object.freeze({}) });

const caches = { input: new WeakMap<object, JsonSchema>(), output: new WeakMap<object, JsonSchema>() };

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * SDKの`tools/list` handlerと同じ変換(`normalizeObjectSchema`→`toJsonSchemaCompat`)。結果は共有するのでfreezeする。
 * raw shapeを渡したtoolは、SDKがregistrationごとに新しいobjectへ包むため、cacheが効かない(結果は同じ)。
 */
function jsonSchemaFor(schema: AnySchema, io: 'input' | 'output'): JsonSchema | undefined {
  const cache = caches[io];
  const cached = cache.get(schema);
  if (cached) return cached;
  const object = normalizeObjectSchema(schema);
  if (!object) return undefined;
  const converted = deepFreeze(toJsonSchemaCompat(object, { strictUnions: true, pipeStrategy: io }) as JsonSchema);
  cache.set(schema, converted);
  return converted;
}

function toolDefinition(name: string, tool: RegisteredTool): Tool {
  const definition: Tool = {
    name,
    title: tool.title,
    description: tool.description,
    inputSchema: (tool.inputSchema && jsonSchemaFor(tool.inputSchema, 'input')) || EMPTY_OBJECT_JSON_SCHEMA,
    annotations: tool.annotations,
    execution: tool.execution,
    _meta: tool._meta,
  };
  const outputSchema = tool.outputSchema && jsonSchemaFor(tool.outputSchema, 'output');
  if (outputSchema) definition.outputSchema = outputSchema as NonNullable<Tool['outputSchema']>;
  return definition;
}

type RegisterTool = (name: string, config: unknown, handler: unknown) => RegisteredTool;

/**
 * `server`の`tools/list`を、JSON Schemaの変換結果をcacheするhandlerへ置き換える。toolを登録する前に呼ぶ。
 * 一覧はSDK既定のhandlerと同じ(登録順、`enabled`のtoolだけ)。登録後のrenameと`remove()`は追跡しない(このserverでは使わない)。
 */
export function cacheToolList(server: McpServer): void {
  const tools = new Map<string, RegisteredTool>();
  const original = server.registerTool.bind(server) as RegisterTool;
  let installed = false;
  server.registerTool = ((name: string, config: unknown, handler: unknown) => {
    const tool = original(name, config, handler);
    tools.set(name, tool);
    if (!installed) {
      // SDKは最初の`registerTool`で既定のhandlerを置くので、その後で上書きする。
      installed = true;
      server.server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [...tools].filter(([, item]) => item.enabled).map(([toolName, item]) => toolDefinition(toolName, item)),
      }));
    }
    return tool;
  }) as typeof server.registerTool;
}
