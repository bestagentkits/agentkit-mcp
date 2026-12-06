/**
 * The versioned usage data dictionary and event catalog: every measure a usage answer can carry,
 * with its unit, what it counts, its denominator when it is a rate, the operational record it is
 * read from, and what its coverage is. Answers name measures by `id`; a reader resolves them here
 * (or through `observability_get_usage_dictionary`). Adding a measure or an enum value is
 * compatible; changing what an id counts, its unit or its denominator needs a new version.
 *
 * The dictionary keeps four distinctions explicit:
 * - tool success (the upstream answered without an error result) is not task acceptance, which
 *   needs authoritative task evidence the gateway does not hold;
 * - approved (a person decided) is not executed (the approved call was started);
 * - attempted (a call reached the gateway) is not billed (no billing or provider usage exists);
 * - unavailable (`value: null`) is never reported as zero.
 */

export const USAGE_SCHEMA = 'usage/v1' as const;
/** Bumped when a measure changes meaning, unit or denominator; additions keep it. */
export const USAGE_DICTIONARY_VERSION = 1;

export const USAGE_UNITS = ['count', 'ratio', 'ms', 'bytes', 'currency'] as const;
export type UsageUnit = (typeof USAGE_UNITS)[number];

/**
 * Where a figure is read from. Every source is an operational record the gateway already writes
 * and binds to the owner; none is a metric label.
 */
export const USAGE_PROVENANCE = [
  'audit_events',
  'trace_summaries',
  'jobs',
  'event_deliveries',
  'artifacts',
  'none',
] as const;
export type UsageProvenance = (typeof USAGE_PROVENANCE)[number];

/**
 * `measured`: counted from a complete record of the owner's activity in the window;
 * `sampled`: counted from sampled records, so it is a lower bound, never a total;
 * `unavailable`: the gateway does not record it (or the feature is off): the value is null, never 0.
 */
export const USAGE_AVAILABILITY = ['measured', 'sampled', 'unavailable'] as const;
export type UsageAvailability = (typeof USAGE_AVAILABILITY)[number];

/**
 * `live`: the record is written while the request is served; `after_response`: written just after
 * the response (local traces), so the newest seconds may be missing; `not_applicable`: unavailable.
 */
export const USAGE_FRESHNESS = ['live', 'after_response', 'not_applicable'] as const;
export type UsageFreshness = (typeof USAGE_FRESHNESS)[number];

/**
 * Why a figure may leave out matching activity:
 * - `sampled`: read from sampled, per-owner capped records;
 * - `retention`: the window starts before the source's retention horizon;
 * - `expires`: the source keeps rows only while the object lives (jobs, artifacts);
 * - `capped`: a breakdown kept its largest entries and folded the rest into `other`;
 * - `feature_off`: the feature that writes the record is off on this instance;
 * - `not_recorded`: the gateway does not record this;
 * - `insufficient_sample`: too few observations for this percentile, so none is given.
 */
export const USAGE_COVERAGE_REASONS = [
  'sampled',
  'retention',
  'expires',
  'capped',
  'feature_off',
  'not_recorded',
  'insufficient_sample',
] as const;
export type UsageCoverageReason = (typeof USAGE_COVERAGE_REASONS)[number];

export interface UsageMeasure {
  id: string;
  unit: UsageUnit;
  /** What one unit of a count is (a call, a record, a byte); null for rates and durations. */
  counts: string | null;
  description: string;
  /** The measure a rate divides by; null for anything that is not a rate. */
  denominator: string | null;
  provenance: UsageProvenance;
  /** How the measure is available on an instance with every feature on. */
  availability: UsageAvailability;
  /** What the figure can miss even when it is measured. */
  caveats: readonly string[];
}

/** Every percentile reported, as fractions. */
export const USAGE_PERCENTILES = [0.5, 0.95, 0.99] as const;
/**
 * Observations a percentile needs beyond its rank: a percentile `q` is given only when
 * `n * (1 - q)` is at least this, so p50 needs 10 observations, p95 100 and p99 500.
 */
export const PERCENTILE_TAIL_OBSERVATIONS = 5;

/** The fewest observations percentile `q` is reported with. */
export function minSampleFor(q: number): number {
  return Math.ceil(PERCENTILE_TAIL_OBSERVATIONS / (1 - q) - 1e-9);
}

