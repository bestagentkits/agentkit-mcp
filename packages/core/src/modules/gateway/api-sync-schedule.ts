import { createSyncStore } from '../../apivault/sync/sync-store.js';
import { logFailure } from '../../observability/log-line.js';
import { ensureSchema } from '../../store/sql.js';
import type { ModuleServices } from '../module.js';
import { checkSource } from './api-sync-service.js';
import type { GatewayContext } from './context.js';
import { affordableUnits, type RunBudget, type RunCost } from './run-budget.js';
import { schedulerPrincipal } from './scheduled-refresh.js';
import { storedHostContext } from './service-access.js';
import { SERVICE_TENANT_REFRESH_IDLE_MS } from './service-tenants.js';

/**
 * The scheduled sync checks (ADR 0045), run by the maintenance only with `API_VAULT_SYNC_ENABLED`
 * and `GATEWAY_MONITORING_ENABLED` (periodic checks are part of connection monitoring, ADR 0031).
 * Due sources across owners are checked oldest first, each only while the run budget affords its
 * worst case; the rest stay due for the next run. A check never writes a collection: a changed
 * document becomes a proposal (with its dependency impact) and nothing else.
 */

/** The schema check and the selection of due sources: one bounded read. */
export const SYNC_STEP_COST: RunCost = { queries: 2, fetches: 0 };
/**
 * One source at its worst case (a changed document with a breaking change whose proposal is stored):
 * the connection, its operations and environments, its version head, the catalog and profile reads
 * of the impact, and one batch of the source update, the proposal sweep, supersede and insert and the
 * audit record (statements counted one by one); a DNS lookup and the GET. Pinned by a test.
 */
export const SYNC_SOURCE_COST: RunCost = { queries: 12, fetches: 2 };
/**
 * Sources one Workers Free run checks at most. Its 45 queries rarely leave room for one after the
 * other steps, so on Workers Free the step is usually deferred: periodic checks need the paid budget
 * (or Node), and on-demand checks work everywhere.
 */
export const SCHEDULED_SYNC_LIMIT = 1;
/** Sources one paid (or unbounded) run checks at most. */
export const SCHEDULED_SYNC_PAID_LIMIT = 20;

export interface SyncRunResult {
  checked: number;
  changed: number;
  unchanged: number;
  errors: number;
}

/**
 * Check due sources within the budget. Returns null when not even one source fits (the caller lists
 * the step as deferred); a source whose check throws is logged by name and counted as an error.
 */
export async function runScheduledSync(
  load: (services: ModuleServices) => Promise<GatewayContext>,
  services: ModuleServices,
  budget: RunBudget,
  now: number,
  paid: boolean,
): Promise<SyncRunResult | null> {
  const db = services.db;
  if (!db) return { checked: 0, changed: 0, unchanged: 0, errors: 0 };
  const affordable = affordableUnits(
    budget,
    SYNC_STEP_COST,
    SYNC_SOURCE_COST,
    paid ? SCHEDULED_SYNC_PAID_LIMIT : SCHEDULED_SYNC_LIMIT,
  );
  if (affordable === 0) return null;
  budget.charge(SYNC_STEP_COST);
  await ensureSchema(db);
  const ctx = await load(services);
  const due = await createSyncStore(ctx.db, ctx.now).dueSources(now, affordable, now - SERVICE_TENANT_REFRESH_IDLE_MS);
  const result: SyncRunResult = { checked: 0, changed: 0, unchanged: 0, errors: 0 };
  for (const { source, agentHosts } of due) {
    budget.charge(SYNC_SOURCE_COST);
    try {
      const outcome = await checkSource(storedHostContext(ctx, agentHosts), source, {
        principal: schedulerPrincipal(source.owner),
        auditAlways: false,
      });
      result.checked++;
      if (outcome.status === 'changed') result.changed++;
      else if (outcome.status === 'error') result.errors++;
      else result.unchanged++;
    } catch (error) {
      logFailure('gateway.scheduled', 'api_sync_check_failed', error);
      result.errors++;
    }
  }
  return result;
}
