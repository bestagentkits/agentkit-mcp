import * as z from 'zod/v4';
import {
  USAGE_AVAILABILITY,
  USAGE_COVERAGE_REASONS,
  USAGE_FRESHNESS,
  USAGE_PROVENANCE,
  USAGE_SCHEMA,
  USAGE_UNITS,
} from './usage-dictionary.js';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, RecordId, TelemetryStatus } from './views.js';

/**
 * Usage analytics inputs and answers, shared by the REST routes, the MCP tools and the OpenAPI
 * contract. Every figure is the caller's own, read on demand from operational records already
 * written for that owner (no metric labels and no instance-wide counts), and carries its unit,
 * provenance, freshness and coverage. Day buckets are UTC days.
 */

/** Longest window one usage query reads. */
export const MAX_USAGE_WINDOW_DAYS = 31;
/** Window used when the caller names no `since`. */
export const DEFAULT_USAGE_WINDOW_DAYS = 7;
/** Tools a usage report lists before folding the rest into `other`. */
export const USAGE_TOP_TOOLS = 20;
/** Error codes a usage report lists before folding the rest into `other`. */
export const USAGE_TOP_ERROR_CODES = 20;
/** Tools the paged tool drilldown walks at most; the rest are reported as capped. */
export const MAX_USAGE_DRILLDOWN_TOOLS = 200;

const Timestamp = z.iso.datetime({ offset: true });

const usageWindowFields = {
  since: Timestamp.optional().describe(
    `Start of the window (inclusive, RFC 3339); defaults to ${DEFAULT_USAGE_WINDOW_DAYS} days before until`,
  ),
  until: Timestamp.optional().describe('End of the window (exclusive, RFC 3339); defaults to now and never passes now'),
};

const Compare = z
  .enum(['previous'])
  .optional()
  .describe('`previous`: also compare the headline figures with the window of the same length just before');

/**
 * `observability_query` units a usage report (or its export) charges per started 7 days of its
 * window: the report reads the owner's audit records of the window in three passes (the figures,
 * the error codes and the latency percentiles), each about as costly as one 7-day diagnostics
 * query, besides its cheaper reads of jobs, deliveries, artifacts and traces.
 */
export const USAGE_REPORT_UNITS_PER_WEEK = 3;

export const UsageQuery = z.object({ ...usageWindowFields, compare: Compare }).strict();
export type UsageQuery = z.infer<typeof UsageQuery>;

export const USAGE_VIA = ['meta', 'direct'] as const;

