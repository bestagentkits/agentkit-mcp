import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { AuditWriteError } from '../../audit/audit.js';
import { rateLimitKey } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import {
  ApprovalCardEnvelope,
  ApprovalCardId,
  ApprovalCardPage,
  ApprovalCardQuery,
} from '../../observability/approval-views.js';
import {
  AttentionRulesPage,
  HealthSnapshot,
  IncidentEnvelope,
  IncidentId,
  IncidentPage,
  IncidentQuery,
} from '../../observability/attention-views.js';
import {
  sealedAuditCursorCodecs,
  sealedCursorCodec,
  sealedIncidentCursorCodec,
  sealedTraceCursorCodec,
  sealedUsageCursorCodec,
} from '../../observability/cursor.js';
import { DIAGNOSTICS_SCHEMA } from '../../observability/envelope.js';
import { productAnalyticsPreview, productAnalyticsState } from '../../observability/product-analytics.js';
import {
  createObservabilityService,
  ObservabilityQueryError,
  type ObservabilityService,
} from '../../observability/query-service.js';
import { summarizeRuns } from '../../observability/run-summary.js';
import { MAX_SERVICE_CLIENTS, RunSummary, RunsQuery } from '../../observability/run-views.js';
import { ShareEnvelope, ShareId, ShareListQuery, SharePage } from '../../observability/sharing-views.js';
import { createTraceQueryService, type TraceQueryService } from '../../observability/trace-query.js';
import {
  MAX_TRACES_PER_OWNER,
  TRACE_RETENTION_DAYS,
  TraceId,
  TracePage,
  type TraceSampling,
  TraceSearchQuery,
  TraceView,
  traceSamplingOf,
} from '../../observability/trace-views.js';
import { createUsageService, type UsageService, usageReportUnits } from '../../observability/usage-query.js';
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
import { stopOwner } from '../../policy/owner-stop.js';
import { isPersonOnConsole, visibleRuns } from '../../swarm/viewer.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { getApprovalCard, listApprovalCards } from './approval-cards.js';
import { type AttentionInbox, createAttentionInbox } from './attention-inbox.js';
import { listRuleSettings } from './attention-settings.js';
import type { GatewayContext } from './context.js';
import { listSharePage, readShare } from './diagnostic-share-reads.js';
import {
  DEFAULT_AUDIT_RETENTION_DAYS,
  DEFAULT_DIAGNOSTIC_RETENTION_DAYS,
  MAX_AUDIT_RETENTION_DAYS,
  MIN_AUDIT_RETENTION_DAYS,
} from './limits.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { auditRateLimited, type RateLimitRefusal, rateLimitedToolResult } from './rate-limit.js';
import { ownedClients } from './service-tenants.js';

/** The MCP tools of the observability surface; each has a REST twin under `/api/v1/observability`. */
export const OBSERVABILITY_TOOL_NAMES = [
  'observability_get_run_summary',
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
  'observability_get_health_snapshot',
  'observability_list_incidents',
  'observability_get_incident',
  'observability_list_attention_rules',
  'observability_list_shares',
  'observability_get_share',
  'observability_list_approvals',
  'observability_get_approval',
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
    traceSampling: traceSamplingOf(ctx.config),
  });
}

/**
 * What the caller's agents did, run by run, with the Swarm runs this caller may list and, for the person
 * on the console, the work of their service clients (ADR 0068).
 */
export function runSummaryFor(
  ctx: GatewayContext,
  retention: RetentionWindows,
  principal: Principal,
  input: RunsQuery,
): Promise<RunSummary> {
  const { config } = ctx;
  return summarizeRuns(
    {
      db: ctx.db,
      now: ctx.now,
      retentionDays: retention.auditRetentionDays,
      consoleUrl: config.consoleEnabled ? `${new URL(config.resourceUrl).origin}/console` : null,
      consoleClientId: config.consoleOAuthClientId,
    },
    {
      owner: principal.subject,
      stopOwner: stopOwner(principal),
      serviceClients: isPersonOnConsole(principal, config.consoleOAuthClientId)
        ? (since, until) => ownedClients(ctx.db, principal.subject, since, until, MAX_SERVICE_CLIENTS + 1)
        : null,
      swarm: config.swarmEnabled ? (visibleRuns(principal, config.consoleOAuthClientId) ?? 'hidden') : 'off',
    },
    input,
  );
}

/** The Trace Explorer over this gateway's stored traces, with cursors sealed by its keyring. */
export function tracesFor(ctx: GatewayContext): TraceQueryService {
  return createTraceQueryService({
    db: ctx.db,
    now: ctx.now,
    cursors: sealedTraceCursorCodec(ctx.vault),
    sampling: traceSamplingOf(ctx.config),
  });
}

