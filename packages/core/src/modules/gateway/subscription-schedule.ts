import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { EXCLUSION_REASONS, RECOMMENDATION_REASONS } from '../../subscriptions/scheduling.js';
import { recommendSchedule } from '../../subscriptions/scheduling-access.js';
import { MAX_EXCLUDED_ACCOUNTS } from '../../subscriptions/scheduling-store.js';
import { LABEL, OPAQUE_REF, SLUG, WINDOW_KINDS } from '../../subscriptions/snapshot.js';
import { MAX_AGE_SECONDS_LIMIT } from '../../subscriptions/subscription-access.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { auditRateLimited, rateLimitedToolResult } from './rate-limit.js';
import {
  failure,
  failureMessage,
  SUBSCRIPTION_ERRORS,
  type SurfaceResult,
  subscriptionAccessFor,
} from './subscription-surface.js';

/**
 * Advisory scheduling over granted subscription quota (ADR 0028): the `subscription_schedule` tool,
 * its REST twin `GET /api/v1/subscriptions/schedule`, and the schemas of the owner's scheduling
 * policy routes. Served only with `SUBSCRIPTIONS_ENABLED` and `SUBSCRIPTION_SCHEDULING_ENABLED`, for a
 * caller holding `subscriptions:schedule` and `subscriptions:read`; every call goes through
 * `scheduling-access.ts`. The answer is a dry run: it never dispatches work.
 */

export const SCHEDULING_TOOL_NAME = 'subscription_schedule';

const Timestamp = z.string().describe('RFC 3339 UTC timestamp');

export const SubscriptionScheduleInput = z
  .object({
    provider: z.string().regex(SLUG).describe('Provider slug the work needs, such as `codex`'),
    model: z
      .string()
      .regex(LABEL)
      .optional()
      .describe(
        'Model group the work needs, as pools report it (such as `gpt-5`); omit for any. An account without that group falls back to its `default` group',
      ),
    maxAgeSeconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_AGE_SECONDS_LIMIT)
      .optional()
      .describe(
        `Age after which a window is too stale to rank on, 1 to ${MAX_AGE_SECONDS_LIMIT} seconds (default 600)`,
      ),
  })
  .strict();

const Reason = <T extends readonly [string, ...string[]]>(codes: T) =>
  z.object({ code: z.enum(codes), message: z.string() });

const ExecutionGrantRefView = z.object({
  id: z.string(),
  bindingId: z.string(),
  expiresAt: Timestamp,
});

const RecommendationView = z.object({
  rank: z.number().int().describe('1 is the best candidate'),
  accountId: z.string(),
  provider: z.string(),
  plan: z.string().nullable(),
  workspace: z.string().nullable(),
  group: z.string(),
  modelMatch: z
    .enum(['group', 'default_group', 'any'])
    .describe(
      '`group`: the pool meters the model group; `default_group`: the account has no such group and its default meters it',
    ),
  remainingPercent: z.number().describe('The lowest remaining share across the pool windows'),
  limitingWindow: z.object({
    kind: z.enum(WINDOW_KINDS),
    durationSeconds: z.number().int().nullable(),
    resetAt: Timestamp.nullable(),
  }),
  observedAt: Timestamp.describe('The oldest observation among the pool windows'),
  reporters: z.number().int().describe('Devices or sources that reported the pool; it counts once'),
  devices: z.object({
    linked: z.number().int().describe('Linked devices or sources that reported this pool'),
    online: z.number().int().describe('Of those, the ones whose paired device polled recently'),
    onlineBindingIds: z.array(z.string()),
  }),
  execution: z.object({
    mode: z.literal('advisory'),
    grants: z
      .array(ExecutionGrantRefView)
      .describe(
        "This client's valid device execution grants on the pool's online devices; dispatch is still not enabled",
      ),
  }),
  reasons: z.array(Reason(RECOMMENDATION_REASONS)).describe('Why this pool is recommended, in order'),
});

const ExclusionView = z.object({
  accountId: z.string(),
  workspace: z.string().nullable(),
  group: z.string().nullable().describe('Null with workspace null when the whole account is excluded'),
  reasons: z.array(Reason(EXCLUSION_REASONS)).describe('Every reason the pool cannot serve the request'),
});

