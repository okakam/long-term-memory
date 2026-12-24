import { TelemetryStore } from '@/lib/telemetry/store-core';

import { defineTelemetryStoreContract } from '../../contracts/telemetry-store.contract';

defineTelemetryStoreContract('in-memory', async () => new TelemetryStore());
