import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import {
  COST_PERIODS,
  HISTORY_BUCKET_SECONDS,
  MAX_COST_AMOUNT,
  MAX_HISTORY_POINTS_PER_SERIES,
  MAX_LOW_QUOTA_PERCENT,
  MAX_RETENTION_DAYS,
  MIN_LOW_QUOTA_PERCENT,
  MIN_RETENTION_DAYS,
} from '../../subscriptions/history-store.js';
import {
  deleteOwnerHistory,
  listOwnerAlerts,
  readOwnerAccountHistory,
  readOwnerHistorySettings,
  setOwnerAccountCost,
  updateOwnerHistorySettings,
} from '../../subscriptions/owner-history.js';
import {
  ALERT_FILTERS,
  ALERT_RESOLUTIONS,
  ALERT_RULES,
  ALERT_SEVERITIES,
  ALERT_STATUSES,
} from '../../subscriptions/quota-alerts.js';
import { OPAQUE_REF, SOURCE_KINDS, WINDOW_KINDS, WINDOW_STATUSES } from '../../subscriptions/snapshot.js';
import type { AccessResult } from '../../subscriptions/subscription-access.js';
import { MAX_PAGE } from '../../subscriptions/subscription-store.js';
import { readBody, refuseIfMutationLimited } from './rest-helpers.js';
import { parseQuery, reply, type SubscriptionEnv } from './rest-subscription-reply.js';
import { AccountId, failure, subscriptionAccessFor } from './subscription-surface.js';

/**
 * The owner's quota history, alerts and subscription cost on the trusted decision surface (#80),
 * under `/api/v1/subscriptions/owner`. Every route passes the decider gate on every call, as the
 * owner's other routes do (`owner-history.ts`); changes count against the owner's `api_mutation`
 * limit and commit with their durable audit record.
 */

const Timestamp = z.string().describe('RFC 3339 UTC timestamp');
const NextOffset = z.number().int().nullable().describe('Offset of the next page, or null on the last one');

export const HistorySettingsView = z
  .object({
    historyEnabled: z.boolean().describe('Whether accepted readings are added to the history (default off)'),
    alertsEnabled: z.boolean().describe('Whether quota alerts are evaluated and kept (default off)'),
    retentionDays: z.number().int().describe('Days of history kept; older samples are deleted'),
    lowQuotaPercent: z.number().int().describe('Remaining share at or below which a window raises low_quota'),
    updatedAt: Timestamp.nullable().describe('When the owner last changed them; null while they are the defaults'),
  })
  .describe("The owner's quota history and alert settings");

export const OwnerHistorySettingsBody = z
  .object({
    historyEnabled: z.boolean().optional().describe('Turning it off deletes every stored sample'),
    alertsEnabled: z.boolean().optional().describe('Turning it off deletes every alert'),
    retentionDays: z.number().int().min(MIN_RETENTION_DAYS).max(MAX_RETENTION_DAYS).optional(),
    lowQuotaPercent: z.number().int().min(MIN_LOW_QUOTA_PERCENT).max(MAX_LOW_QUOTA_PERCENT).optional(),
  })
  .strict();

export const OwnerHistoryInput = z
  .object({
    days: z
      .number()
      .int()
      .min(1)
      .max(MAX_RETENTION_DAYS)
      .optional()
      .describe('Days to read, at most the retention (default the retention)'),
  })
  .strict();

const HistoryPointView = z.object({
  at: Timestamp.describe(`Start of the ${HISTORY_BUCKET_SECONDS / 60}-minute bucket the reading fell in`),
  periodResetAt: Timestamp.nullable().describe('Reset time of the window period the reading belongs to'),
  usedPercent: z.number().nullable(),
  remainingPercent: z.number().nullable().describe('Null means unknown, never zero or unlimited'),
  status: z.enum(WINDOW_STATUSES),
  sourceKind: z.enum(SOURCE_KINDS),
});

const HistorySeriesView = z.object({
  workspace: z.string().nullable(),
  group: z.string(),
  kind: z.enum(WINDOW_KINDS),
  durationSeconds: z.number().int().nullable(),
  points: z.array(HistoryPointView).describe('Oldest first'),
});

const SubscriptionCostView = z
  .object({
    amount: z.number(),
    currency: z.string().describe('ISO 4217 code'),
    period: z.enum(COST_PERIODS),
    updatedAt: Timestamp,
  })
  .describe('What the owner said they pay; never derived from usage and never a provider bill');

export const OwnerAccountHistoryView = z.object({
  accountId: z.string(),
  settings: HistorySettingsView,
  since: Timestamp.describe('Start of the period read'),
  providerReported: z
    .object({
      series: z.array(HistorySeriesView).describe('Empty while history is off'),
      stepSeconds: z
        .number()
        .int()
        .describe(
          `Seconds between two points of a series: ${HISTORY_BUCKET_SECONDS} up to ${MAX_HISTORY_POINTS_PER_SERIES} buckets, coarser for a longer period (the latest reading of each step); 0 while history is off`,
        ),
      truncated: z.boolean().describe('True when the oldest samples of the period were left out'),
    })
    .describe("Provider-reported windows, as the owner's devices observed them"),
  subscriptionCost: SubscriptionCostView.nullable(),
  localEstimate: z
    .object({ available: z.literal(false), reason: z.string() })
    .describe('A local usage estimate; none is reported by subscriptions/v1'),
});

