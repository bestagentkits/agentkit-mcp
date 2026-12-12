import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import { logFailure } from '../../observability/log-line.js';
import {
  authorizeOwnerAccount,
  listOwnerAccounts,
  listOwnerBindings,
  listOwnerGrants,
  listOwnerIntents,
  listOwnerUsage,
  MAX_OWNER_USAGE_PAGE,
  readOwnerAccount,
  reviewOwnerIntent,
} from '../../subscriptions/owner-view.js';
import { REFRESH_STATUSES } from '../../subscriptions/refresh-port.js';
import { readSchedulingPolicy, updateSchedulingPolicy } from '../../subscriptions/scheduling-access.js';
import { OPAQUE_REF } from '../../subscriptions/snapshot.js';
import {
  type AccessResult,
  DisconnectIncompleteError,
  decideAccessRequest,
  deleteSubscriptionAccount,
  linkSubscriptionBinding,
  MAX_AGE_SECONDS_LIMIT,
  note,
  revokeSubscriptionClient,
  revokeSubscriptionGrant,
  unlinkSubscriptionBinding,
} from '../../subscriptions/subscription-access.js';
import { validRedirectUri } from '../../subscriptions/subscription-intents.js';
import { GRANT_ACCESS, MAX_PAGE } from '../../subscriptions/subscription-store.js';
import { apiError, readBody, refuseIfMutationLimited } from './rest-helpers.js';
import { registerOwnerHistoryRoutes } from './rest-subscription-history.js';
import { parseQuery, reply, type SubscriptionEnv } from './rest-subscription-reply.js';
import { SchedulingPolicyBody } from './subscription-schedule.js';
import {
  AccountId,
  AccountUsageView,
  BindingView,
  failure,
  IntentView,
  SubscriptionAccountView,
  subscriptionAccessFor,
} from './subscription-surface.js';

/**
 * The owner's trusted decision surface under `/api/v1/subscriptions/owner` (#78): what the console
 * reads and changes for the person who owns the subscriptions. Every route passes the decider gate
 * of `subscription-access.ts` (a person holding `subscriptions:manage` and no quota,
 * `subscriptions:report` or `mcp:invoke` scope, through the pinned console client, never the client
 * that asked) on every call; nothing here reads the store directly. Reads come from stored
 * snapshots only. Changes count against the owner's `api_mutation` limit and commit with their
 * durable audit record (`503 audit_unavailable` otherwise); a refresh, which changes no owner
 * state, is recorded best effort, with its failure too.
 */

const Timestamp = z.string().describe('RFC 3339 UTC timestamp');
const OpaqueId = z.string().regex(OPAQUE_REF);
const Page = (max: number, fallback: number) =>
  z.number().int().min(1).max(max).optional().describe(`Page size, 1 to ${max} (default ${fallback})`);
const Offset = z.number().int().min(0).max(1_000_000_000).optional().describe('Offset of the page (default 0)');
const MaxAge = z
  .number()
  .int()
  .min(1)
  .max(MAX_AGE_SECONDS_LIMIT)
  .optional()
  .describe(`Age after which a window reads as stale, 1 to ${MAX_AGE_SECONDS_LIMIT} seconds (default 600)`);
const NextOffset = z.number().int().nullable().describe('Offset of the next page, or null on the last one');

const ProviderFilter = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/)
  .optional()
  .describe("Only the owner's accounts of this provider slug");

export const OwnerUsageInput = z
  .object({
    limit: Page(MAX_OWNER_USAGE_PAGE, MAX_OWNER_USAGE_PAGE),
    offset: Offset,
    maxAgeSeconds: MaxAge,
    provider: ProviderFilter,
  })
  .strict();
export const OwnerAccountInput = z.object({ maxAgeSeconds: MaxAge }).strict();
export const OwnerPageInput = z.object({ limit: Page(MAX_PAGE, 50), offset: Offset }).strict();

export const SubscriptionGrantView = z
  .object({
    id: z.string(),
    accountId: z.string(),
    clientId: z.string().describe('The OAuth client the owner granted access to'),
    access: z.enum(GRANT_ACCESS),
    createdAt: Timestamp,
  })
  .describe('An active grant: one client may use one kind of access on one account, in the session it asked from');