/** Each local diagnostics retention and quota setting, with the value in force and its bounds. */
function diagnosticSettings(
  retention: RetentionWindows,
  sampling: TraceSampling,
): TelemetryControls['localDiagnostics']['settings'] {
  return [
    {
      name: 'AUDIT_RETENTION_DAYS',
      value: retention.auditRetentionDays,
      default: DEFAULT_AUDIT_RETENTION_DAYS,
      min: MIN_AUDIT_RETENTION_DAYS,
      max: MAX_AUDIT_RETENTION_DAYS,
    },
    {
      name: 'DIAGNOSTIC_RETENTION_DAYS',
      value: retention.diagnosticRetentionDays,
      default: Math.min(DEFAULT_DIAGNOSTIC_RETENTION_DAYS, retention.auditRetentionDays),
      min: MIN_AUDIT_RETENTION_DAYS,
      max: retention.auditRetentionDays,
    },
    {
      name: 'LOCAL_TRACE_RETENTION_DAYS',
      value: sampling.retentionDays,
      default: TRACE_RETENTION_DAYS,
      min: 1,
      max: TRACE_RETENTION_DAYS,
    },
    {
      name: 'LOCAL_TRACE_MAX_PER_OWNER',
      value: sampling.maxTracesPerOwner,
      default: MAX_TRACES_PER_OWNER,
      min: 1,
      max: MAX_TRACES_PER_OWNER,
    },
  ];
}

/** Usage analytics of the caller, computed on read from this gateway's own records of that owner. */
export function usageFor(ctx: GatewayContext, retention: RetentionWindows): UsageService {
  const status = observabilityFor(ctx, retention);
  const sampling = traceSamplingOf(ctx.config);
  return createUsageService({
    db: ctx.db,
    now: ctx.now,
    cursors: sealedUsageCursorCodec(ctx.vault),
    retentionDays: retention.auditRetentionDays,
    diagnosticRetentionDays: retention.diagnosticRetentionDays,
    eventsEnabled: ctx.config.mcpEventsEnabled,
    localTraces: ctx.traceStore !== undefined,
    traceRetentionDays: sampling.retentionDays,
    diagnosticSettings: diagnosticSettings(retention, sampling),
    rateCard: ctx.config.usageRateCard,
    productAnalytics: () => ({
      ...productAnalyticsState(ctx.config),
      preview: productAnalyticsPreview(ctx.config, ctx.now()),
    }),
    telemetryStatus: () => status.telemetryStatus(),
  });
}

/**
 * The health snapshot and Attention Inbox over this gateway's database, connections and exporter,
 * with inbox cursors sealed by its keyring.
 */
export function attentionFor(ctx: GatewayContext): AttentionInbox {
  return createAttentionInbox({
    db: ctx.db,
    now: ctx.now,
    connections: ctx.connections,
    cursors: sealedIncidentCursorCodec(ctx.vault),
    eventsEnabled: ctx.config.mcpEventsEnabled,
    artifacts: ctx.config.artifactsEnabled ? ctx.artifacts : undefined,
    exporter: ctx.telemetry,
    exporterConfigured: ctx.config.otlp !== undefined,
    localTraces: ctx.traceStore,
    outbox: ctx.outbox,
    monitoring: ctx.config.gatewayMonitoringEnabled ? { profiles: ctx.profiles } : undefined,
    apiVault: ctx.config.apiVaultEnabled,
  });
}

/**
 * Charge `units` (default one query) to the owner's `observability_query` limit; the refusal
 * (audited once per window) or null when the query may run. Zero units charge nothing.
 */
export async function consumeObservabilityQuery(
  ctx: GatewayContext,
  principal: Principal,
  units = 1,
): Promise<RateLimitRefusal | null> {
  if (units < 1) return null;
  const decision = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'observability_query', units);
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

const APPROVAL_NOT_FOUND = 'Find your approvals with observability_list_approvals (status all includes decided ones).';

