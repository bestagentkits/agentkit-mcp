import type { SqlDatabase } from '../../store/sql.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { type Finding, fingerprintOf, type SourceResult } from './attention-signals.js';

/**
 * The `api_error_rate` and `api_latency` source of the Attention Inbox (ADR 0046, with
 * `API_VAULT_ENABLED`): threshold rules over the owner's REST call history of the last hour,
 * evaluated when the inbox or the health snapshot is read, never on the scheduled path, so they add
 * no scheduler and no work while nobody looks. One indexed, bounded query per evaluation. A finding
 * names the collection, gateway-written counts and durations, and the trace id of its latest failed
 * call, so the incident leads to that call chain; never an argument, an answer or an upstream error.
 */

/** The window the rules look back over. */
export const API_ALERT_WINDOW_MS = 60 * 60_000;
/** Fewest calls that ran (success and error) before an error rate is judged. */
export const API_ALERT_MIN_CALLS = 10;
/** Fewest timed calls before a P95 is judged (the P95 floor of the latency view). */
export const API_ALERT_MIN_LATENCY_SAMPLES = 20;
/** Most history rows one evaluation reads; past it the newest rows decide. */
export const API_ALERT_MAX_ROWS = 5_000;
/** Default thresholds: 20% of calls failing, or a P95 of 5 seconds. */
export const API_ERROR_RATE_ALERT_PERCENT = 20;
export const API_LATENCY_ALERT_MS = 5_000;

export interface ApiAlertThresholds {
  apiErrorRatePercent: number;
  apiLatencyP95Ms: number;
}

interface AlertRow {
  connection_id: string;
  outcome: string;
  duration_ms: number | null;
  error_code: string | null;
  trace_id: string | null;
}

interface Tally {
  ran: number;
  errors: number;
  durations: number[];
  codes: Map<string, number>;
  /** Trace id of the newest failed call (rows are read newest first). */
  failedTrace: string | null;
}

const route = (id: string) => `/api/v1/observability/api-vault/latency?connectionId=${encodeURIComponent(id)}`;

function topCode(codes: Map<string, number>): string | null {
  let best: [string, number] | null = null;
  for (const entry of codes) if (best === null || entry[1] > best[1]) best = entry;
  return best?.[0] ?? null;
}

function p95(sorted: readonly number[]): number {
  return sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)] ?? 0;
}

/**
 * Read the source for one owner. Off (`enabled` false), it is disabled, so its incidents close as
 * such. Without the connection list, or when the read fails, it is unknown: nothing is raised or
 * recovered. Only the owner's enabled REST collections are judged; a member's calls of an owner's
 * shared collection count in the owner's history (ADR 0039), never in the member's inbox.
 *
 * A rule is judged only over its sample floor. Below it the collection's fingerprint is unobserved,
 * so an open incident neither recovers nor is raised while too few calls ran to tell (calls that all
 * still fail must not look recovered). A collection with no call in the window is observed as clean,
 * unless the read hit its row cap: then the newest rows of busier collections may have crowded its
 * calls out, so every collection below the floor of the slice read is unobserved.
 */
