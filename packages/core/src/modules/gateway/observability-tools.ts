import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { rateLimitKey } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import {
  sealedAuditCursorCodecs,
  sealedCursorCodec,
  sealedTraceCursorCodec,
  sealedUsageCursorCodec,
} from '../../observability/cursor.js';
import {
  createObservabilityService,
  ObservabilityQueryError,
  type ObservabilityService,
} from '../../observability/query-service.js';
import { createTraceQueryService, type TraceQueryService } from '../../observability/trace-query.js';
import { TraceId, TracePage, TraceSearchQuery, TraceView } from '../../observability/trace-views.js';
import { createUsageService, type UsageService } from '../../observability/usage-query.js';
import {
  TelemetryControls,
  UsageDictionaryView,
  UsageExport,
  UsageExportQuery,
  UsageQuery,
  UsageReport,
  UsageToolPage,
  UsageToolsQuery,
} from '../../observability/usage-views.js';
import {
  AuditPage,
  AuditSearchQuery,
  ErrorGroupList,
  ErrorsQuery,
  InvocationView,
  LogEnvelope,
  LogPage,
  LogSearchQuery,
  ObservabilityOverview,
  RecordId,
  TelemetryStatus,
  WindowQuery,
} from '../../observability/views.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { auditRateLimited, type RateLimitRefusal, rateLimitedToolResult } from './rate-limit.js';

/** The MCP tools of the observability surface; each has a REST twin under `/api/v1/observability`. */
export const OBSERVABILITY_TOOL_NAMES = [
  'observability_get_overview',
  'observability_list_errors',
  'observability_search_logs',
  'observability_search_audit',
  'observability_get_log',
  'observability_get_invocation',
  'observability_get_telemetry_status',
  'observability_search_traces',
  'observability_get_trace',
  'observability_get_usage',
  'observability_list_usage_tools',
  'observability_export_usage',
  'observability_get_usage_dictionary',
  'observability_get_telemetry_controls',
] as const;

/** The audit action a refused observability query is recorded under (first refusal per window). */
export const OBSERVABILITY_AUDIT_ACTION = 'gateway.observability.query';

/** The audit and diagnostics retention windows of this gateway, in days. */
export interface RetentionWindows {
  auditRetentionDays: number;
  diagnosticRetentionDays: number;
}

/** The observability service over this gateway's database, keyring (cursors) and configuration. */
export function observabilityFor(ctx: GatewayContext, retention: RetentionWindows): ObservabilityService {
  return createObservabilityService({
    db: ctx.db,
    now: ctx.now,
    cursors: sealedCursorCodec(ctx.vault),
    auditCursors: sealedAuditCursorCodecs(ctx.vault),
    retentionDays: retention.auditRetentionDays,
    diagnosticRetentionDays: retention.diagnosticRetentionDays,
    telemetry: ctx.config.otlp,
    eventsEnabled: ctx.config.mcpEventsEnabled,
    ...(ctx.traceStore ? { localTraces: ctx.traceStore } : {}),
    ...(ctx.telemetry ? { exporter: ctx.telemetry } : {}),
  });
}

/** The Trace Explorer over this gateway's stored traces, with cursors sealed by its keyring. */
export function tracesFor(ctx: GatewayContext): TraceQueryService {
  return createTraceQueryService({ db: ctx.db, now: ctx.now, cursors: sealedTraceCursorCodec(ctx.vault) });
}

/** Usage analytics of the caller, computed on read from this gateway's own records of that owner. */
export function usageFor(ctx: GatewayContext, retention: RetentionWindows): UsageService {
  const status = observabilityFor(ctx, retention);
  return createUsageService({
    db: ctx.db,
    now: ctx.now,
    cursors: sealedUsageCursorCodec(ctx.vault),
    retentionDays: retention.auditRetentionDays,
    diagnosticRetentionDays: retention.diagnosticRetentionDays,
    eventsEnabled: ctx.config.mcpEventsEnabled,
    localTraces: ctx.traceStore !== undefined,
    telemetryStatus: () => status.telemetryStatus(),
  });
}

/**
 * Charge one query to the owner's `observability_query` limit; the refusal (audited once per window)
 * or null when the query may run.
 */
export async function consumeObservabilityQuery(
  ctx: GatewayContext,
  principal: Principal,
): Promise<RateLimitRefusal | null> {
  const decision = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'observability_query');
  if (decision.ok) return null;
  await auditRateLimited(ctx.audit, principal, OBSERVABILITY_AUDIT_ACTION, decision);
  return decision;
}

