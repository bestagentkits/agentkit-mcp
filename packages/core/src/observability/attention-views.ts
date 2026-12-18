import * as z from 'zod/v4';
import { DIAGNOSTICS_SCHEMA } from './envelope.js';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './views.js';

/**
 * The functional health snapshot and the Attention Inbox: query inputs and answers shared by the
 * REST routes, the MCP tools and the OpenAPI contract. Every time is RFC 3339 in UTC.
 */

/** Most incidents one owner may have open or acknowledged; a new condition past it waits. */
export const MAX_ACTIVE_INCIDENTS = 100;
/** Most resolved incidents kept per owner; older ones are pruned when the inbox is evaluated. */
export const MAX_RESOLVED_INCIDENTS = 100;
/** Days a resolved incident is kept. */
export const RESOLVED_INCIDENT_RETENTION_DAYS = 30;
/** Most incident rows one evaluation writes; the rest wait for the next evaluation. */
export const MAX_INCIDENT_WRITES = 40;
/** How stale `lastSeenAt` of a persisting incident may get before an evaluation refreshes it. */
export const INCIDENT_SEEN_REFRESH_MS = 5 * 60_000;
/** A pending approval older than this raises `approval_waiting`. */
export const APPROVAL_WAIT_ALERT_MS = 5 * 60_000;
/** A non-renewable OAuth grant expiring within this raises `auth_expiring`. */
export const AUTH_EXPIRY_WARNING_MS = 24 * 60 * 60_000;
/** Share of an artifact quota (count or bytes) at which `artifact_quota` is raised. */
export const ARTIFACT_QUOTA_WARNING_RATIO = 0.9;
/** How far back failed jobs and dead event deliveries raise an incident. */
export const FAILURE_LOOKBACK_MS = 24 * 60 * 60_000;
/** A catalog marked stale for longer than this means the scheduled refresh has not caught up. */
export const REFRESH_STALE_ALERT_MS = 60 * 60_000;
/**
 * How recent a process's own export outcome must be to open, keep or recover an `exporter_failure`
 * incident. Export health is kept in memory per process, so an older outcome is treated as unobserved.
 */
export const EXPORTER_OBSERVATION_FRESH_MS = 5 * 60_000;

/** How a signal stands. `unknown` and `disabled` are never healthy. */
export const SIGNAL_STATUSES = ['healthy', 'degraded', 'failing', 'unknown', 'disabled'] as const;
export type SignalStatus = (typeof SIGNAL_STATUSES)[number];

/** The default rules; each one is raised only from a signal the gateway already records. */
export const INCIDENT_RULES = [
  'connection_failure',
  'auth_stale',
  'auth_expiring',
  'schema_drift',
  'approval_waiting',
  'job_stuck',
  'job_failed',
  'event_delivery_failure',
  'artifact_quota',
  'rate_limited',
  'exporter_failure',
  // Raised only with GATEWAY_MONITORING_ENABLED: approved tools removed or redefined upstream.
  'breaking_change',
  // Raised only with API_VAULT_ENABLED: a REST collection's error rate or P95 over the last hour.
  'api_error_rate',
  'api_latency',
] as const;
export type IncidentRule = (typeof INCIDENT_RULES)[number];

