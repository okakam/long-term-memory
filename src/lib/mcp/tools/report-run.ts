import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { curatorCopyEvent, curatorRunEvent, REPORT_RUN_TOOL, type CuratorJob } from '@/lib/telemetry/curator-runs';
import { recordToolCallTo } from '@/lib/telemetry/store-core';

import type { ToolContext } from '../context';
import { ReportRunInput } from '../schemas';
import { json } from './util';

/** 専用registryだけに登録する。jobはregistryで決まり、呼び出し側には選ばせない。 */
export function registerReportRunTool(server: McpServer, ctx: ToolContext, job: CuratorJob): void {
  server.registerTool(REPORT_RUN_TOOL, {
    description: 'Report whether this curator run succeeded. Only the flags and the change count are stored.',
    inputSchema: ReportRunInput,
  }, async ({ up_to_date, ...report }) => {
    const events = [curatorRunEvent({ job, ...report })];
    if (up_to_date !== undefined) events.push(curatorCopyEvent(up_to_date));
    const pending = Promise.all(events.map((event) => recordToolCallTo(ctx.telemetry, event)));
    if (ctx.waitUntil) ctx.waitUntil(pending);
    else await pending;
    return json({ recorded: true });
  });
}
