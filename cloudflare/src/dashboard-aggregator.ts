import { DurableObject } from 'cloudflare:workers';

import { loadDashboard, type AuthorizedDashboardScope, type DashboardData } from '@/lib/telemetry/dashboard';

import type { Env } from './env';
import { D1Sql } from './storage/d1-sql';
import { D1TelemetryStore } from './storage/d1-telemetry-store';

/**
 * Dashboardの集計だけを行うDurable Object。利用者ごとに1つ(`idFromName(userId)`)。
 * 数千行の集計はWorkerのCPU上限(Free planで10 ms)に収まらないため、上限の大きいDOで行う。
 * D1の`telemetry_events`を読むだけで、何も保存しない。
 * 認可はWorkerのhandler(`viewDashboard`)が済ませ、DOは受け取った`scope`を信頼する(`projectIds`と`userId`の省略は型で拒否する)。
 */
export class DashboardAggregator extends DurableObject<Env> {
  load(scope: AuthorizedDashboardScope): Promise<DashboardData> {
    const telemetry = new D1TelemetryStore(new D1Sql(this.env.DB));
    return loadDashboard((range) => telemetry.rows(range), scope);
  }
}