export const INCIDENT_SEVERITIES = ['info', 'warning', 'error'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const INCIDENT_STATUSES = ['open', 'acknowledged', 'resolved'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

/**
 * `recovered`: the condition cleared; `manual`: resolved by the owner; `disabled`: its feature or its
 * resource (a connection) was turned off; `resource_removed`: its resource (a connection) was deleted.
 */
export const INCIDENT_RESOLUTIONS = ['recovered', 'manual', 'disabled', 'resource_removed'] as const;
export type IncidentResolution = (typeof INCIDENT_RESOLUTIONS)[number];

export const RESOURCE_TYPES = [
  'connection',
  'approvals',
  'jobs',
  'subscription',
  'artifacts',
  'rate_limit',
  'exporter',
] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

const Schema = z.literal(DIAGNOSTICS_SCHEMA);
const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/);

export const IncidentId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  .describe('Incident id from the Attention Inbox');

export const INCIDENT_FILTER_STATUSES = ['active', 'open', 'acknowledged', 'resolved', 'all'] as const;

export const IncidentQuery = z
  .object({
    status: z
      .enum(INCIDENT_FILTER_STATUSES)
      .optional()
      .describe('`active` (default): open and acknowledged; or one status; or `all`'),
    severity: z.enum(INCIDENT_SEVERITIES).optional(),
    rule: z.enum(INCIDENT_RULES).optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_PAGE_SIZE)
      .optional()
      .describe(`Incidents to return (default ${DEFAULT_PAGE_SIZE})`),
    cursor: z.string().min(1).max(2048).optional().describe('`nextCursor` of the previous page'),
  })
  .strict();
export type IncidentQuery = z.infer<typeof IncidentQuery>;

export const HealthSignal = z.object({
  status: z.enum(SIGNAL_STATUSES),
  observedAt: z
    .string()
    .nullable()
    .describe('When the state this status rests on was last observed; null when nothing was observed'),
  reason: z.string().describe('Gateway-written explanation of the status'),
});
export type HealthSignal = z.infer<typeof HealthSignal>;

export const OwnerSignal = HealthSignal.extend({
  count: z.number().int().nullable().describe('Your items behind a degraded or failing status, when countable'),
});
export type OwnerSignal = z.infer<typeof OwnerSignal>;

export const InstanceSignal = HealthSignal.describe(
  'Gateway-wide: carries no counts, no other user ids and no time finer than the minute',
);

export const OWNER_SIGNALS = [
  'connections',
  'auth',
  'catalog',
  'catalogRefresh',
  'approvals',
  'jobs',
  'events',
  'artifacts',
  'rateLimits',
] as const;
export type OwnerSignalName = (typeof OWNER_SIGNALS)[number];

export const INSTANCE_SIGNALS = [
  'database',
  'auditRecording',
  'telemetryExporter',
  'localTraces',
  'scheduler',
] as const;
export type InstanceSignalName = (typeof INSTANCE_SIGNALS)[number];

export const HealthSnapshot = z.object({
  schema: Schema,
  checkedAt: z.string(),
  liveness: HealthSignal.describe('This process answered'),
  readiness: HealthSignal.describe('Its storage answered, so requests that need it can be served'),
  instance: z
    .object(
      Object.fromEntries(INSTANCE_SIGNALS.map((name) => [name, InstanceSignal])) as Record<
        InstanceSignalName,
        typeof InstanceSignal
      >,
    )
    .describe('The operator aggregate of this gateway instance; not specific to you'),
  functional: z
    .object({
      status: z.enum(SIGNAL_STATUSES).describe('The worst of your signals that is not disabled'),
      signals: z.object(
        Object.fromEntries(OWNER_SIGNALS.map((name) => [name, OwnerSignal])) as Record<
          OwnerSignalName,
          typeof OwnerSignal
        >,
      ),
    })
    .describe('Your own gateway functions, observed passively: no upstream is contacted and no tool called'),
  attention: z.object({
    open: z.number().int(),
    acknowledged: z.number().int(),
    truncated: z
      .boolean()
      .describe(`More conditions hold than the ${MAX_ACTIVE_INCIDENTS} active incidents the inbox keeps`),
    unevaluated: z.array(z.enum(INCIDENT_RULES)).describe('Rules whose signal could not be read this time'),
  }),
});
export type HealthSnapshot = z.infer<typeof HealthSnapshot>;

export const IncidentEvidence = z.object({
  auditIds: z.array(z.string()).describe('Your latest related audit records; read one with observability_get_log'),
  traceId: z.string().nullable().describe('Trace id of the latest related record, for observability_get_trace'),
  logSearch: z
    .record(z.string(), z.string())
    .describe('Filters for observability_search_audit (GET /api/v1/observability/audit) that find related records'),
});

