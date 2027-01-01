import * as z from 'zod/v4';
import { PRODUCT_ANALYTICS_BUCKETS, PRODUCT_ANALYTICS_SCHEMA, PRODUCT_ANALYTICS_SETTING } from './product-analytics.js';
import { RATEABLE_MEASURES } from './usage-cost.js';
import {
  USAGE_AVAILABILITY,
  USAGE_COVERAGE_KINDS,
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
  connectionName: z
    .string()
    .optional()
    .describe('Current name of the connection or share; absent once removed or no longer shared with you'),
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

export const UsageCostLine = z.object({
  measure: z.enum(RATEABLE_MEASURES).describe('The measured figure this rate prices'),
  quantity: z.number().nullable().describe('The figure; null when it is unavailable (its feature is off)'),
  unitRate: z.number().describe("Price of one unit, in the rate card's currency"),
  amount: z.number().nullable().describe('quantity times unitRate; null when the quantity is unavailable'),
});

export const UsageCost = z
  .object({
    status: z
      .enum(['unknown', 'estimate'])
      .describe(
        '`estimate`: priced from measured figures with the operator rate card (`USAGE_RATE_CARD`); `unknown`: no rate card, or nothing it prices was measured. Never a billed amount',
      ),
    amount: z.number().nullable().describe('The estimate; null while unknown, never 0 in place of unknown'),
    currency: z.string().nullable().describe('ISO 4217 code of the rate card; null while unknown'),
    basis: z.enum(['estimate']).nullable().describe('`estimate` when there is an amount; never `billed`'),
    rateVersion: z.string().nullable().describe("The rate card's version: the provenance of the estimate"),
    complete: z
      .boolean()
      .describe('False when a priced figure may leave out activity or is unavailable, so the amount is a lower bound'),
    lines: z.array(UsageCostLine).describe('One line per rate of the card, in its order; empty without a card'),
    providerUsage: z
      .object({
        status: z.literal('unknown'),
        reason: z.string(),
      })
      .describe(
        'Provider and model token cost: unknown, since no authoritative token or billing record reaches the gateway',
      ),
    reason: z.string(),
  })
  .describe(
    'Cost attribution. An infrastructure estimate from the operator rate card only, never a bill; provider cost stays unknown and unknown is never zero',
  );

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
  coverageKinds: z.array(z.string()),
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
      freshness: z.enum(USAGE_FRESHNESS),
      coverage: z
        .enum(USAGE_COVERAGE_KINDS)
        .describe(
          '`complete` (0 means none happened), `lower_bound` (records can be dropped or removed), `sample`, `estimate` or `none` (always null, never 0)',
        ),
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
  rateableMeasures: z.array(z.string()).describe('The measures USAGE_RATE_CARD may price'),
  productAnalytics: z
    .object({
      schema: z.literal(PRODUCT_ANALYTICS_SCHEMA),
      fields: z.array(z.object({ name: z.string(), type: z.string(), description: z.string() })),
      never: z.array(z.string()),
    })
    .describe('The exact aggregate-only payload a product analytics contribution would hold'),
});
export type UsageDictionaryView = z.infer<typeof UsageDictionaryView>;

const ControlSetting = z.object({
  name: z.string().describe('The environment setting'),
  value: z.number().int().describe('The value in force'),
  default: z.number().int(),
  min: z.number().int(),
  max: z.number().int(),
});

const Bucket = z.enum(PRODUCT_ANALYTICS_BUCKETS).nullable();

/** The product analytics payload (`ProductAnalyticsPayload`), field for field. */
export const ProductAnalyticsPreview = z.object({
  schema: z.literal(PRODUCT_ANALYTICS_SCHEMA),
  week: z.string().describe('UTC Monday the week starts on'),
  gatewayVersion: z.string(),
  features: z.object({
    observability: z.boolean(),
    console: z.boolean(),
    mcpApps: z.boolean(),
    mcpEvents: z.boolean(),
    mcpTasks: z.boolean(),
    artifacts: z.boolean(),
    skillLibrary: z.boolean(),
    otlpExport: z.boolean(),
  }),
  volume: z.object({ toolCalls: Bucket, connections: Bucket, activeOwners: Bucket }),
});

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
      settings: z
        .array(ControlSetting)
        .describe(
          'Each retention and quota, individually set in the environment: the scheduled purge and every trace write honour them with the statements they already run',
        ),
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
      enabled: z.boolean().describe('Whether any signal is exported'),
      configuredBy: z.literal('operator_env'),
    })
    .describe('Control 2: optional, operator-configured OTLP export per signal; unset means off'),
  productAnalytics: z
    .object({
      enabled: z.literal(false).describe('Whether contributions are sent: never, since no receiver exists'),
      optedIn: z.boolean().describe('Whether the operator opted this deployment in (PRODUCT_ANALYTICS_OPT_IN)'),
      receiver: z.null().describe('No product analytics receiver exists'),
      outboundCalls: z.literal(false).describe('Nothing is sent to any analytics collector'),
      configurable: z
        .boolean()
        .describe('Whether an operator setting exists for it: the opt-in, which records consent but sends nothing'),
      setting: z.literal(PRODUCT_ANALYTICS_SETTING),
      reason: z.enum(['not_opted_in', 'no_receiver']).describe('Why nothing is sent'),
      preview: ProductAnalyticsPreview.describe(
        'The aggregate-only contribution this deployment would make this week; volume buckets are null because nothing computes them',
      ),
      description: z.string(),
    })
    .describe('Control 3: optional first-party product analytics, off by default and never sent'),
  costAttribution: z
    .object({
      setting: z.literal('USAGE_RATE_CARD'),
      rateCard: z
        .object({
          currency: z.string(),
          version: z.string(),
          rates: z.array(z.object({ measure: z.enum(RATEABLE_MEASURES), unitRate: z.number() })),
        })
        .nullable()
        .describe('The operator infrastructure rate card; null when none is configured, so cost stays unknown'),
      providerUsage: z.literal('unknown').describe('No authoritative token or billing record reaches the gateway'),
    })
    .describe('How usage reports attribute cost'),
  changes: z
    .object({
      api: z.null().describe('No API changes telemetry settings'),
      description: z.string(),
    })
    .describe('How these settings change'),
});
export type TelemetryControls = z.infer<typeof TelemetryControls>;