const REMEDIATION: Record<ObservabilityQueryError['code'], string> = {
  invalid_request: 'Fix the named argument and repeat the call.',
  invalid_cursor:
    'Repeat the search without cursor or after, or with the nextCursor or pollCursor of the previous answer and the same filters.',
  not_found: 'Find record ids with observability_search_logs or observability_list_errors.',
};

const TRACE_NOT_FOUND =
  'Find stored traces with observability_search_traces. Traces are sampled and capped, so a request may not have been stored.';

/**
 * Observability tools; the caller already holds `observability:read`. Every answer covers only the
 * caller's own records (its token subject), the same rows the REST routes return. Read-only: nothing
 * here contacts an upstream or changes state beyond the query's rate limit counter.
 */
export function registerObservabilityTools(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  retention: RetentionWindows,
): void {
  const owner = principal.subject;
  const run = (
    query: (service: ObservabilityService, traces: TraceQueryService, usage: UsageService) => Promise<CallToolResult>,
  ) =>
    guarded(async () => {
      const ctx = await load();
      const limited = await consumeObservabilityQuery(ctx, principal);
      if (limited) return rateLimitedToolResult(limited);
      try {
        return await query(observabilityFor(ctx, retention), tracesFor(ctx), usageFor(ctx, retention));
      } catch (error) {
        if (error instanceof ObservabilityQueryError) {
          return toolError(error.code, error.message, REMEDIATION[error.code]);
        }
        throw error;
      }
    });
  const notFound = (what: string) => toolError('not_found', `No ${what} with this id`, REMEDIATION.not_found);

  server.registerTool(
    'observability_get_overview',
    {
      title: 'Diagnostics overview',
      description:
        'Summarize your gateway activity over a window (default the last 24 hours, at most 7 days): audit outcomes, ' +
        'connection health, pending approvals, failed jobs, MCP Events deliveries, the latest errors and the telemetry ' +
        'exporter status. Start an investigation here, then use observability_list_errors.',
      inputSchema: WindowQuery,
      outputSchema: ObservabilityOverview,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (service) => jsonResult(await service.overview(owner, input))),
  );

  server.registerTool(
    'observability_list_errors',
    {
      title: 'List error groups',
      description:
        'Group your failed and refused gateway operations in a window by action and error code, most frequent first, ' +
        'each with its latest record id. Read a record with observability_get_log.',
      inputSchema: ErrorsQuery,
      outputSchema: ErrorGroupList,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (service) => jsonResult(await service.errors(owner, input))),
  );

  server.registerTool(
    'observability_search_logs',
    {
      title: 'Search diagnostic records',
      description:
        'Search your audit records (newest first) in a window of at most 7 days by action, outcome, target or ' +
        'connection. Page with nextCursor. Records carry ids and codes, never arguments, results or credentials.',
      inputSchema: LogSearchQuery,
      outputSchema: LogPage,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (service) => jsonResult(await service.searchLogs(owner, input))),
  );

  server.registerTool(
    'observability_search_audit',
    {
      title: 'Audit Explorer',
      description:
        'Search your audit records (newest first) in a window of at most 7 days by action, outcome, severity, error ' +
        'code, client, actor, connection or tool, and page with nextCursor. To follow new records, pass the ' +
        'pollCursor of an answer as after and wait pollIntervalSeconds between polls; each poll returns only newer ' +
        'records, oldest first, and may repeat a few (deduplicate by id). Polling delivers a record committed within ' +
        '5 seconds of its timestamp; one committed later, or stamped by a clock more than 5 seconds behind, can be ' +
        'missed, so search a window to reconcile. Records carry ids and codes, never arguments, results or credentials.',
      inputSchema: AuditSearchQuery,
      outputSchema: AuditPage,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (service) => jsonResult(await service.searchAudit(owner, input))),
  );

  server.registerTool(
    'observability_get_log',
    {
      title: 'Read a diagnostic record',
      description:
        'Read one of your audit records by id, with its correlation ids (invocation, connection, approval, job, trace).',
      inputSchema: z.object({ id: RecordId.describe('Record id from a search or error group') }).strict(),
      outputSchema: LogEnvelope,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ id }) =>
      run(async (service) => {
        const record = await service.getLog(owner, id);
        return record ? jsonResult({ schema: record.schema, record }) : notFound('record');
      }),
  );

  server.registerTool(
    'observability_get_invocation',
    {
      title: 'Trace one tool invocation',
      description:
        'Read every record of one of your tool invocations (the invocationId on its records), the records linked to it ' +
        'through an approval it requested or used, and whether its trace was exported.',
      inputSchema: z.object({ invocationId: RecordId.describe('correlation.invocationId of a record') }).strict(),
      outputSchema: InvocationView,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ invocationId }) =>
      run(async (service) => {
        const view = await service.getInvocation(owner, invocationId);
        return view ? jsonResult(view) : notFound('invocation');
      }),
  );

  server.registerTool(
    'observability_get_telemetry_status',
    {
      title: 'Telemetry exporter status',
      description:
        'Report whether traces and metrics are exported to an OTLP collector (its host only) and the sampling rule. ' +
        'Local diagnostics work whether or not an exporter is configured.',
      inputSchema: z.object({}).strict(),
      outputSchema: TelemetryStatus,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () => run(async (service) => jsonResult(service.telemetryStatus())),
  );

  server.registerTool(
    'observability_search_traces',
    {
      title: 'Trace Explorer',
      description:
        'List your stored request traces (newest first) in a window of at most 7 days, by trace id, root span id, ' +
        'invocation, connection, error or minimum duration, and page with nextCursor. Each item splits the request ' +
        'time into upstream, approval wait and gateway overhead. Storage is sampled and capped: errors first, then ' +
        'refusals and slow requests, then about 10% of the rest, kept 7 days; see sampling in the answer. Read one ' +
        'trace as a waterfall with observability_get_trace.',
      inputSchema: TraceSearchQuery,
      outputSchema: TracePage,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (_service, traces) => jsonResult(await traces.searchTraces(owner, input))),
  );

  server.registerTool(
    'observability_get_trace',
    {
      title: 'Read a trace waterfall',
      description:
        'Read one of your stored traces by trace id as a waterfall: your requests in it, every stored span with its ' +
        'depth, offset, duration, status, scrubbed attributes and retry links, your audit records of its invocations, ' +
        'and the invocation and connection ids its log lines carry. Spans of other users never appear, whatever trace ' +
        'id a caller sent.',
      inputSchema: z.object({ traceId: TraceId }).strict(),
      outputSchema: TraceView,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ traceId }) =>
      run(async (_service, traces) => {
        const view = await traces.getTrace(owner, traceId);
        return view ? jsonResult(view) : toolError('not_found', 'No stored trace with this id', TRACE_NOT_FOUND);
      }),
  );
  server.registerTool(
    'observability_get_usage',
    {
      title: 'Usage report',
      description:
        'Report your own gateway usage over a window (default the last 7 days, at most 31): tool call attempts, ' +
        'executions, successes, tool errors, failures, refusals and approvals (meta and direct), upstream time ' +
        'percentiles when enough calls support them, error codes, top tools with an other bucket, daily counts, jobs, ' +
        'MCP Events deliveries, artifact bytes and sampled request counts. Every figure states its unit, source, ' +
        'freshness and coverage; a figure the gateway does not record is null, never 0, and cost stays unknown. Pass ' +
        'compare: previous to compare with the window before. Measures are defined by observability_get_usage_dictionary.',
      inputSchema: UsageQuery,
      outputSchema: UsageReport,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (_service, _traces, usage) => jsonResult(await usage.report(owner, input))),
  );

  server.registerTool(
    'observability_list_usage_tools',
    {
      title: 'Usage by tool',
      description:
        'List your tool call counts by connection and tool in a window of at most 31 days, most attempted first, ' +
        'optionally for one connection or only meta or direct calls, and page with nextCursor (at most 200 tools).',
      inputSchema: UsageToolsQuery,
      outputSchema: UsageToolPage,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (_service, _traces, usage) => jsonResult(await usage.tools(owner, input))),
  );

  server.registerTool(
    'observability_export_usage',
    {
      title: 'Export a usage report',
      description:
        'Export your usage report as sanitized CSV or JSON text (aggregates only: no records, arguments, results, ' +
        'credentials or other users). Save content under filename.',
      inputSchema: UsageExportQuery,
      outputSchema: UsageExport,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (_service, _traces, usage) => jsonResult(await usage.exportReport(owner, input))),
  );

  server.registerTool(
    'observability_get_usage_dictionary',
    {
      title: 'Usage data dictionary',
      description:
        'Read the versioned usage data dictionary: every measure with its unit, denominator, source record and ' +
        'caveats, the event catalog it is derived from, and what is never read.',
      inputSchema: z.object({}).strict(),
      outputSchema: UsageDictionaryView,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () => run(async (_service, _traces, usage) => jsonResult(usage.dictionary())),
  );

  server.registerTool(
    'observability_get_telemetry_controls',
    {
      title: 'Telemetry controls',
      description:
        'Show the three telemetry controls in one view: local diagnostics and audit (always on) with their retention ' +
        'and quotas, the operator-configured OTLP export per signal, and product analytics, which is off and absent. ' +
        'Settings are operator environment only; nothing here changes them.',
      inputSchema: z.object({}).strict(),
      outputSchema: TelemetryControls,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () => run(async (_service, _traces, usage) => jsonResult(usage.controls())),
  );
}
