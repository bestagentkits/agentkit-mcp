import { CHAIN_KINDS, type ChainKind, HISTORY_OUTCOMES, type HistoryOutcome } from '../apivault/history.js';
import type { SqlDatabase, SqlValue } from '../store/sql.js';
import {
  type ApiChainView,
  type ApiLatencyQuery,
  type ApiLatencyView,
  DEFAULT_LATENCY_GROUPS,
  type LatencyStats,
  MAX_CHAIN_CALLS,
  MAX_ERROR_CODES,
  MAX_LATENCY_ROWS,
  PERCENTILE_MIN_SAMPLES,
} from './api-vault-views.js';
import { DIAGNOSTICS_SCHEMA } from './envelope.js';
import { resolveWindow } from './query-service.js';

/**
 * API Vault latency, error and call-chain views (ADR 0046), computed on read from the REST call
 * history. Visibility follows ADR 0039: a person sees every call of their own collections (a
 * workspace member's call is kept in the owner's history, with the member's subject), and their own
 * calls of collections shared with them, never another member's. Each view is a bounded number of
 * indexed queries (at most three for latency, four for a chain); nothing here writes, contacts an
 * upstream or reads a payload.
 */

/** The columns a view reads: ids, labels, counts and durations. */
const COLUMNS = `id, owner, at, connection_id, operation, environment, route, outcome, reason, error_code, status,
  duration_ms, outcome_unknown, invocation_id, span_id, parent_span_id, chain_kind, chain_id, approval_id, replay_of,
  workspace_id, caller_subject`;

interface ViewRow {
  id: string;
  owner: string;
  at: number;
  connection_id: string;
  operation: string;
  environment: string | null;
  route: string | null;
  outcome: string;
  reason: string | null;
  error_code: string | null;
  status: number | null;
  duration_ms: number | null;
  outcome_unknown: number;
  invocation_id: string | null;
  span_id: string | null;
  parent_span_id: string | null;
  chain_kind: string | null;
  chain_id: string | null;
  approval_id: string | null;
  replay_of: string | null;
  workspace_id: string | null;
  caller_subject: string | null;
}

export interface ApiVaultViewOptions {
  db: SqlDatabase;
  now: () => number;
  /** Whether local traces are stored, so a chain view can say whether its trace can be read. */
  localTraces: boolean;
}