export const OwnerAccountsInput = z
  .object({ limit: Page(MAX_PAGE, 50), offset: Offset, provider: ProviderFilter })
  .strict();

export const OwnerSubscriptionUsage = z.object({
  maxAgeSeconds: z.number().int(),
  accounts: z.array(AccountUsageView).describe("The owner's accounts, oldest first, each with its stored quota"),
  nextOffset: NextOffset,
});

export const OwnerSubscriptionAccount = z.object({
  usage: AccountUsageView,
  bindings: z.array(BindingView).describe('Devices and sources linked to the account, oldest first'),
  grants: z.array(SubscriptionGrantView).describe('Active grants on the account, oldest first'),
  truncated: z.boolean().describe(`True when the account has more than ${MAX_PAGE} bindings or grants`),
});

export const OwnerAccountList = z.object({
  accounts: z.array(SubscriptionAccountView).describe("The owner's accounts, oldest first, without their quota"),
  nextOffset: NextOffset,
});
export const OwnerBindingList = z.object({ bindings: z.array(BindingView), nextOffset: NextOffset });
export const OwnerGrantList = z.object({ grants: z.array(SubscriptionGrantView), nextOffset: NextOffset });
export const OwnerIntentList = z.object({ intents: z.array(IntentView), nextOffset: NextOffset });

export const OwnerIntentReview = z.object({
  intent: IntentView,
  account: SubscriptionAccountView.nullable().describe('The account the intent names, or null'),
  candidates: z
    .array(SubscriptionAccountView)
    .describe("While pending and naming no account: the owner's accounts of the intent's provider to choose from"),
  unfinishedDisconnect: z
    .boolean()
    .describe(
      'True for an approved disconnect whose account still exists: its deletion did not commit, and approving again finishes it',
    ),
});

export const OwnerIntentDecisionBody = z
  .object({
    approve: z.boolean(),
    accountId: AccountId.nullable()
      .optional()
      .describe('The account to grant when the intent names none; must be of its provider'),
  })
  .strict();

export const OwnerIntentDecision = z.object({
  intent: IntentView,
  grants: z.array(SubscriptionGrantView).describe('The grants the approval wrote; empty for a denial or a disconnect'),
  deleted: z.boolean().describe('For an approved disconnect: whether the account was deleted now'),
  continueUrl: z
    .string()
    .nullable()
    .describe(
      "The intent's redirect target when it still passes the redirect check (a loopback URL or this gateway's own https origin); null otherwise. The page sends the person nowhere else",
    ),
});

export const OwnerLinkBody = z
  .object({
    accountId: AccountId.describe('The account to link the binding to'),
    expectedGeneration: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('The generation the page read; a changed binding answers conflict'),
  })
  .strict();
export const OwnerUnlinkBody = z
  .object({ expectedGeneration: z.number().int().min(1).optional().describe('The generation the page read') })
  .strict();
export const OwnerBindingEnvelope = z.object({ binding: BindingView });

export const OwnerClientRevokeBody = z
  .object({
    clientId: z
      .string()
      .regex(/^[\x21-\x7e]{1,255}$/)
      .describe('The client whose grants to revoke, in every session'),
  })
  .strict();
export const OwnerEmptyBody = z.object({}).strict();

export const OwnerRefreshResult = z.object({
  accountId: z.string(),
  status: z.enum(REFRESH_STATUSES),
  retryAfterSeconds: z.number().int().optional(),
});
export const OwnerGrantRevokeResult = z.object({ revoked: z.literal(true) });
export const OwnerClientRevokeResult = z.object({ revoked: z.number().int().describe('Grants revoked') });
export const OwnerAccountDeleteResult = z.object({ deleted: z.literal(true) });

type Ctx = Context<SubscriptionEnv>;

/** The decoded `:name` path id when it has an opaque id's shape, else null (answered 404). */
function idOf(c: Ctx, name: string): string | null {
  const parsed = OpaqueId.safeParse(c.req.param(name));
  return parsed.success ? parsed.data : null;
}

const notFound = (c: Ctx) => reply(c, { ok: false, code: 'not_found' });