export const SubscriptionSchedule = z.object({
  mode: z.literal('advisory').describe('Always advisory: nothing is dispatched'),
  dispatch: z
    .literal('not_enabled')
    .describe('Dispatch needs a device execution grant and a runtime approval, which is not enabled'),
  provider: z.string(),
  model: z.string().nullable(),
  maxAgeSeconds: z.number().int(),
  evaluatedAt: Timestamp,
  ranking: z.string().describe('How the recommendations are ordered'),
  policy: z.object({
    optedIn: z
      .boolean()
      .describe('Whether the owner opted in to scheduling; until they do, nothing is read or recommended'),
  }),
  truncated: z.boolean().describe('True when more granted accounts of the provider exist than one answer considers'),
  quotaTruncated: z
    .boolean()
    .describe(
      'True when an account held more window samples than one answer reads; its pools are excluded as quota_unknown',
    ),
  recommendations: z.array(RecommendationView),
  excluded: z
    .array(ExclusionView)
    .describe('Pools of granted accounts that cannot serve the request; ungranted accounts are never mentioned'),
});

export type ScheduleInput = z.infer<typeof SubscriptionScheduleInput>;

/** Rank the caller's granted pools for one request: an advisory dry run. */
export async function scheduleSubscriptions(
  ctx: GatewayContext,
  principal: Principal | undefined,
  input: ScheduleInput,
): Promise<SurfaceResult<z.infer<typeof SubscriptionSchedule>>> {
  const ranked = await recommendSchedule(subscriptionAccessFor(ctx), principal, {
    provider: input.provider,
    model: input.model ?? null,
    ...(input.maxAgeSeconds !== undefined ? { maxAgeSeconds: input.maxAgeSeconds } : {}),
  });
  return ranked.ok ? { ok: true, value: { ...ranked.value } } : failure(ranked);
}

/** The body of the owner's `POST /subscriptions/owner/scheduling-policy`. */
export const SchedulingPolicyBody = z
  .object({
    optedIn: z.boolean().describe('Whether to make scheduling recommendations at all'),
    excludedAccountIds: z
      .array(z.string().regex(OPAQUE_REF))
      .max(MAX_EXCLUDED_ACCOUNTS)
      .describe(`Accounts kept out of recommendations, at most ${MAX_EXCLUDED_ACCOUNTS}`),
  })
  .strict();

export const SchedulingPolicyView = z.object({
  optedIn: z.boolean(),
  excludedAccountIds: z.array(z.string()),
  updatedAt: Timestamp.nullable().describe('Null when the owner never set a policy (opted out)'),
});

/** Register `subscription_schedule` for a caller holding its scopes; the instance has both flags on. */
export function registerSchedulingTool(
  server: McpServer,
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
): void {
  if (!principal) return;
  if (!hasScope(principal, SCOPES.subscriptionsSchedule) || !hasScope(principal, SCOPES.subscriptionsRead)) return;
  server.registerTool(
    SCHEDULING_TOOL_NAME,
    {
      title: 'Recommend a subscription pool for work',
      description:
        'Dry-run scheduling advice: rank the pools of the subscription accounts the owner granted this client read ' +
        'access to, for one provider and optionally one model group, by remaining quota, online devices and ' +
        "freshness, honoring the owner's scheduling policy. Each recommendation lists its reasons and every other " +
        'pool its exclusion reasons (offline, stale, unknown, exhausted, model, policy). Advisory only: it never ' +
        'dispatches work, and running work on a device needs a separate execution grant and a runtime approval ' +
        'that is not enabled.',
      inputSchema: SubscriptionScheduleInput,
      outputSchema: SubscriptionSchedule,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) =>
      guarded(async () => {
        const ctx = await load();
        const limited = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'tool_call');
        if (!limited.ok) {
          await auditRateLimited(ctx.audit, principal, 'gateway.subscription.schedule', limited);
          return rateLimitedToolResult(limited);
        }
        const result = await scheduleSubscriptions(ctx, principal, input);
        if (result.ok) return jsonResult(result.value);
        return toolError(result.code, failureMessage(result), SUBSCRIPTION_ERRORS[result.code].remediation, {
          ...(result.scopes ? { scopes: result.scopes.join(' ') } : {}),
          ...(result.field ? { field: result.field } : {}),
        });
      }),
  );
}