export interface ApiVaultViews {
  latency(subject: string, input: ApiLatencyQuery): Promise<ApiLatencyView>;
  /** Null when the caller has no call and no stored trace with this id. */
  chain(subject: string, traceId: string): Promise<ApiChainView | null>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const route = (value: string | null): 'cloud' | 'device' | null =>
  value === 'cloud' || value === 'device' ? value : null;
const outcomeOf = (value: string): HistoryOutcome =>
  (HISTORY_OUTCOMES as readonly string[]).includes(value) ? (value as HistoryOutcome) : 'error';

/** The code a row failed or was refused with: its error code, else its refusal reason. */
function codeOf(row: ViewRow): string | null {
  if (row.outcome === 'success') return null;
  return row.error_code ?? row.reason ?? row.outcome;
}

/** Nearest-rank percentile of ascending `sorted`; null below the sample floor. */
function percentile(sorted: readonly number[], p: number, floor: number): number | null {
  if (sorted.length < floor || sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[rank - 1] ?? null;
}

/** Counts, error rate, latency percentiles and error codes of a set of calls. */
function statsOf(rows: readonly ViewRow[]): LatencyStats {
  const outcomes = { success: 0, error: 0, denied: 0, approval_required: 0 };
  const codes = new Map<string, number>();
  const durations: number[] = [];
  let unknown = 0;
  for (const row of rows) {
    const outcome = outcomeOf(row.outcome);
    outcomes[outcome] += 1;
    if (row.outcome_unknown === 1) unknown += 1;
    const code = codeOf(row);
    if (code !== null) codes.set(code, (codes.get(code) ?? 0) + 1);
    // Latency is the time of calls that ran; a refusal's or a held call's duration is not one.
    if ((outcome === 'success' || outcome === 'error') && typeof row.duration_ms === 'number') {
      durations.push(row.duration_ms);
    }
  }
  durations.sort((a, b) => a - b);
  const ran = outcomes.success + outcomes.error;
  return {
    calls: rows.length,
    outcomes,
    outcomeUnknown: unknown,
    errorRate: ran === 0 ? null : Math.round((outcomes.error / ran) * 10_000) / 10_000,
    latencyMs: {
      samples: durations.length,
      p50: percentile(durations, 0.5, PERCENTILE_MIN_SAMPLES.p50),
      p95: percentile(durations, 0.95, PERCENTILE_MIN_SAMPLES.p95),
      p99: percentile(durations, 0.99, PERCENTILE_MIN_SAMPLES.p99),
      max: durations.at(-1) ?? null,
    },
    errorCodes: [...codes]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_ERROR_CODES)
      .map(([code, count]) => ({ code, count })),
  };
}

/** The owner's REST collection names by id: one query, the owner's own rows only. */
async function collectionNames(db: SqlDatabase, owner: string): Promise<Map<string, string>> {
  const { results } = await db
    .prepare("SELECT id, name FROM upstream_connections WHERE owner = ? AND kind = 'rest'")
    .bind(owner)
    .all<{ id: string; name: string }>();
  return new Map(results.map((row) => [row.id, row.name]));
}

function chainOf(row: ViewRow): { kind: ChainKind; id: string } | null {
  const kind = CHAIN_KINDS.find((entry) => entry === row.chain_kind);
  return kind && row.chain_id ? { kind, id: row.chain_id } : null;
}

export function createApiVaultViews(options: ApiVaultViewOptions): ApiVaultViews {
  const { db } = options;

  async function rowsOf(sql: string, params: SqlValue[], limit: number): Promise<{ rows: ViewRow[]; more: boolean }> {
    const { results } = await db
      .prepare(`${sql} LIMIT ?`)
      .bind(...params, limit + 1)
      .all<ViewRow>();
    return { rows: results.slice(0, limit), more: results.length > limit };
  }

  return {
    async latency(subject, input) {
      const window = resolveWindow(input, options.now());
      const scope = input.scope ?? 'all';
      const groupBy = input.groupBy ?? 'operation';
      const filters: string[] = [];
      const params: SqlValue[] = [];
      if (input.operation !== undefined) {
        filters.push('operation = ?');
        params.push(input.operation);
      }
      if (input.environment !== undefined) {
        filters.push('environment = ?');
        params.push(input.environment);
      }
      if (input.route !== undefined) {
        filters.push('route = ?');
        params.push(input.route);
      }
      const extra = filters.map((clause) => ` AND ${clause}`).join('');
      const rows: ViewRow[] = [];
      let partial = false;
      if (scope !== 'calls') {
        const connection = input.connectionId === undefined ? '' : ' AND connection_id = ?';
        const read = await rowsOf(
          `SELECT ${COLUMNS} FROM api_call_history WHERE owner = ? AND at >= ? AND at < ?${connection}${extra}
            ORDER BY at DESC`,
          [
            subject,
            window.since,
            window.until,
            ...(input.connectionId === undefined ? [] : [input.connectionId]),
            ...params,
          ],
          MAX_LATENCY_ROWS,
        );
        rows.push(...read.rows);
        partial ||= read.more;
      }
      // A connection id names one of the caller's own collections, so it never selects shared calls.
      // Both scopes share one row budget: the shared read gets what the owned read left (with none
      // left it still learns whether any shared call was cut, for `partial`).
      if (scope !== 'collections' && input.connectionId === undefined) {
        const read = await rowsOf(
          `SELECT ${COLUMNS} FROM api_call_history
            WHERE caller_subject = ? AND at >= ? AND at < ? AND owner <> ?${extra} ORDER BY at DESC`,
          [subject, window.since, window.until, subject, ...params],
          MAX_LATENCY_ROWS - rows.length,
        );
        rows.push(...read.rows);
        partial ||= read.more;
      }
      const names = rows.some((row) => row.owner === subject) ? await collectionNames(db, subject) : new Map();
      const groups = new Map<string, { key: ApiLatencyView['groups'][number]['key']; rows: ViewRow[] }>();
      for (const row of rows) {
        const own = row.owner === subject;
        const key = {
          collection: own && groupBy !== 'route' ? (names.get(row.connection_id) ?? null) : null,
          connectionId: own && groupBy !== 'route' ? row.connection_id : null,
          operation: groupBy === 'operation' ? row.operation : null,
          environment: groupBy === 'environment' ? row.environment : null,
          route: groupBy === 'route' ? route(row.route) : null,
          workspaceId: !own && groupBy !== 'route' ? row.workspace_id : null,
        };
        const id = JSON.stringify(key);
        const group = groups.get(id) ?? { key, rows: [] as ViewRow[] };
        group.rows.push(row);
        groups.set(id, group);
      }
      const limit = input.limit ?? DEFAULT_LATENCY_GROUPS;
      const ordered = [...groups.values()].sort(
        (a, b) => b.rows.length - a.rows.length || JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)),
      );
      return {
        schema: DIAGNOSTICS_SCHEMA,
        window: { since: iso(window.since), until: iso(window.until) },
        groupBy,
        scope,
        source: 'api_call_history',
        totals: statsOf(rows),
        groups: ordered.slice(0, limit).map((group) => ({ key: group.key, ...statsOf(group.rows) })),
        moreGroups: ordered.length > limit,
        scanned: rows.length,
        partial,
      };
    },

