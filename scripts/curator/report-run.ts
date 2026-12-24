import { callMcpTool, type McpClientOptions } from './mcp-client';

/** 実行の成否をserverへ報告する。報告の失敗(未対応の古いserverを含む)では実行結果を変えない。 */
export async function reportRun(client: McpClientOptions, report: { dry_run: boolean; ok: boolean; changes: number }): Promise<void> {
  try {
    await callMcpTool(client, 'report_run', report);
  } catch {
    console.error('curator run status was not reported');
  }
}
