import * as z from 'zod/v4';
import { EXPORT_FAILURE_CLASSES } from '../telemetry/otlp-exporter.js';
import { AUDIT_OUTCOMES, DIAGNOSTIC_SEVERITIES, DIAGNOSTICS_SCHEMA, DiagnosticRecordSchema } from './envelope.js';

/**
 * Query inputs and answers of the observability service, shared by the REST routes, the MCP tools
 * and the OpenAPI contract, so the three cannot drift. Every time is RFC 3339; answers are in UTC.
 */

/** Longest window one query may read. */
export const MAX_WINDOW_DAYS = 7;
/** Window used when the caller names no `since`. */
export const DEFAULT_WINDOW_HOURS = 24;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_ERROR_GROUPS = 50;
export const DEFAULT_ERROR_GROUPS = 20;
/** Records an overview carries in `recentErrors`. */
export const OVERVIEW_RECENT_ERRORS = 5;
/** Unhealthy connections an overview lists in `connections.attention`. */
export const OVERVIEW_ATTENTION = 10;
/** Records one invocation lookup returns for the invocation itself and for each linked approval. */
export const MAX_INVOCATION_RECORDS = 100;
/** Linked approvals one invocation lookup follows. */
export const MAX_LINKED_APPROVALS = 5;
/** Poll interval the Audit Explorer recommends while a poll returned everything new. */
export const AUDIT_POLL_INTERVAL_SECONDS = 15;
/** Poll interval it recommends after a full batch, when more records are waiting. */
export const AUDIT_POLL_BACKLOG_SECONDS = 1;
/**
 * How far behind now a poll reads. A record is stored with the time its request saw, so one still
 * being written can carry a time a little earlier than one already stored; a poll leaves the last
 * few seconds for the next poll instead of stepping past such a record.
 */
export const AUDIT_POLL_SETTLE_MS = 5_000;

const Timestamp = z.iso.datetime({ offset: true });
/** The shape of an action filter: dotted lowercase segments, optionally ending in `.*`. */
export const ACTION_FILTER_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*(\.\*)?$/;
/** Exact action, or a prefix ending in `.*` (for example `gateway.tool.*`). */
export const ActionFilter = z
  .string()
  .max(100)
  .regex(ACTION_FILTER_PATTERN)
  .describe('Exact action, or a dotted prefix ending in `.*`, for example `gateway.tool.*`');
const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/);

export const windowFields = {
  since: Timestamp.optional().describe(
    `Start of the window (inclusive, RFC 3339); defaults to ${DEFAULT_WINDOW_HOURS} hours before until`,
  ),
  until: Timestamp.optional().describe('End of the window (exclusive, RFC 3339); defaults to now and never passes now'),
};

export const WindowQuery = z.object(windowFields).strict();
export type WindowQuery = z.infer<typeof WindowQuery>;

export const ErrorsQuery = z
  .object({
    ...windowFields,
    action: ActionFilter.optional(),
    outcome: z.enum(['error', 'denied']).optional().describe('Only failures (`error`) or only refusals (`denied`)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_ERROR_GROUPS)
      .optional()
      .describe(`Groups to return (default ${DEFAULT_ERROR_GROUPS})`),
  })
  .strict();
export type ErrorsQuery = z.infer<typeof ErrorsQuery>;

export const LogSearchQuery = z
  .object({
    ...windowFields,
    action: ActionFilter.optional(),
    outcome: z.enum(AUDIT_OUTCOMES).optional(),
    target: Id.optional().describe('Exact record target'),
    connectionId: Id.optional().describe('Records about this connection'),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe(`Page size (default ${DEFAULT_PAGE_SIZE})`),
    cursor: z
      .string()
      .min(1)
      .max(2048)
      .optional()
      .describe(
        'nextCursor of the previous page; it carries the window and filters, which may be repeated exactly or left out, never changed',
      ),
  })
  .strict();
export type LogSearchQuery = z.infer<typeof LogSearchQuery>;

/** Opaque record or invocation id as a path segment or tool argument. */
export const RecordId = Id;

const Cursor = z.string().min(1).max(2048);

export const AuditSearchQuery = z
  .object({
    ...windowFields,
    action: ActionFilter.optional(),
    outcome: z.enum(AUDIT_OUTCOMES).optional(),
    severity: z
      .enum(DIAGNOSTIC_SEVERITIES)
      .optional()
      .describe('`error` (failures), `warning` (refusals) or `info` (everything else)'),
    errorCode: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_.:-]+$/)
      .optional()
      .describe('Failures and refusals with this error code, as observability_list_errors groups them'),
    clientId: Id.optional().describe('Records made through this OAuth client'),
    actor: Id.optional().describe('Records whose delegated actor chain names this actor'),
    connectionId: Id.optional().describe('Records about this connection'),
    tool: Id.optional().describe('Records whose detail names this upstream tool (tool calls and their approvals)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_PAGE_SIZE)
      .optional()
      .describe(`Page or poll batch size (default ${DEFAULT_PAGE_SIZE})`),
    cursor: Cursor.optional().describe(
      'nextCursor of the previous page; it carries the window and filters, which may be repeated exactly or left out, never changed',
    ),
    after: Cursor.optional().describe(
      'pollCursor of a previous answer: return only records newer than it, oldest first, with the filters it carries. Not combined with cursor, since or until',
    ),
  })
  .strict();