export const OwnerHistoryDeleteBody = z
  .object({ accountId: AccountId.optional().describe("Only this account's history; all of it otherwise") })
  .strict();
export const OwnerHistoryDeleteResult = z.object({ deleted: z.number().int().describe('Samples deleted') });

export const OwnerCostBody = z
  .object({
    cost: z
      .object({
        amount: z.number().min(0).max(MAX_COST_AMOUNT),
        currency: z.string().regex(/^[A-Z]{3}$/),
        period: z.enum(COST_PERIODS),
      })
      .strict()
      .nullable()
      .describe('Null clears it'),
  })
  .strict();
export const OwnerCostResult = z.object({ subscriptionCost: SubscriptionCostView.nullable() });

export const OwnerAlertsInput = z
  .object({
    status: z.enum(ALERT_FILTERS).optional().describe('`open` (default), `resolved` or `all`'),
    limit: z.number().int().min(1).max(MAX_PAGE).optional(),
    offset: z.number().int().min(0).max(1_000_000_000).optional(),
  })
  .strict();

export const QuotaAlertView = z.object({
  id: z.string(),
  rule: z.enum(ALERT_RULES),
  severity: z.enum(ALERT_SEVERITIES),
  status: z.enum(ALERT_STATUSES),
  accountId: z.string().nullable(),
  bindingId: z.string().nullable(),
  detail: z
    .object({
      workspace: z.string().nullable().optional(),
      group: z.string().optional(),
      kind: z.enum(WINDOW_KINDS).optional(),
      durationSeconds: z.number().int().nullable().optional(),
      remainingPercent: z.number().nullable().optional(),
      resetAt: Timestamp.nullable().optional(),
      deviceId: z.string().optional(),
      lastStatus: z.string().nullable().optional(),
    })
    .describe('The facts the condition rests on'),
  firstSeenAt: Timestamp.describe('Cut to the minute'),
  lastSeenAt: Timestamp.describe('Cut to the minute'),
  resolvedAt: Timestamp.nullable(),
  resolution: z
    .enum(ALERT_RESOLUTIONS)
    .nullable()
    .describe(
      "Why it ended: `reset` when the low window's period ended, `removed` when the binding of a `stale_device` or `reconnect_needed` alert was unlinked or revoked, `recovered` otherwise",
    ),
  reopenCount: z
    .number()
    .int()
    .describe('Times the condition came back after `recovered`; a new period or a new link starts afresh'),
});

export const OwnerAlertList = z.object({
  enabled: z.boolean().describe('False while alerts are off: nothing is evaluated or kept'),
  alerts: z.array(QuotaAlertView).describe('Most recently seen first'),
  nextOffset: NextOffset,
});

type Ctx = Context<SubscriptionEnv>;

function answer<T, R extends Record<string, unknown>>(c: Ctx, result: AccessResult<T>, shape: (value: T) => R) {
  return result.ok ? c.json(shape(result.value)) : reply(c, failure(result));
}

async function changeBody<T extends z.ZodType>(c: Ctx, schema: T): Promise<z.infer<T> | Response> {
  const body = await readBody(c, schema);
  if (body instanceof Response) return body;
  const limited = await refuseIfMutationLimited(c);
  return limited ?? body;
}

export function registerOwnerHistoryRoutes(api: Hono<SubscriptionEnv>): void {
  const access = (c: Ctx) => subscriptionAccessFor(c.var.gateway);
  const accountIdOf = (c: Ctx) => {
    const parsed = z.string().regex(OPAQUE_REF).safeParse(c.req.param('accountId'));
    return parsed.success ? parsed.data : null;
  };

  api.get('/owner/history/settings', async (c) =>
    answer(c, await readOwnerHistorySettings(access(c), c.var.principal), (value) => ({ ...value })),
  );

  api.post('/owner/history/settings', async (c) => {
    const body = await changeBody(c, OwnerHistorySettingsBody);
    if (body instanceof Response) return body;
    return answer(c, await updateOwnerHistorySettings(access(c), c.var.principal, body), (value) => ({ ...value }));
  });

  api.post('/owner/history/delete', async (c) => {
    const body = await changeBody(c, OwnerHistoryDeleteBody);
    if (body instanceof Response) return body;
    return answer(c, await deleteOwnerHistory(access(c), c.var.principal, body), (value) => ({ ...value }));
  });

  api.get('/owner/accounts/:accountId/history', async (c) => {
    const id = accountIdOf(c);
    if (!id) return reply(c, { ok: false, code: 'not_found' });
    const input = parseQuery(c, OwnerHistoryInput);
    if (input instanceof Response) return input;
    return answer(c, await readOwnerAccountHistory(access(c), c.var.principal, id, input), (value) => ({
      ...value,
    }));
  });

  api.post('/owner/accounts/:accountId/cost', async (c) => {
    const id = accountIdOf(c);
    if (!id) return reply(c, { ok: false, code: 'not_found' });
    const body = await changeBody(c, OwnerCostBody);
    if (body instanceof Response) return body;
    return answer(c, await setOwnerAccountCost(access(c), c.var.principal, id, body.cost), (value) => ({
      ...value,
    }));
  });

  api.get('/owner/alerts', async (c) => {
    const input = parseQuery(c, OwnerAlertsInput);
    if (input instanceof Response) return input;
    return answer(c, await listOwnerAlerts(access(c), c.var.principal, input), (value) => ({ ...value }));
  });
}