/** A service answer as a surface answer, mapped with `shape` when it succeeded. */
function answer<T, R extends Record<string, unknown>>(c: Ctx, result: AccessResult<T>, shape: (value: T) => R) {
  return result.ok ? c.json(shape(result.value)) : reply(c, failure(result));
}

/** Read and validate a change's body, then charge the owner's `api_mutation` limit. */
async function changeBody<T extends z.ZodType>(c: Ctx, schema: T): Promise<z.infer<T> | Response> {
  const body = await readBody(c, schema);
  if (body instanceof Response) return body;
  const limited = await refuseIfMutationLimited(c);
  return limited ?? body;
}

export function registerOwnerSubscriptionRoutes(api: Hono<SubscriptionEnv>): void {
  const access = (c: Ctx) => subscriptionAccessFor(c.var.gateway);

  api.get('/owner/usage', async (c) => {
    const input = parseQuery(c, OwnerUsageInput);
    if (input instanceof Response) return input;
    return answer(c, await listOwnerUsage(access(c), c.var.principal, input), (value) => ({ ...value }));
  });

  api.get('/owner/accounts', async (c) => {
    const input = parseQuery(c, OwnerAccountsInput);
    if (input instanceof Response) return input;
    return answer(c, await listOwnerAccounts(access(c), c.var.principal, input), (page) => ({
      accounts: page.items,
      nextOffset: page.nextOffset,
    }));
  });

  api.get('/owner/accounts/:accountId', async (c) => {
    const id = idOf(c, 'accountId');
    if (!id) return notFound(c);
    const input = parseQuery(c, OwnerAccountInput);
    if (input instanceof Response) return input;
    return answer(c, await readOwnerAccount(access(c), c.var.principal, id, input), (value) => ({ ...value }));
  });

  api.get('/owner/bindings', async (c) => {
    const input = parseQuery(c, OwnerPageInput);
    if (input instanceof Response) return input;
    return answer(c, await listOwnerBindings(access(c), c.var.principal, input), (page) => ({
      bindings: page.items,
      nextOffset: page.nextOffset,
    }));
  });

  api.get('/owner/grants', async (c) => {
    const input = parseQuery(c, OwnerPageInput);
    if (input instanceof Response) return input;
    return answer(c, await listOwnerGrants(access(c), c.var.principal, input), (page) => ({
      grants: page.items,
      nextOffset: page.nextOffset,
    }));
  });

  api.get('/owner/intents', async (c) => {
    const input = parseQuery(c, OwnerPageInput);
    if (input instanceof Response) return input;
    return answer(c, await listOwnerIntents(access(c), c.var.principal, input), (page) => ({
      intents: page.items,
      nextOffset: page.nextOffset,
    }));
  });

  api.get('/owner/intents/:intentId', async (c) => {
    const id = idOf(c, 'intentId');
    if (!id) return notFound(c);
    return answer(c, await reviewOwnerIntent(access(c), c.var.principal, id), (value) => ({ ...value }));
  });

  api.post('/owner/intents/:intentId/decision', async (c) => {
    const id = idOf(c, 'intentId');
    if (!id) return notFound(c);
    const body = await changeBody(c, OwnerIntentDecisionBody);
    if (body instanceof Response) return body;
    const ctx = access(c);
    let decided: Awaited<ReturnType<typeof decideAccessRequest>>;
    try {
      decided = await decideAccessRequest(ctx, c.var.principal, id, body);
    } catch (error) {
      // The approval is stored, the deletion is not: approving again finishes it (ADR 0027).
      if (error instanceof DisconnectIncompleteError) {
        return apiError(c, 503, 'disconnect_incomplete', error.message);
      }
      throw error;
    }
    return answer(c, decided, (value) => {
      // Redirect only to a stored target that passes the same check again; never anywhere else.
      const target = value.intent.redirectUri;
      return {
        intent: value.intent,
        grants: value.grants,
        deleted: value.deleted === true,
        continueUrl: target && validRedirectUri(target, ctx.gatewayOrigins ?? []) ? target : null,
      };
    });
  });

  api.post('/owner/accounts/:accountId/refresh', async (c) => {
    const id = idOf(c, 'accountId');
    if (!id) return notFound(c);
    const body = await changeBody(c, OwnerEmptyBody);
    if (body instanceof Response) return body;
    const ctx = access(c);
    const account = await authorizeOwnerAccount(ctx, c.var.principal, id, 'owner.refresh');
    if (!account.ok) return reply(c, failure(account));
    const port = c.var.gateway.subscriptionRefresh;
    if (!port) return reply(c, { ok: false, code: 'refresh_unavailable' });
    let outcome: Awaited<ReturnType<typeof port.refresh>>;
    try {
      outcome = await port.refresh({ principal: c.var.principal, account: account.value, now: ctx.now() });
    } catch (error) {
      logFailure('gateway.subscriptions', 'owner_refresh_failed', error);
      await note(ctx, c.var.principal, 'owner.refresh', 'error', id, { reason: 'internal_error' });
      return reply(c, { ok: false, code: 'internal_error' });
    }
    // A refresh changes no owner state (it asks devices for a reading), so it is recorded best
    // effort, as the granted refresh is; the changes below commit with their durable record.
    await note(ctx, c.var.principal, 'owner.refresh', 'allowed', id, { status: outcome.status });
    return c.json({
      accountId: id,
      status: outcome.status,
      ...(outcome.retryAfterSeconds !== undefined ? { retryAfterSeconds: outcome.retryAfterSeconds } : {}),
    });
  });

  api.post('/owner/accounts/:accountId/delete', async (c) => {
    const id = idOf(c, 'accountId');
    if (!id) return notFound(c);
    const body = await changeBody(c, OwnerEmptyBody);
    if (body instanceof Response) return body;
    return answer(c, await deleteSubscriptionAccount(access(c), c.var.principal, id), (value) => ({ ...value }));
  });

  api.post('/owner/bindings/:bindingId/link', async (c) => {
    const id = idOf(c, 'bindingId');
    if (!id) return notFound(c);
    const body = await changeBody(c, OwnerLinkBody);
    if (body instanceof Response) return body;
    const options = body.expectedGeneration !== undefined ? { expectedGeneration: body.expectedGeneration } : {};
    return answer(
      c,
      await linkSubscriptionBinding(access(c), c.var.principal, id, body.accountId, options),
      (binding) => ({ binding }),
    );
  });

  api.post('/owner/bindings/:bindingId/unlink', async (c) => {
    const id = idOf(c, 'bindingId');
    if (!id) return notFound(c);
    const body = await changeBody(c, OwnerUnlinkBody);
    if (body instanceof Response) return body;
    const options = body.expectedGeneration !== undefined ? { expectedGeneration: body.expectedGeneration } : {};
    return answer(c, await unlinkSubscriptionBinding(access(c), c.var.principal, id, options), (binding) => ({
      binding,
    }));
  });

  api.post('/owner/grants/:grantId/revoke', async (c) => {
    const id = idOf(c, 'grantId');
    if (!id) return notFound(c);
    const body = await changeBody(c, OwnerEmptyBody);
    if (body instanceof Response) return body;
    return answer(c, await revokeSubscriptionGrant(access(c), c.var.principal, id), (value) => ({ ...value }));
  });

  // The owner's scheduling policy (ADR 0028): `404 scheduling_disabled` while its flag is off.
  api.get('/owner/scheduling-policy', async (c) => {
    const input = parseQuery(c, OwnerEmptyBody);
    if (input instanceof Response) return input;
    return answer(c, await readSchedulingPolicy(access(c), c.var.principal), (value) => ({ ...value }));
  });

  api.post('/owner/scheduling-policy', async (c) => {
    const body = await changeBody(c, SchedulingPolicyBody);
    if (body instanceof Response) return body;
    return answer(c, await updateSchedulingPolicy(access(c), c.var.principal, body), (value) => ({ ...value }));
  });

  api.post('/owner/clients/revoke', async (c) => {
    const body = await changeBody(c, OwnerClientRevokeBody);
    if (body instanceof Response) return body;
    return answer(c, await revokeSubscriptionClient(access(c), c.var.principal, body.clientId), (value) => ({
      ...value,
    }));
  });

  registerOwnerHistoryRoutes(api);
}