export type AuditSearchQuery = z.infer<typeof AuditSearchQuery>;

export const PARTIAL_REASONS = ['retention', 'group_limit', 'record_limit', 'approval_unknown'] as const;
export type PartialReason = (typeof PARTIAL_REASONS)[number];

const Schema = z.literal(DIAGNOSTICS_SCHEMA);
const Window = z.object({ since: z.string(), until: z.string() });

/** Fields every windowed answer carries. */
export const windowed = {
  schema: Schema,
  window: Window,
  retentionDays: z.number().int().describe('Days audit records are kept on this instance'),
  partial: z.boolean().describe('True when the answer may leave out matching data; partialReasons says why'),
  partialReasons: z
    .array(z.enum(PARTIAL_REASONS))
    .describe(
      '`retention`: the window starts before the retention horizon; `group_limit`/`record_limit`: more matched than returned; `approval_unknown`: a linked approval is not among your approvals (purged since)',
    ),
};

export const ConnectionHealthItem = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  enabled: z.boolean(),
  healthy: z.boolean().describe('Enabled, connected and with no failing scheduled refresh'),
  lastSuccessAt: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
  lastRefreshedAt: z.string().nullable(),
  staleSince: z.string().nullable(),
  refreshFailures: z.number().int(),
});
export type ConnectionHealthItem = z.infer<typeof ConnectionHealthItem>;

export const HealthCounts = {
  total: z.number().int(),
  healthy: z.number().int(),
  unhealthy: z.number().int(),
  disabled: z.number().int(),
};

const ExporterHealth = z
  .object({
    scope: z.literal('process').describe('Kept in memory by the answering Worker isolate or Node process'),
    lastSuccessAt: z.string().nullable().describe('When this process last delivered a batch of the signal, or null'),
    lastFailureAt: z.string().nullable().describe('When the last export of the signal failed, or null'),
    lastFailureClass: z
      .enum(EXPORT_FAILURE_CLASSES)
      .nullable()
      .describe('Why the last export failed; a fixed class, never the collector answer'),
    lastDropAt: z
      .string()
      .nullable()
      .describe('When this process last dropped an item of the signal (queue full, oversized or given up), or null'),
    dropping: z
      .boolean()
      .describe('Whether export is losing data now: the last drop is no older than the last delivery'),
    queuePressure: z.number().describe('How full the export queue is, 0 to 1 in tenths'),
  })
  .nullable()
  .describe(
    'What the exporter of this process did for the signal; null when the signal is not exported. Not specific to you',
  );

export const TelemetryStatus = z.object({
  schema: Schema,
  localDiagnostics: z.literal(true).describe('Local diagnostics never depend on an external collector'),
  collector: z
    .object({
      endpointHost: z.string().describe('Host of the OTLP collector; never its headers or path'),
      headersConfigured: z.boolean().describe('Whether export headers (a collector key) are set; never their values'),
    })
    .nullable()
    .describe('The operator-configured OTLP collector, or null when no signal is exported'),
  traces: z.object({
    exporting: z.boolean(),
    protocol: z.string().nullable(),
    endpointHost: z.string().nullable().describe('Host of the OTLP collector; never its headers or path'),
    unauthenticatedSampleRatio: z
      .number()
      .nullable()
      .describe('Share of unauthenticated requests exported; authenticated requests and errors are always exported'),
    health: ExporterHealth,
  }),
  metrics: z.object({
    exporting: z
      .boolean()
      .describe('Operation duration metrics; every request counts, whatever trace sampling decides'),
    health: ExporterHealth,
  }),
  logs: z.object({
    exporting: z.boolean().describe('The scrubbed `log/v1` lines'),
    health: ExporterHealth,
  }),
  localTraces: z
    .object({
      storing: z.boolean().describe('Whether this instance stores sampled request traces for the Trace Explorer'),
      recording: z
        .object({
          scope: z.literal('process').describe('Counted in memory by the answering Worker isolate or Node process'),
          since: z.string().describe('When this process started counting'),
          failed: z
            .number()
            .int()
            .describe(
              'Trace writes that failed, rounded down to 0 or a power of ten (a lower bound); the requests themselves were unaffected',
            ),
          lastFailureAt: z
            .string()
            .nullable()
            .describe('When the last trace write failed, rounded down to the minute, or null'),
        })
        .nullable()
        .describe('What the trace recorder of this process did; null when traces are not stored. Not specific to you'),
      successSampleRatio: z.number(),
      slowThresholdMs: z.number().int(),
      maxTracesPerOwner: z.number().int(),
      retentionDays: z.number().int(),
    })
    .describe(
      'Local trace storage, independent of any collector: errors first, then refusals and slow requests, then a sample of the rest, capped per owner',
    ),
});
export type TelemetryStatus = z.infer<typeof TelemetryStatus>;