export async function apiVaultSource(
  db: SqlDatabase,
  enabled: boolean,
  owner: string,
  connections: readonly UpstreamConnection[] | null,
  now: number,
  thresholds: ApiAlertThresholds,
): Promise<SourceResult> {
  if (!enabled) return { state: 'disabled', findings: [] };
  if (connections === null) return { state: 'unknown', findings: [] };
  const collections = connections.filter((connection) => connection.kind === 'rest' && connection.enabled);
  if (collections.length === 0) return { state: 'observed', findings: [] };
  let rows: AlertRow[];
  try {
    const { results } = await db
      .prepare(
        `SELECT connection_id, outcome, duration_ms, error_code, trace_id FROM api_call_history
          WHERE owner = ? AND at >= ? ORDER BY at DESC LIMIT ?`,
      )
      .bind(owner, now - API_ALERT_WINDOW_MS, API_ALERT_MAX_ROWS)
      .all<AlertRow>();
    rows = results;
  } catch {
    return { state: 'unknown', findings: [] };
  }
  const tallies = new Map<string, Tally>();
  for (const row of rows) {
    if (row.outcome !== 'success' && row.outcome !== 'error') continue;
    const tally: Tally = tallies.get(row.connection_id) ?? {
      ran: 0,
      errors: 0,
      durations: [],
      codes: new Map<string, number>(),
      failedTrace: null,
    };
    tally.ran += 1;
    if (typeof row.duration_ms === 'number') tally.durations.push(row.duration_ms);
    if (row.outcome === 'error') {
      tally.errors += 1;
      const code = row.error_code ?? 'error';
      tally.codes.set(code, (tally.codes.get(code) ?? 0) + 1);
      tally.failedTrace ??= row.trace_id;
    }
    tallies.set(row.connection_id, tally);
  }
  const partial = rows.length >= API_ALERT_MAX_ROWS;
  const windowMinutes = API_ALERT_WINDOW_MS / 60_000;
  const findings: Finding[] = [];
  const unobserved: string[] = [];
  /** Whether a rule with `samples` behind it and the given floor cannot be judged this time. */
  const unjudged = (samples: number, floor: number) => samples < floor && (samples > 0 || partial);
  for (const connection of collections) {
    const tally = tallies.get(connection.id);
    const ran = tally?.ran ?? 0;
    const timed = tally?.durations.length ?? 0;
    const fingerprint = (rule: 'api_error_rate' | 'api_latency') =>
      fingerprintOf({ rule, resourceType: 'connection', resourceId: connection.id });
    if (unjudged(ran, API_ALERT_MIN_CALLS)) unobserved.push(fingerprint('api_error_rate'));
    if (unjudged(timed, API_ALERT_MIN_LATENCY_SAMPLES)) unobserved.push(fingerprint('api_latency'));
    if (!tally) continue;
    const base = {
      resourceType: 'connection' as const,
      resourceId: connection.id,
      resourceName: connection.name,
      related: (record: { correlation: { connectionId: string | null } }) =>
        record.correlation.connectionId === connection.id,
      logSearch: { connectionId: connection.id, action: 'gateway.tool.invoke' },
    };
    const step = (what: string) => ({
      description: `${what} with GET ${route(connection.id)}, then follow the latest failed call with GET /api/v1/observability/api-vault/chains/{traceId}`,
      method: 'GET' as const,
      path: route(connection.id),
      tool: 'observability_get_api_latency',
    });
    const rate = tally.ran === 0 ? 0 : tally.errors / tally.ran;
    // Integer comparison: `rate * 100` rounds 29/100 below 29.
    if (tally.ran >= API_ALERT_MIN_CALLS && tally.errors * 100 >= thresholds.apiErrorRatePercent * tally.ran) {
      const percent = Math.round(rate * 1000) / 10;
      findings.push({
        ...base,
        rule: 'api_error_rate',
        severity: rate >= 0.5 ? 'error' : 'warning',
        title: `${percent}% of calls to ${connection.name} failed in the last hour`,
        summary: `${tally.errors} of ${tally.ran} calls that ran failed (threshold ${thresholds.apiErrorRatePercent}%). Nothing is retried or changed for you.`,
        facts: {
          windowMinutes,
          ran: tally.ran,
          errors: tally.errors,
          errorRatePercent: percent,
          thresholdPercent: thresholds.apiErrorRatePercent,
          topErrorCode: topCode(tally.codes),
          latestFailedTraceId: tally.failedTrace,
          partial,
        },
        samples: tally.ran,
        nextStep: step('Read the error codes and latency of this collection'),
      });
    }
    if (tally.durations.length >= API_ALERT_MIN_LATENCY_SAMPLES) {
      const sorted = [...tally.durations].sort((a, b) => a - b);
      const value = p95(sorted);
      if (value >= thresholds.apiLatencyP95Ms) {
        findings.push({
          ...base,
          rule: 'api_latency',
          severity: 'warning',
          title: `Calls to ${connection.name} are slow: P95 ${value} ms in the last hour`,
          summary: `The P95 of ${sorted.length} calls that ran is ${value} ms (threshold ${thresholds.apiLatencyP95Ms} ms), measured by the gateway around each call.`,
          facts: {
            windowMinutes,
            samples: sorted.length,
            p95Ms: value,
            thresholdMs: thresholds.apiLatencyP95Ms,
            latestFailedTraceId: tally.failedTrace,
            partial,
          },
          samples: sorted.length,
          nextStep: step('Compare the latency per operation, environment and route'),
        });
      }
    }
  }
  return { state: 'observed', findings, unobserved };
}