    async chain(subject, traceId) {
      // A chain is one caller's: a caller may send any inbound `traceparent`, so a trace id alone
      // does not tie calls together. The caller's own calls (of their own collections, and of
      // collections shared with them) form the chain when there are any; otherwise, in their own
      // collections, the calls of the member who made the earliest call under this id. A member's
      // call under the owner's trace id therefore never joins the owner's chain, nor another member's.
      const shared = await rowsOf(
        `SELECT ${COLUMNS} FROM api_call_history WHERE caller_subject = ? AND trace_id = ? AND owner <> ?
          ORDER BY at, id`,
        [subject, traceId, subject],
        MAX_CHAIN_CALLS,
      );
      const own = await rowsOf(
        shared.rows.length > 0
          ? `SELECT ${COLUMNS} FROM api_call_history WHERE owner = ? AND trace_id = ? AND caller_subject IS NULL
              ORDER BY at, id`
          : `SELECT ${COLUMNS} FROM api_call_history WHERE owner = ? AND trace_id = ?
              AND COALESCE(caller_subject, '') = COALESCE((SELECT caller_subject FROM api_call_history
                WHERE owner = ? AND trace_id = ? ORDER BY caller_subject IS NOT NULL, at, id LIMIT 1), '')
              ORDER BY at, id`,
        shared.rows.length > 0 ? [subject, traceId] : [subject, traceId, subject, traceId],
        MAX_CHAIN_CALLS,
      );
      const stored = options.localTraces
        ? (await db
            .prepare('SELECT 1 AS found FROM trace_summaries WHERE owner = ? AND trace_id = ? LIMIT 1')
            .bind(subject, traceId)
            .first<{ found: number }>()) !== null
        : false;
      const rows = [...own.rows, ...shared.rows]
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
        .slice(0, MAX_CHAIN_CALLS);
      if (rows.length === 0 && !stored) return null;
      const names = own.rows.length > 0 ? await collectionNames(db, subject) : new Map<string, string>();
      const chains = new Map<string, ApiChainView['chains'][number]>();
      for (const row of rows) {
        const chain = chainOf(row);
        if (!chain) continue;
        const key = `${chain.kind}/${chain.id}`;
        const entry = chains.get(key) ?? { ...chain, spanId: row.parent_span_id, calls: 0 };
        entry.calls += 1;
        chains.set(key, entry);
      }
      return {
        schema: DIAGNOSTICS_SCHEMA,
        traceId,
        calls: rows.map((row) => {
          const mine = row.owner === subject;
          return {
            historyId: mine ? row.id : null,
            at: iso(row.at),
            collection: mine ? (names.get(row.connection_id) ?? null) : null,
            connectionId: mine ? row.connection_id : null,
            operation: row.operation,
            environment: row.environment,
            route: route(row.route),
            outcome: outcomeOf(row.outcome),
            errorCode: codeOf(row),
            status: row.status,
            durationMs: row.duration_ms,
            outcomeUnknown: row.outcome_unknown === 1,
            invocationId: row.invocation_id,
            spanId: row.span_id,
            parentSpanId: row.parent_span_id,
            chain: chainOf(row),
            approvalId: mine ? row.approval_id : null,
            replayOf: mine ? row.replay_of : null,
            workspaceId: row.workspace_id,
            caller: mine ? row.caller_subject : null,
          };
        }),
        chains: [...chains.values()],
        summary: statsOf(rows),
        truncated: own.more || shared.more || own.rows.length + shared.rows.length > MAX_CHAIN_CALLS,
        localTrace: {
          stored,
          path: stored ? `/api/v1/observability/traces/${traceId}` : null,
          tool: 'observability_get_trace',
        },
      };
    },
  };
}