const AUDIT_BEST_EFFORT =
  'Tool invocation records are written best effort: a failed write is dropped (and counted per process), so the count can be lower than the activity';
const RATE_LIMIT_ONCE =
  'A rate limit refusal is recorded once per limit window, so later refused calls are not counted';
const LOCAL_TRACES =
  'Stored traces are sampled (every failure, refusals and slow requests first, then about 10% of the rest), capped at 250 per owner and kept 7 days; only requests of a person token are stored, and only while the observability surface is on';

const invoke = (id: string, description: string, extra: Partial<UsageMeasure> = {}): UsageMeasure => ({
  id,
  unit: 'count',
  counts: 'tool call attempt',
  description,
  denominator: null,
  provenance: 'audit_events',
  availability: 'measured',
  caveats: [AUDIT_BEST_EFFORT],
  ...extra,
});

const unavailable = (id: string, unit: UsageUnit, counts: string | null, description: string): UsageMeasure => ({
  id,
  unit,
  counts,
  description,
  denominator: null,
  provenance: 'none',
  availability: 'unavailable',
  caveats: [],
});

/** The measures of `usage/v1`, in the order answers list them. */
export const USAGE_MEASURES: readonly UsageMeasure[] = [
  unavailable(
    'requests.total',
    'count',
    'request',
    'Every MCP and API request. Not recorded: the gateway writes no per-request record, only sampled traces, so the total is unavailable rather than estimated',
  ),
  {
    id: 'requests.stored_traces',
    unit: 'count',
    counts: 'stored request trace',
    description:
      'Requests whose trace was stored locally in the window. A lower bound of requests.total, never an estimate of it',
    denominator: null,
    provenance: 'trace_summaries',
    availability: 'sampled',
    caveats: [LOCAL_TRACES],
  },
  {
    id: 'tools.search.stored_traces',
    unit: 'count',
    counts: 'stored mcp_search_tools request',
    description:
      'Tool searches (mcp_search_tools) among the stored traces. Searches are not audited, so only a sample exists',
    denominator: null,
    provenance: 'trace_summaries',
    availability: 'sampled',
    caveats: [LOCAL_TRACES],
  },
  {
    id: 'tools.inspect.stored_traces',
    unit: 'count',
    counts: 'stored mcp_get_tool request',
    description:
      'Tool inspections (mcp_get_tool) among the stored traces. Inspections are not audited, so only a sample exists',
    denominator: null,
    provenance: 'trace_summaries',
    availability: 'sampled',
    caveats: [LOCAL_TRACES],
  },
  invoke(
    'tools.invoke.attempted',
    'Upstream tool calls the gateway received (mcp_call_tool and direct tools), whatever their outcome. An approval retry is a second attempt',
    { caveats: [AUDIT_BEST_EFFORT, RATE_LIMIT_ONCE] },
  ),
  invoke('tools.invoke.attempted.meta', 'Attempts through mcp_call_tool'),
  invoke('tools.invoke.attempted.direct', 'Attempts through a directly listed tool'),
  invoke(
    'tools.invoke.executed',
    'Attempts the gateway dispatched upstream after every check passed: tools.invoke.succeeded plus tools.invoke.tool_error plus tools.invoke.failed',
  ),
  invoke(
    'tools.invoke.succeeded',
    'Executed calls the upstream answered without an error result. Tool success, not task acceptance: the gateway cannot tell whether the result did what the caller wanted',
  ),
  invoke('tools.invoke.tool_error', 'Executed calls the upstream answered with an error result (isError)'),
  invoke(
    'tools.invoke.failed',
    'Executed calls that got no usable answer: transport failure, timeout, oversized or malformed answer, exhausted request budget, rejected credential',
  ),
  invoke(
    'tools.invoke.outcome_unknown',
    'Failed calls whose request left the gateway, so the upstream may have run the tool (a subset of tools.invoke.failed)',
  ),
  invoke(
    'tools.invoke.denied',
    'Attempts refused before execution: policy, profile, validation, stale reference, limits',
    {
      caveats: [AUDIT_BEST_EFFORT, RATE_LIMIT_ONCE],
    },
  ),
  invoke('tools.invoke.approval_required', 'Attempts held for a person to approve; not executed'),
  {
    id: 'tools.invoke.success_rate',
    unit: 'ratio',
    counts: null,
    description: 'tools.invoke.succeeded divided by tools.invoke.executed; null when nothing was executed',
    denominator: 'tools.invoke.executed',
    provenance: 'audit_events',
    availability: 'measured',
    caveats: [AUDIT_BEST_EFFORT],
  },
  ...USAGE_PERCENTILES.map(
    (q): UsageMeasure => ({
      id: `tools.invoke.upstream_ms.p${Math.round(q * 100)}`,
      unit: 'ms',
      counts: null,
      description: `Nearest-rank ${Math.round(q * 100)}th percentile of the time an executed call spent upstream, as the gateway measured it (credential lookup and renewal included, policy and approval wait excluded). Given only with at least ${minSampleFor(q)} executed calls`,
      denominator: null,
      provenance: 'audit_events',
      availability: 'measured',
      caveats: [
        AUDIT_BEST_EFFORT,
        'Gateway overhead and provider latency are separated per request only in sampled traces',
      ],
    }),
  ),
  {
    id: 'approvals.approved',
    unit: 'count',
    counts: 'approval decision',
    description: 'Approvals a person approved. Approved is not executed: see approvals.executed',
    denominator: null,
    provenance: 'audit_events',
    availability: 'measured',
    caveats: [],
  },
  {
    id: 'approvals.denied',
    unit: 'count',
    counts: 'approval decision',
    description: 'Approvals a person denied',
    denominator: null,
    provenance: 'audit_events',
    availability: 'measured',
    caveats: [],
  },
  {
    id: 'approvals.executed',
    unit: 'count',
    counts: 'consumed approval',
    description:
      'Approved calls that were started: the approval was consumed just before the upstream call, so it counts even when that call then failed',
    denominator: null,
    provenance: 'audit_events',
    availability: 'measured',
    caveats: [AUDIT_BEST_EFFORT],
  },
  unavailable(
    'tasks.accepted',
    'count',
    'accepted task',
    'Tasks a person accepted as done. Not recorded: no authoritative task acceptance evidence reaches the gateway, so tool success is never presented as acceptance',
  ),
  {
    id: 'audit.errors',
    unit: 'count',
    counts: 'audit record',
    description: 'Records of any action that failed (outcome error), tool error results included',
    denominator: null,
    provenance: 'audit_events',
    availability: 'measured',
    caveats: [AUDIT_BEST_EFFORT],
  },
  {
    id: 'audit.denials',
    unit: 'count',
    counts: 'audit record',
    description: 'Records of any action the gateway refused (outcome denied)',
    denominator: null,
    provenance: 'audit_events',
    availability: 'measured',
    caveats: [AUDIT_BEST_EFFORT, RATE_LIMIT_ONCE],
  },
  {
    id: 'skills.library_changes',
    unit: 'count',
    counts: 'skill library change',
    description: 'Successful skill installs, updates, rollbacks, enables, disables and uninstalls',
    denominator: null,
    provenance: 'audit_events',
    availability: 'measured',
    caveats: [],
  },
  unavailable(
    'cache.hits',
    'count',
    'cache hit',
    'Not applicable: the gateway keeps no server-side response cache, so every request is answered from current state',
  ),
  ...(['created', 'completed', 'failed', 'cancelled'] as const).map(
    (status): UsageMeasure => ({
      id: `jobs.${status}`,
      unit: 'count',
      counts: 'durable job',
      description:
        status === 'created'
          ? 'Durable jobs created in the window'
          : `Durable jobs created in the window that are now ${status}`,
      denominator: null,
      provenance: 'jobs',
      availability: 'measured',
      caveats: ['Jobs are deleted when they expire, so only jobs still kept are counted'],
    }),
  ),
  ...(['delivered', 'dead'] as const).map(
    (status): UsageMeasure => ({
      id: `events.deliveries.${status}`,
      unit: 'count',
      counts: 'webhook delivery',
      description: `MCP Events webhook deliveries updated in the window that are ${status === 'dead' ? 'given up (dead)' : 'delivered'}`,
      denominator: null,
      provenance: 'event_deliveries',
      availability: 'measured',
      caveats: ['Unavailable while MCP Events are off; deliveries are pruned after they finish'],
    }),
  ),
  {
    id: 'artifacts.created',
    unit: 'count',
    counts: 'artifact',
    description: 'Artifacts created in the window',
    denominator: null,
    provenance: 'artifacts',
    availability: 'measured',
    caveats: ['Artifacts are removed after they expire, so only artifacts still kept are counted'],
  },
  {
    id: 'artifacts.bytes',
    unit: 'bytes',
    counts: 'byte',
    description: 'Declared size of the artifacts created in the window',
    denominator: null,
    provenance: 'artifacts',
    availability: 'measured',
    caveats: ['Artifacts are removed after they expire, so only artifacts still kept are counted'],
  },
  unavailable(
    'cost.attributed',
    'currency',
    null,
    'Cost of the window. Unknown: the gateway receives no provider usage (tokens, model, billed amount) and documents no infrastructure rate, so no cost is attributed, estimated or reported as zero',
  ),
];