const INCIDENT_NOT_FOUND = 'Find your incidents with observability_list_incidents (status all includes resolved ones).';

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
    query: (
      service: ObservabilityService,
      traces: TraceQueryService,
      usage: UsageService,
      inbox: AttentionInbox,
      ctx: GatewayContext,
    ) => Promise<CallToolResult>,
  ) =>
    guarded(async () => {
      const ctx = await load();
      const limited = await consumeObservabilityQuery(ctx, principal);
      if (limited) return rateLimitedToolResult(limited);
      try {
        return await query(
          observabilityFor(ctx, retention),
          tracesFor(ctx),
          usageFor(ctx, retention),
          attentionFor(ctx),
          ctx,
        );
      } catch (error) {
        if (error instanceof ObservabilityQueryError) {
          return toolError(error.code, error.message, REMEDIATION[error.code]);
        }
        throw error;
      }
    });
  const notFound = (what: string) => toolError('not_found', `No ${what} with this id`, REMEDIATION.not_found);

  server.registerTool(
    'observability_get_run_summary',
    {
      title: 'What your agents did',
      description:
        'Tell the person what their agents did while they were away (default the last 24 hours, at most 7 days): one ' +
        'entry per run with a ready headline, what changed, what failed and which workflows ran, plus needsYou, what ' +
        'still waits for the person, each with a link. Tell it in your own plain words, needsYou first. Never ' +
        'includes arguments or results.',
      inputSchema: RunsQuery,
      outputSchema: RunSummary,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (_s, _t, _u, _i, ctx) => jsonResult(await runSummaryFor(ctx, retention, principal, input))),
  );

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
        'freshness and coverage; a figure the gateway does not record is null, never 0. Cost is an estimate from the ' +
        "operator's infrastructure rate card when one is configured (never a bill), else unknown; provider token cost " +
        'is always unknown. Pass ' +
        'compare: previous to compare with the window before. Measures are defined by observability_get_usage_dictionary. ' +
        'Costs 3 observability query units per started week of the window, plus 1 per week compared.',
      inputSchema: UsageQuery,
      outputSchema: UsageReport,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) =>
      run(async (_service, _traces, usage, _inbox, ctx) => {
        // One unit is charged for every call; the report's window costs the rest.
        const limited = await consumeObservabilityQuery(ctx, principal, usageReportUnits(input, ctx.now()) - 1);
        if (limited) return rateLimitedToolResult(limited);
        return jsonResult(await usage.report(owner, input));
      }),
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
        'credentials or other users). Save content under filename. Costs the same observability query units as the report.',
      inputSchema: UsageExportQuery,
      outputSchema: UsageExport,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) =>
      run(async (_service, _traces, usage, _inbox, ctx) => {
        const limited = await consumeObservabilityQuery(ctx, principal, usageReportUnits(input, ctx.now()) - 1);
        if (limited) return rateLimitedToolResult(limited);
        return jsonResult(await usage.exportReport(owner, input));
      }),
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
        'and quotas, the operator-configured OTLP export per signal, and the optional product analytics contribution, ' +
        'off unless the operator opted in and never sent (no receiver exists), with a preview of its aggregate-only ' +
        'payload; plus the infrastructure rate card. Settings are operator environment only; nothing here changes them.',
      inputSchema: z.object({}).strict(),
      outputSchema: TelemetryControls,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () => run(async (_service, _traces, usage) => jsonResult(usage.controls())),
  );

  server.registerTool(
    'observability_get_health_snapshot',
    {
      title: 'Functional health snapshot',
      description:
        'Report liveness, readiness, a gateway-wide aggregate (no counts, no other users) and the health of your own ' +
        'gateway functions: connections, auth, catalog drift and refresh, approvals, jobs, MCP Events, artifacts and ' +
        'rate limits. Each signal is healthy, degraded, failing, unknown or disabled; unknown and disabled are never ' +
        'healthy. Observed passively: no upstream is contacted and no tool called. Also updates your Attention Inbox; ' +
        'list it with observability_list_incidents.',
      inputSchema: z.object({}).strict(),
      outputSchema: HealthSnapshot,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () => run(async (_service, _traces, _usage, inbox) => jsonResult(await inbox.snapshot(owner))),
  );

  server.registerTool(
    'observability_list_incidents',
    {
      title: 'Attention Inbox',
      description:
        'List your incidents (most recently seen first): conditions such as a failing connection, expiring auth, ' +
        'quarantined tools, approvals waiting, stuck or failed jobs, failing event deliveries, a full artifact quota, ' +
        'rate limit refusals or a failing exporter. Each names the affected resource, evidence (audit ids, trace id, ' +
        'audit search filters) and a suggested next step. Incidents resolve themselves when the condition clears and ' +
        'reopen when it recurs. Default status active (open and acknowledged); page with nextCursor.',
      inputSchema: IncidentQuery,
      outputSchema: IncidentPage,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (_service, _traces, _usage, inbox) => jsonResult(await inbox.listIncidents(owner, input))),
  );

  server.registerTool(
    'observability_get_incident',
    {
      title: 'Read an incident',
      description:
        'Read one of your incidents by id. Acknowledging or resolving it is a management change: use ' +
        'POST /api/v1/observability/incidents/{id}/acknowledge or /resolve with a management token.',
      inputSchema: z.object({ id: IncidentId }).strict(),
      outputSchema: IncidentEnvelope,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ id }) =>
      run(async (_service, _traces, _usage, inbox) => {
        const incident = await inbox.getIncident(owner, id);
        return incident
          ? jsonResult({ schema: DIAGNOSTICS_SCHEMA, incident })
          : toolError('not_found', 'No incident with this id', INCIDENT_NOT_FOUND);
      }),
  );

  server.registerTool(
    'observability_list_attention_rules',
    {
      title: 'List Attention Inbox rules',
      description:
        'List your settings for every Attention Inbox rule: threshold, sustained window, minimum samples, severity ' +
        'override, cooldown, snooze and notification, defaults filled in. Changing one is a management change: use ' +
        'PATCH /api/v1/observability/attention/rules/{rule} with a management token.',
      inputSchema: z.object({}).strict(),
      outputSchema: AttentionRulesPage,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () =>
      run(async (_service, _traces, _usage, _inbox, ctx) =>
        jsonResult({
          schema: DIAGNOSTICS_SCHEMA,
          items: await listRuleSettings(ctx.db, owner, ctx.now(), ctx.config.apiVaultEnabled),
        }),
      ),
  );

  server.registerTool(
    'observability_list_shares',
    {
      title: 'List diagnostic shares',
      description:
        'List diagnostic shares, newest first: role owned (default) the ones you created, ended ones included for 7 ' +
        'days, with who may read each and how often they did; role received the active ones shared with you. Creating ' +
        'and revoking a share are management changes: POST /api/v1/observability/shares and ' +
        '/shares/{id}/revoke with a management token that also holds observability:read.',
      inputSchema: ShareListQuery,
      outputSchema: SharePage,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) =>
      run(async (_service, _traces, _usage, _inbox, ctx) => {
        const page = await listSharePage(ctx, principal, input);
        return 'error' in page
          ? toolError(
              page.error,
              page.message,
              'Repeat the call without cursor, or with the nextCursor of the same role.',
            )
          : jsonResult(page);
      }),
  );

  server.registerTool(
    'observability_get_share',
    {
      title: 'Read a diagnostic share',
      description:
        'Read one diagnostic share by id with its frozen, read-only snapshot: sanitized audit records or request ' +
        'summaries as the explorers serve them, never payloads, arguments or credentials. A share you received is ' +
        "readable until it expires or its owner revokes it, and each read is recorded in the owner's audit trail.",
      inputSchema: z.object({ id: ShareId }).strict(),
      outputSchema: ShareEnvelope,
      // Each read counts an access and writes an audit record, so it is neither read-only nor idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ id }) =>
      run(async (_service, _traces, _usage, _inbox, ctx) => {
        try {
          const result = await readShare(ctx, principal, id);
          if (!('error' in result)) return jsonResult(result);
          return toolError(
            result.error,
            result.message,
            result.error === 'not_found'
              ? 'List the shares you can read with observability_list_shares (role received).'
              : 'Ask the owner to share it again.',
          );
        } catch (error) {
          if (error instanceof AuditWriteError) {
            return toolError(
              'audit_unavailable',
              "The read could not be recorded in the owner's audit trail, so the share was not returned",
              'Try again later.',
            );
          }
          throw error;
        }
      }),
  );

  server.registerTool(
    'observability_list_approvals',
    {
      title: 'Approval cards',
      description:
        'List your approvals (default pending, newest first) with what a person decides on: the exact target ' +
        '(connection, tool, tool fingerprint and argument digest), the tool risk, state and annotations as the ' +
        'catalog has them now, its current revision and whether the approval still binds it, and the expiry. A ' +
        'pending card names approvalUrl, the trusted page where a person signed in on their own client approves ' +
        'or denies it; nothing here decides. Arguments are shown only on that page. Page with nextOffset.',
      inputSchema: ApprovalCardQuery,
      outputSchema: ApprovalCardPage,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) =>
      run(async (_service, _traces, _usage, _inbox, ctx) => jsonResult(await listApprovalCards(ctx, owner, input))),
  );

  server.registerTool(
    'observability_get_approval',
    {
      title: 'Read an approval card',
      description:
        'Read one of your approvals by id as a card: exact target, impact, current revision, expiry and, while ' +
        'pending, approvalUrl, the trusted page that decides it. Nothing here approves or denies.',
      inputSchema: z.object({ id: ApprovalCardId }).strict(),
      outputSchema: ApprovalCardEnvelope,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ id }) =>
      run(async (_service, _traces, _usage, _inbox, ctx) => {
        const approval = await getApprovalCard(ctx, owner, id);
        return approval
          ? jsonResult({ schema: DIAGNOSTICS_SCHEMA, approval })
          : toolError('not_found', 'No approval with this id', APPROVAL_NOT_FOUND);
      }),
  );
}