export const IncidentNextStep = z
  .object({
    description: z.string().describe('What to do next, naming the exact route or tool'),
    method: z.enum(['GET', 'POST', 'PATCH', 'DELETE']).nullable(),
    path: z.string().nullable().describe('Management or diagnostics route under the gateway origin'),
    tool: z.string().nullable().describe('MCP tool that shows more, when one exists'),
  })
  .describe('A suggested permitted next step: a link or command only; the gateway never runs it for you');

export const Incident = z.object({
  id: z.string(),
  fingerprint: z.string().describe('Rule and resource; unique among your incidents'),
  rule: z.enum(INCIDENT_RULES),
  severity: z.enum(INCIDENT_SEVERITIES),
  status: z.enum(INCIDENT_STATUSES),
  resource: z.object({ type: z.enum(RESOURCE_TYPES), id: Id, name: z.string().nullable() }),
  title: z.string(),
  summary: z.string(),
  facts: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  evidence: IncidentEvidence,
  nextStep: IncidentNextStep,
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  acknowledgedAt: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  resolution: z
    .enum(INCIDENT_RESOLUTIONS)
    .nullable()
    .describe(
      '`recovered`: the condition cleared; `manual`: resolved by you; `disabled`: its feature or connection was turned off; `resource_removed`: its connection was deleted',
    ),
  reopenCount: z.number().int().describe('Times the condition came back after the incident was resolved'),
});
export type Incident = z.infer<typeof Incident>;

export const IncidentPage = z.object({
  schema: Schema,
  items: z.array(Incident).describe('Most recently seen first'),
  nextCursor: z.string().nullable(),
  truncated: z
    .boolean()
    .describe(`More conditions hold than the ${MAX_ACTIVE_INCIDENTS} active incidents the inbox keeps`),
});
export type IncidentPage = z.infer<typeof IncidentPage>;

export const IncidentEnvelope = z.object({ schema: Schema, incident: Incident });

/** Longest a condition may be required to hold before its incident opens. */
export const MAX_SUSTAIN_MINUTES = 24 * 60;
/** Longest a resolved incident may be kept from re-opening after it resolved. */
export const MAX_COOLDOWN_MINUTES = 7 * 24 * 60;
/** Longest a rule may be snoozed at once. */
export const MAX_SNOOZE_MINUTES = 30 * 24 * 60;
/** Largest minimum sample size a rule may require. */
export const MAX_MIN_SAMPLES = 1000;
/** Most `attention.incident.opened` events one owner's inbox records per hour; more open silently. */
export const MAX_ALERT_NOTIFICATIONS_PER_HOUR = 20;
/** The window {@link MAX_ALERT_NOTIFICATIONS_PER_HOUR} counts over. */
export const ALERT_NOTIFICATION_WINDOW_MS = 60 * 60_000;

/** A rule's configurable threshold: what it measures, its default and its bounds. */
export interface RuleThreshold {
  unit: 'minutes' | 'hours' | 'percent' | 'milliseconds';
  default: number;
  min: number;
  max: number;
  description: string;
}

/** The rules with a configurable threshold; the defaults are the constants above. */
export const RULE_THRESHOLDS: Partial<Record<IncidentRule, RuleThreshold>> = {
  approval_waiting: {
    unit: 'minutes',
    default: APPROVAL_WAIT_ALERT_MS / 60_000,
    min: 1,
    max: 24 * 60,
    description: 'How long an approval request waits before it raises an incident',
  },
  auth_expiring: {
    unit: 'hours',
    default: AUTH_EXPIRY_WARNING_MS / 3_600_000,
    min: 1,
    max: 30 * 24,
    description: 'How long before a grant that cannot renew itself expires it raises an incident',
  },
  artifact_quota: {
    unit: 'percent',
    default: ARTIFACT_QUOTA_WARNING_RATIO * 100,
    min: 50,
    max: 100,
    description: 'Share of the artifact count or size quota that raises an incident',
  },
  api_error_rate: {
    unit: 'percent',
    default: 20,
    min: 1,
    max: 100,
    description: 'Share of a REST collection’s calls in the last hour that failed (of at least 10 that ran)',
  },
  api_latency: {
    unit: 'milliseconds',
    default: 5_000,
    min: 100,
    max: 300_000,
    description: 'P95 duration of a REST collection’s calls in the last hour (of at least 20 timed calls)',
  },
};