/** Measure ids by id, for lookups. */
export const USAGE_MEASURE_IDS: ReadonlySet<string> = new Set(USAGE_MEASURES.map((measure) => measure.id));

/** One entry of the event catalog: an operational record a usage figure is derived from. */
export interface UsageEvent {
  /** The audit action, or the table for records that are not audit rows. */
  name: string;
  source: UsageProvenance;
  /** The fields read; nothing else of the record is used. */
  fields: readonly string[];
  measures: readonly string[];
}

/** Which records feed which measures. Payloads, arguments and results are never read. */
export const USAGE_EVENTS: readonly UsageEvent[] = [
  {
    name: 'gateway.tool.invoke',
    source: 'audit_events',
    fields: [
      'at',
      'outcome',
      'detail.via',
      'detail.connectionId',
      'detail.tool',
      'detail.upstreamError',
      'detail.outcomeUnknown',
      'detail.durationMs',
    ],
    measures: [
      'tools.invoke.attempted',
      'tools.invoke.attempted.meta',
      'tools.invoke.attempted.direct',
      'tools.invoke.executed',
      'tools.invoke.succeeded',
      'tools.invoke.tool_error',
      'tools.invoke.failed',
      'tools.invoke.outcome_unknown',
      'tools.invoke.denied',
      'tools.invoke.approval_required',
      'tools.invoke.success_rate',
      'tools.invoke.upstream_ms.p50',
      'tools.invoke.upstream_ms.p95',
      'tools.invoke.upstream_ms.p99',
    ],
  },
  {
    name: 'gateway.approval.decide',
    source: 'audit_events',
    fields: ['at', 'outcome', 'detail.decision'],
    measures: ['approvals.approved', 'approvals.denied'],
  },
  {
    name: 'gateway.approval.consume',
    source: 'audit_events',
    fields: ['at', 'outcome'],
    measures: ['approvals.executed'],
  },
  { name: 'gateway.skill.*', source: 'audit_events', fields: ['at', 'outcome'], measures: ['skills.library_changes'] },
  {
    name: '*',
    source: 'audit_events',
    fields: ['at', 'outcome', 'detail.code', 'detail.reason'],
    measures: ['audit.errors', 'audit.denials'],
  },
  {
    name: 'trace_summaries',
    source: 'trace_summaries',
    fields: ['started_at', 'root span mcp.method.name', 'root span gen_ai.tool.name'],
    measures: ['requests.stored_traces', 'tools.search.stored_traces', 'tools.inspect.stored_traces'],
  },
  {
    name: 'jobs',
    source: 'jobs',
    fields: ['created_at', 'status'],
    measures: ['jobs.created', 'jobs.completed', 'jobs.failed', 'jobs.cancelled'],
  },
  {
    name: 'event_deliveries',
    source: 'event_deliveries',
    fields: ['updated_at', 'status'],
    measures: ['events.deliveries.delivered', 'events.deliveries.dead'],
  },
  {
    name: 'artifacts',
    source: 'artifacts',
    fields: ['created_at', 'size'],
    measures: ['artifacts.created', 'artifacts.bytes'],
  },
];

/** What the gateway never reads for usage, and never exports. */
export const USAGE_NEVER_READ: readonly string[] = [
  'tool arguments and results',
  'recorded audit payloads',
  'prompts, resources and skill bodies',
  'credentials, tokens and headers',
  'other owners and instance-wide volume',
];