export const OutcomeCountsView = z
  .object({
    total: z.number().int(),
    success: z.number().int(),
    allowed: z.number().int(),
    approval_required: z.number().int(),
    denied: z.number().int(),
    error: z.number().int(),
  })
  .describe('Audit records in the window by outcome');

export const ObservabilityOverview = z.object({
  ...windowed,
  outcomes: OutcomeCountsView,
  connections: z.object({ ...HealthCounts, attention: z.array(ConnectionHealthItem) }),
  approvals: z.object({ pending: z.number().int() }),
  jobs: z.object({ failed: z.number().int().describe('Jobs that failed in the window and are still kept') }),
  eventDeliveries: z
    .record(z.string(), z.number().int())
    .nullable()
    .describe('MCP Events deliveries updated in the window, by status; null when MCP Events are off'),
  recentErrors: z.array(DiagnosticRecordSchema),
  telemetry: TelemetryStatus,
});
export type ObservabilityOverview = z.infer<typeof ObservabilityOverview>;

export const ErrorGroup = z.object({
  action: z.string(),
  component: z.string(),
  outcome: z.enum(['error', 'denied']),
  errorCode: z.string(),
  count: z.number().int(),
  lastSeen: z.string(),
  sampleId: z.string().describe('The latest record of the group; read it with the log route or tool'),
});

export const ErrorGroupList = z.object({ ...windowed, groups: z.array(ErrorGroup) });
export type ErrorGroupList = z.infer<typeof ErrorGroupList>;

export const LogPage = z.object({
  ...windowed,
  items: z.array(DiagnosticRecordSchema),
  nextCursor: z.string().nullable(),
});
export type LogPage = z.infer<typeof LogPage>;

export const AuditPage = z.object({
  ...windowed,
  diagnosticRetentionDays: z
    .number()
    .int()
    .describe('Days diagnostic records (operational checks that decide nothing) are kept on this instance'),
  mode: z
    .enum(['page', 'poll'])
    .describe('`page`: newest first, older pages by nextCursor; `poll`: newer records, oldest first'),
  items: z.array(DiagnosticRecordSchema),
  nextCursor: z.string().nullable().describe('The next older page, or null; always null for a poll'),
  pollCursor: z
    .string()
    .describe(
      'Pass as `after` to receive only records newer than this answer. A poll may repeat records of the last few seconds (deduplicate by id), and delivers a record only if it was committed within 5 seconds of its timestamp',
    ),
  more: z.boolean().describe('A poll filled its batch and more newer records are waiting; poll again soon'),
  pollIntervalSeconds: z.number().int().describe('Seconds to wait before the next poll'),
});
export type AuditPage = z.infer<typeof AuditPage>;

export const LogEnvelope = z.object({ schema: Schema, record: DiagnosticRecordSchema });

export const TRACE_AVAILABILITY = ['recorded', 'telemetry_disabled', 'not_recorded'] as const;

export const InvocationView = z.object({
  schema: Schema,
  invocationId: z.string(),
  records: z.array(DiagnosticRecordSchema).describe('Records of this invocation, oldest first'),
  trace: z.object({
    traceId: z.string().nullable(),
    availability: z
      .enum(TRACE_AVAILABILITY)
      .describe(
        '`recorded`: the trace id was recorded; read the trace with observability_get_trace when local storage kept it (sampled), or in the configured collector; `telemetry_disabled`: neither an exporter nor local trace storage is on; `not_recorded`: no trace id was recorded for this invocation',
      ),
  }),
  linked: z
    .array(
      z.object({
        relation: z.literal('approval').describe('Linked through an approval, never asserted as a parent'),
        approvalId: z.string(),
        status: z.string().nullable(),
        records: z.array(DiagnosticRecordSchema),
      }),
    )
    .describe('Records linked to the invocation by an approval it requested or consumed, oldest first'),
  partial: z.boolean(),
  partialReasons: z.array(z.enum(PARTIAL_REASONS)),
});
export type InvocationView = z.infer<typeof InvocationView>;

export const RecordingHealth = z
  .object({
    scope: z.literal('process').describe('Counted in memory by the answering Worker isolate or Node process'),
    since: z.string().describe('When this process started counting, rounded down to the hour'),
    droppedSecurityRecords: z
      .number()
      .int()
      .describe(
        'Best-effort security audit writes that failed, rounded down to 0 or a power of ten; changes that need durable evidence are refused instead. Exact counts are in the operator view',
      ),
    droppedDiagnosticRecords: z
      .number()
      .int()
      .describe('Diagnostic audit writes that failed, rounded down to 0 or a power of ten'),
    auditRetentionDays: z.number().int(),
    diagnosticRetentionDays: z.number().int(),
  })
  .describe('Audit recording health of this gateway instance; not specific to your records');

export const ObservabilityHealth = z.object({
  schema: Schema,
  checkedAt: z.string(),
  server: z.object({ status: z.literal('ok') }),
  recording: RecordingHealth,
  connections: z.object({ ...HealthCounts, items: z.array(ConnectionHealthItem) }),
});
export type ObservabilityHealth = z.infer<typeof ObservabilityHealth>;