export const UsageToolsQuery = z
  .object({
    ...usageWindowFields,
    connectionId: RecordId.optional().describe('Only calls to this connection'),
    via: z.enum(USAGE_VIA).optional().describe('Only calls through mcp_call_tool (`meta`) or a direct tool (`direct`)'),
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
export type UsageToolsQuery = z.infer<typeof UsageToolsQuery>;

export const USAGE_EXPORT_FORMATS = ['csv', 'json'] as const;

export const UsageExportQuery = z
  .object({ ...usageWindowFields, compare: Compare, format: z.enum(USAGE_EXPORT_FORMATS).describe('csv or json') })
  .strict();
export type UsageExportQuery = z.infer<typeof UsageExportQuery>;

const Schema = z.literal(USAGE_SCHEMA);
const Window = z.object({ since: z.string(), until: z.string() });

export const UsageFigure = z.object({
  measure: z.string().describe('Measure id in the usage data dictionary'),
  value: z.number().nullable().describe('null when unavailable; never 0 in place of unknown'),
  unit: z.enum(USAGE_UNITS),
  availability: z.enum(USAGE_AVAILABILITY),
  provenance: z.enum(USAGE_PROVENANCE).describe('The operational record the figure is read from'),
  freshness: z.enum(USAGE_FRESHNESS),
  coverage: z.object({
    complete: z.boolean().describe('False when the figure may leave out activity; reasons says why'),
    reasons: z.array(z.enum(USAGE_COVERAGE_REASONS)),
  }),
  denominator: z.string().nullable().describe('Measure id a rate divides by; null for anything but a rate'),
  sampleSize: z.number().int().nullable().describe('Observations behind a percentile; null for other figures'),
});
export type UsageFigure = z.infer<typeof UsageFigure>;

const ToolCounts = {
  attempted: z.number().int(),
  direct: z.number().int().describe('Attempts through a directly listed tool; the rest went through mcp_call_tool'),
  succeeded: z.number().int(),
  toolError: z.number().int(),
  failed: z.number().int(),
  denied: z.number().int(),
  approvalRequired: z.number().int(),
};

export const UsageToolRow = z.object({
  connectionId: z.string().nullable().describe('null for refusals recorded before a connection was resolved'),
  tool: z.string().nullable().describe('Scrubbed and neutralized tool name; null when none was resolved'),
  ...ToolCounts,
});
export type UsageToolRow = z.infer<typeof UsageToolRow>;

export const UsageErrorCode = z.object({
  errorCode: z.string(),
  errors: z.number().int(),
  denials: z.number().int(),
});

export const UsageDay = z.object({
  day: z.string().describe('UTC day, YYYY-MM-DD'),
  attempted: z.number().int(),
  succeeded: z.number().int(),
  toolError: z.number().int(),
  failed: z.number().int(),
  denied: z.number().int(),
});

export const UsageCost = z
  .object({
    status: z
      .enum(['unknown'])
      .describe('Always `unknown` today: no measured provider usage or documented rate exists'),
    amount: z.null(),
    currency: z.null(),
    basis: z.null().describe('`measured` or `estimate` once a source exists; null while unknown'),
    rateVersion: z.null(),
    reason: z.string(),
  })
  .describe('Cost attribution. Unknown cost stays unknown: never estimated from inferred billing and never zero');

export const UsageChange = z.object({
  measure: z.string(),
  current: z.number().nullable(),
  previous: z.number().nullable(),
  delta: z.number().nullable().describe('current minus previous; null when either is unavailable'),
});

export const USAGE_PARTIAL_REASONS = ['retention', 'capped', 'sampled', 'feature_off'] as const;

export const UsageReport = z.object({
  schema: Schema,
  dictionaryVersion: z.number().int(),
  window: Window,
  computedAt: z.string().describe('When this answer was computed from the records (on read, not a cached rollup)'),
  retentionDays: z.number().int().describe('Days audit records are kept on this instance'),
  figures: z.array(UsageFigure),
  tools: z.object({
    items: z.array(UsageToolRow).describe(`At most ${USAGE_TOP_TOOLS} tools, most attempted first`),
    distinctTools: z.number().int().describe('Distinct (connection, tool) pairs with attempts in the window'),
    other: z.object(ToolCounts).nullable().describe('Everything past the listed tools; null when nothing was folded'),
  }),
  errorCodes: z.object({
    items: z.array(UsageErrorCode).describe(`At most ${USAGE_TOP_ERROR_CODES} codes, most frequent first`),
    other: z
      .object({ errors: z.number().int(), denials: z.number().int() })
      .nullable()
      .describe('Everything past the listed codes; null when nothing was folded'),
  }),
  daily: z.array(UsageDay).describe('Tool call attempts by UTC day; days without attempts are left out'),
  comparison: z
    .object({
      window: Window,
      partial: z.boolean().describe('True when the earlier window reaches past the retention horizon'),
      changes: z.array(UsageChange),
    })
    .nullable(),
  cost: UsageCost,
  partial: z.boolean(),
  partialReasons: z.array(z.enum(USAGE_PARTIAL_REASONS)),
});
export type UsageReport = z.infer<typeof UsageReport>;

export const UsageToolPage = z.object({
  schema: Schema,
  dictionaryVersion: z.number().int(),
  window: Window,
  retentionDays: z.number().int(),
  items: z.array(UsageToolRow),
  nextCursor: z.string().nullable(),
  partial: z.boolean(),
  partialReasons: z
    .array(z.enum(USAGE_PARTIAL_REASONS))
    .describe(`\`capped\`: more than ${MAX_USAGE_DRILLDOWN_TOOLS} tools had attempts, and the drilldown stops there`),
});
export type UsageToolPage = z.infer<typeof UsageToolPage>;

export const UsageExport = z.object({
  schema: Schema,
  format: z.enum(USAGE_EXPORT_FORMATS),
  mediaType: z.enum(['text/csv', 'application/json']),
  filename: z.string(),
  content: z
    .string()
    .describe(
      'The sanitized report: aggregates only, no records, ids of other owners or instance-wide counts; CSV cells that could start a formula are prefixed with an apostrophe',
    ),
});
export type UsageExport = z.infer<typeof UsageExport>;

export const UsageDictionaryView = z.object({
  schema: Schema,
  dictionaryVersion: z.number().int(),
  units: z.array(z.string()),
  availability: z.array(z.string()),
  coverageReasons: z.array(z.string()),
  percentiles: z.array(z.object({ percentile: z.number(), minSampleSize: z.number().int() })),
  measures: z.array(
    z.object({
      id: z.string(),
      unit: z.enum(USAGE_UNITS),
      counts: z.string().nullable(),
      description: z.string(),
      denominator: z.string().nullable(),
      provenance: z.enum(USAGE_PROVENANCE),
      availability: z.enum(USAGE_AVAILABILITY),
      caveats: z.array(z.string()),
    }),
  ),
  events: z.array(
    z.object({
      name: z.string(),
      source: z.enum(USAGE_PROVENANCE),
      fields: z.array(z.string()),
      measures: z.array(z.string()),
    }),
  ),
  neverRead: z.array(z.string()),
});
export type UsageDictionaryView = z.infer<typeof UsageDictionaryView>;

export const TelemetryControls = z.object({
  schema: Schema,
  localDiagnostics: z
    .object({
      enabled: z
        .literal(true)
        .describe('Security audit and local diagnostics are always on; turning export off never disables them'),
      auditRetentionDays: z.number().int(),
      diagnosticRetentionDays: z.number().int(),
      localTraces: TelemetryStatus.shape.localTraces,
      configuredBy: z.literal('operator_env'),
    })
    .describe(
      'Control 1: the necessary security audit and local operational diagnostics, with their retention and quotas',
    ),
  otlpExport: z
    .object({
      collector: TelemetryStatus.shape.collector,
      traces: TelemetryStatus.shape.traces,
      metrics: TelemetryStatus.shape.metrics,
      logs: TelemetryStatus.shape.logs,
      configuredBy: z.literal('operator_env'),
    })
    .describe('Control 2: optional, operator-configured OTLP export per signal; unset means off'),
  productAnalytics: z
    .object({
      enabled: z.literal(false),
      receiver: z.null().describe('No product analytics receiver exists'),
      outboundCalls: z.literal(false).describe('Nothing is sent to any analytics collector'),
      configurable: z.literal(false).describe('There is no setting that turns it on'),
      description: z.string(),
    })
    .describe('Control 3: first-party product analytics, off and absent'),
  changes: z
    .object({
      api: z.null().describe('No API changes telemetry settings'),
      description: z.string(),
    })
    .describe('How these settings change'),
});
export type TelemetryControls = z.infer<typeof TelemetryControls>;
