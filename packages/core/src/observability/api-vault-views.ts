import * as z from 'zod/v4';
import { CHAIN_KINDS, HISTORY_OUTCOMES } from '../apivault/history.js';
import { DIAGNOSTICS_SCHEMA } from './envelope.js';
import { windowFields } from './views.js';

/**
 * API Vault latency, error and call-chain views (ADR 0046): query inputs and answers shared by the
 * REST routes under `/api/v1/observability/api-vault`, the MCP tools and the OpenAPI contract. They
 * are computed on read from the REST call history, the one complete record of every call (local
 * traces are sampled, so they would bias a percentile). Ids, labels, counts and durations only.
 */

/** Most history rows one latency view reads; past it the answer is `partial`. */
export const MAX_LATENCY_ROWS = 20_000;
/** Groups a latency view returns by default and at most. */
export const DEFAULT_LATENCY_GROUPS = 20;
export const MAX_LATENCY_GROUPS = 100;
/** Error codes listed per group and overall. */
export const MAX_ERROR_CODES = 10;
/** Calls one chain view returns. */
export const MAX_CHAIN_CALLS = 200;
/**
 * Fewest sent calls a percentile is reported over: P50 needs one, P95 twenty and P99 a hundred, so a
 * tail percentile of a handful of calls is never shown as if it were one.
 */
export const PERCENTILE_MIN_SAMPLES = { p50: 1, p95: 20, p99: 100 } as const;

export const LATENCY_GROUPS = ['operation', 'collection', 'environment', 'route'] as const;
export const LATENCY_SCOPES = ['all', 'collections', 'calls'] as const;
export const ROUTES = ['cloud', 'device'] as const;

const Name = z.string().min(1).max(128);

export const ApiLatencyQuery = z
  .object({
    ...windowFields,
    groupBy: z
      .enum(LATENCY_GROUPS)
      .optional()
      .describe(
        '`operation` (default: collection and operation), `collection`, `environment` (collection and environment) or `route` (cloud or device)',
      ),
    scope: z
      .enum(LATENCY_SCOPES)
      .optional()
      .describe(
        '`collections`: calls of your own collections, workspace members’ calls included; `calls`: your own calls of collections shared with you; `all` (default): both',
      ),
    connectionId: Name.optional().describe('Only calls of this collection of yours'),
    operation: Name.optional().describe('Only calls of this operation'),
    environment: Name.optional().describe('Only calls in this environment (its name)'),
    route: z.enum(ROUTES).optional().describe('Only calls that took this route'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LATENCY_GROUPS)
      .optional()
      .describe(`Groups to return, busiest first (default ${DEFAULT_LATENCY_GROUPS})`),
  })
  .strict();
export type ApiLatencyQuery = z.infer<typeof ApiLatencyQuery>;

const Percentile = z.number().int().nullable();

export const LatencyStats = z.object({
  calls: z.number().int().describe('Calls recorded, refusals and held calls included'),
  outcomes: z.object({
    success: z.number().int(),
    error: z.number().int(),
    denied: z.number().int(),
    approval_required: z.number().int(),
  }),
  outcomeUnknown: z.number().int().describe('Calls that may have acted upstream though they failed'),
  errorRate: z
    .number()
    .nullable()
    .describe(
      'Failed share of the calls that ran (success and error, 0 to 1); refusals and held calls are decisions, not errors; null when none ran',
    ),
  latencyMs: z.object({
    samples: z.number().int().describe('Calls that ran and recorded a duration'),
    p50: Percentile,
    p95: Percentile.describe(`Null below ${PERCENTILE_MIN_SAMPLES.p95} samples`),
    p99: Percentile.describe(`Null below ${PERCENTILE_MIN_SAMPLES.p99} samples`),
    max: Percentile,
  }),
  errorCodes: z
    .array(z.object({ code: z.string(), count: z.number().int() }))
    .describe('Most frequent error and refusal codes, most frequent first'),
});
export type LatencyStats = z.infer<typeof LatencyStats>;

export const LatencyGroup = LatencyStats.extend({
  key: z.object({
    collection: z.string().nullable().describe('Collection name'),
    connectionId: z.string().nullable().describe('Collection id, for your own collections only'),
    operation: z.string().nullable(),
    environment: z.string().nullable(),
    route: z.enum(ROUTES).nullable(),
    workspaceId: z
      .string()
      .nullable()
      .describe('Set on a group of calls you made through a workspace share (scope `calls`)'),
  }),
});

export const ApiLatencyView = z.object({
  schema: z.literal(DIAGNOSTICS_SCHEMA),
  window: z.object({ since: z.string(), until: z.string() }),
  groupBy: z.enum(LATENCY_GROUPS),
  scope: z.enum(LATENCY_SCOPES),
  source: z.literal('api_call_history').describe('Every recorded call, not a trace sample'),
  totals: LatencyStats,
  groups: z.array(LatencyGroup),
  moreGroups: z.boolean().describe('More groups exist than were returned'),
  scanned: z.number().int().describe('History rows read'),
  partial: z.boolean().describe(`More than ${MAX_LATENCY_ROWS} rows fell in the window; narrow it for exact figures`),
});
export type ApiLatencyView = z.infer<typeof ApiLatencyView>;

export const ChainTraceId = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .describe('Trace id (32 lowercase hex) of an API call, a batch, a run or a function call');

export const ChainCall = z.object({
  historyId: z.string().nullable().describe('Your history entry id; null for a call of a collection shared with you'),
  at: z.string(),
  collection: z.string().nullable(),
  connectionId: z.string().nullable().describe('For your own collections only'),
  operation: z.string(),
  environment: z.string().nullable(),
  route: z.enum(ROUTES).nullable(),
  outcome: z.enum(HISTORY_OUTCOMES),
  errorCode: z.string().nullable(),
  status: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  outcomeUnknown: z.boolean(),
  invocationId: z.string().nullable(),
  spanId: z.string().nullable(),
  parentSpanId: z.string().nullable(),
  chain: z.object({ kind: z.enum(CHAIN_KINDS), id: z.string() }).nullable(),
  approvalId: z.string().nullable(),
  replayOf: z.string().nullable(),
  workspaceId: z.string().nullable(),
  caller: z
    .string()
    .nullable()
    .describe('A workspace member’s subject on calls of your collection made through a share; null otherwise'),
});

export const ApiChainView = z.object({
  schema: z.literal(DIAGNOSTICS_SCHEMA),
  traceId: z.string(),
  calls: z.array(ChainCall).describe('Oldest first'),
  chains: z
    .array(
      z.object({ kind: z.enum(CHAIN_KINDS), id: z.string(), spanId: z.string().nullable(), calls: z.number().int() }),
    )
    .describe('The batches, runs, function calls, workflow runs and replays the calls were made in'),
  summary: LatencyStats,
  truncated: z.boolean(),
  localTrace: z
    .object({ stored: z.boolean(), path: z.string().nullable(), tool: z.literal('observability_get_trace') })
    .describe('Whether a stored request trace has this id: read it as a waterfall with observability_get_trace'),
});
export type ApiChainView = z.infer<typeof ApiChainView>;