/**
 * The rules whose findings count the items behind them (failed jobs, refused requests, refresh
 * failures, ...), so a minimum sample size applies; below it a finding is treated as unobserved.
 */
export const SAMPLED_RULES: readonly IncidentRule[] = [
  'connection_failure',
  'schema_drift',
  'approval_waiting',
  'job_stuck',
  'job_failed',
  'event_delivery_failure',
  'rate_limited',
  'breaking_change',
  'api_error_rate',
  'api_latency',
];

/** Rules never notified: their incident is about the delivery channel itself, so notifying would loop. */
export const UNNOTIFIED_RULES: readonly IncidentRule[] = ['event_delivery_failure'];

export const IncidentRuleName = z.enum(INCIDENT_RULES).describe('An Attention Inbox rule');

export const AttentionRuleUpdate = z
  .object({
    threshold: z
      .number()
      .finite()
      .nullable()
      .optional()
      .describe('The rule threshold in its unit (see `thresholdUnit`); null restores the default'),
    sustainMinutes: z
      .number()
      .int()
      .min(0)
      .max(MAX_SUSTAIN_MINUTES)
      .nullable()
      .optional()
      .describe('Minutes a condition must hold before its incident opens; 0 or null opens at once'),
    minSamples: z
      .number()
      .int()
      .min(1)
      .max(MAX_MIN_SAMPLES)
      .nullable()
      .optional()
      .describe('Fewest items behind a finding for it to count, on rules that count them; null restores 1'),
    severity: z
      .enum(INCIDENT_SEVERITIES)
      .nullable()
      .optional()
      .describe("Severity every incident of the rule gets; null keeps the rule's own"),
    cooldownMinutes: z
      .number()
      .int()
      .min(0)
      .max(MAX_COOLDOWN_MINUTES)
      .nullable()
      .optional()
      .describe('Minutes a resolved incident is kept from re-opening; 0 or null re-opens at once'),
    snoozeMinutes: z
      .number()
      .int()
      .min(0)
      .max(MAX_SNOOZE_MINUTES)
      .nullable()
      .optional()
      .describe(
        'Snooze the rule for this many minutes from now: no incident opens or re-opens and none is notified; 0 or null ends a snooze',
      ),
    notify: z
      .boolean()
      .optional()
      .describe(
        'Whether opening an incident of the rule records an `attention.incident.opened` event for your subscriptions',
      ),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Name at least one setting to change' });
export type AttentionRuleUpdate = z.infer<typeof AttentionRuleUpdate>;

export const AttentionRuleSettings = z.object({
  rule: z.enum(INCIDENT_RULES),
  threshold: z.number().nullable().describe('The effective threshold; null when the rule has none'),
  thresholdDefault: z.number().nullable(),
  thresholdUnit: z.enum(['minutes', 'hours', 'percent', 'milliseconds']).nullable(),
  sustainMinutes: z.number().int(),
  minSamples: z.number().int().nullable().describe('Null when the rule counts no items'),
  severity: z.enum(INCIDENT_SEVERITIES).nullable().describe('The severity override, or null'),
  cooldownMinutes: z.number().int(),
  snoozedUntil: z.string().nullable(),
  notify: z.boolean().describe('False for a rule that is never notified, whatever is set'),
  updatedAt: z.string().nullable().describe('When you last changed it; null while every value is the default'),
});
export type AttentionRuleSettings = z.infer<typeof AttentionRuleSettings>;

export const AttentionRulesPage = z.object({ schema: Schema, items: z.array(AttentionRuleSettings) });
export type AttentionRulesPage = z.infer<typeof AttentionRulesPage>;

export const AttentionRuleEnvelope = z.object({ schema: Schema, rule: AttentionRuleSettings });
