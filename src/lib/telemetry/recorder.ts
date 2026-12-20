import { recordConnectTo, recordToolCallTo, type ConnectEvent, type TelemetryStoreLike, type ToolCallRecord } from './store-core';
import { defaultTelemetryStore } from './store';

export { errorCode, resetRecorderState, telemetryEnabled } from './store-core';

/** storeを省略したときは既定のtelemetry storeへ記録する(Cloud Run用)。 */
export async function recordToolCall(event: ToolCallRecord, store: TelemetryStoreLike = defaultTelemetryStore): Promise<void> {
  return recordToolCallTo(store, event);
}

export async function recordConnect(event: ConnectEvent, store: TelemetryStoreLike = defaultTelemetryStore): Promise<void> {
  return recordConnectTo(store, event);
}
