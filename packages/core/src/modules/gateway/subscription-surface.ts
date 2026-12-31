import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import { logFailure } from '../../observability/log-line.js';
import { STOPPED_BY_OWNER, STOPPED_HINT, STOPPED_MESSAGE } from '../../policy/owner-stop.js';
import type { SubscriptionRefreshStatus } from '../../subscriptions/refresh-port.js';
import { REFRESH_STATUSES } from '../../subscriptions/refresh-port.js';
import {
  FRESHNESS,
  LABEL,
  OPAQUE_REF,
  SLUG,
  SNAPSHOT_STATUSES,
  SOURCE_KINDS,
  WINDOW_KINDS,
  WINDOW_STATUSES,
} from '../../subscriptions/snapshot.js';
import {
  type AccessResult,
  authorizeAccount,
  diagnoseSubscription,
  getAccessRequest,
  listGrantedSubscriptions,
  MAX_AGE_SECONDS_LIMIT,
  readGrantedUsage,
  requestAccess,
  requestDisconnect,
  type SubscriptionAccessContext,
  type SubscriptionAccessError,
} from '../../subscriptions/subscription-access.js';
import { INTENT_KINDS, type SubscriptionIntent } from '../../subscriptions/subscription-intents.js';
import {
  BINDING_STATUSES,
  GRANT_ACCESS,
  MAX_PAGE,
  type AccountUsage as ServiceUsage,
  type SubscriptionAccount,
} from '../../subscriptions/subscription-store.js';
import type { GatewayContext } from './context.js';
import { refuseStopped } from './owner-stop.js';

/**
 * What the subscription MCP tools and the `/api/v1/subscriptions` routes share: their schemas, the
 * operations both run (always through `subscription-access.ts`, never the store), the mapping of the
 * service's refusals to public error codes, and the trusted confirmation page an intent links to.
 */

/** The six subscription tools. */
export const SUBSCRIPTION_TOOL_NAMES = [
  'subscription_list',
  'subscription_usage',
  'subscription_refresh',
  'subscription_connect',
  'subscription_disconnect',
  'subscription_diagnose',
] as const;

/**
 * The console path where the owner reviews and decides an intent (#78 serves it); every
 * `confirmationUrl` is this path under the gateway's public origin, followed by the intent id.
 */
export const CONFIRMATION_PATH = '/console/subscriptions/intents';

/**
 * Most accounts one usage call covers. Each costs four queries (grant, account, samples, audit), so a
 * full call stays inside the 50 D1 queries of one Workers Free invocation with the token check and
 * the gateway load (`gateway-subscriptions.test.ts` counts them).
 */
export const MAX_ACCOUNTS_PER_CALL = 10;
/**
 * Most accounts one refresh call covers. Each costs up to eight queries (the grant check, the
 * account, its audit record and the refresh port's five), so the cap is lower than for usage.
 */
export const MAX_REFRESH_ACCOUNTS_PER_CALL = 5;
/** Most group filters one usage call takes. */
export const MAX_GROUP_FILTERS = 32;

/** The service's access context for this gateway: its flag, clock, decider clients and origins. */
export function subscriptionAccessFor(ctx: GatewayContext): SubscriptionAccessContext {
  const { config } = ctx;
  return {
    db: ctx.db,
    audit: ctx.audit,
    enabled: config.subscriptionsEnabled,
    schedulingEnabled: config.subscriptionSchedulingEnabled,
    now: ctx.now,
    // The console is the only trusted decision surface (#78): `parseConfig` refuses
    // SUBSCRIPTIONS_ENABLED without CONSOLE_OAUTH_CLIENT_ID, so every decision is pinned to it.
    deciderClientIds: config.consoleOAuthClientId ? [config.consoleOAuthClientId] : [],
    gatewayOrigins: [new URL(config.resourceUrl).origin],
    autoConnectDevices: true,
  };
}

/** The page where the owner decides `intentId`, under this gateway's public origin. */
export function confirmationUrl(ctx: GatewayContext, intentId: string): string {
  return `${new URL(ctx.config.resourceUrl).origin}${CONFIRMATION_PATH}/${encodeURIComponent(intentId)}`;
}

// ---------------------------------------------------------------------------------------------
// Errors

/** A refusal of a subscription surface: the service's, plus the surfaces' own. */
export type SurfaceErrorCode =
  | Exclude<SubscriptionAccessError, 'disabled'>
  | 'subscriptions_disabled'
  | 'refresh_unavailable'
  | typeof STOPPED_BY_OWNER
  | 'internal_error';

interface ErrorInfo {
  status: 400 | 403 | 404 | 409 | 500 | 503;
  message: string;
  remediation: string;
}

/**
 * Every refusal's HTTP status (REST) and the message and next step both surfaces give. A missing,
 * another owner's or an ungranted id are one `not_found`, saying nothing about the account.
 */
export const SUBSCRIPTION_ERRORS: Readonly<Record<SurfaceErrorCode, ErrorInfo>> = {
  subscriptions_disabled: {
    status: 404,
    message: 'Subscriptions are not enabled on this instance',
    remediation: 'Ask the operator to set SUBSCRIPTIONS_ENABLED=true.',
  },
  scheduling_disabled: {
    status: 404,
    message: 'Subscription scheduling is not enabled on this instance',
    remediation:
      'Ask the operator to set SUBSCRIPTION_SCHEDULING_ENABLED=true; read quota with subscription_usage meanwhile.',
  },
  principal_not_allowed: {
    status: 403,
    message: 'Only a person, or an agent acting for one, may use subscriptions',
    remediation: 'Sign in as a person; service and enterprise tokens never reach subscription data.',
  },
  insufficient_scope: {
    status: 403,
    message: 'The access token lacks a scope this call needs',
    remediation: 'Sign in again from this client, approve the scopes the message names, then repeat the call.',
  },
  separation_of_duties: {
    status: 403,
    message: 'Only a trusted decision surface may do this',
    remediation: 'Decide on the console with a token that holds subscriptions:manage and no quota or invoke scope.',
  },
  self_approval: {
    status: 403,
    message: 'A client cannot decide its own request',
    remediation: 'Decide the request on the console, signed in with another client.',
  },
  not_found: {
    status: 404,
    message: 'No subscription account, intent or grant with this id is available to this client',
    remediation:
      'List the accounts this client may read with subscription_list; ask the owner for access with subscription_connect.',
  },
  invalid_request: {
    status: 400,
    message: 'A field of the request is invalid',
    remediation: 'Fix the field named in the error and repeat the call.',
  },
  too_many_intents: {
    status: 409,
    message: 'Too many requests are waiting for the owner',
    remediation: 'Wait for the owner to decide a pending request, or for one to expire (10 minutes).',
  },
  expired: {
    status: 409,
    message: 'The request expired before it was decided',
    remediation: 'Ask again with subscription_connect or subscription_disconnect.',
  },
  already_decided: {
    status: 409,
    message: 'The request was already decided',
    remediation: 'Read its decision with intentId.',
  },
  account_required: {
    status: 400,
    message: 'Approving this request needs an account',
    remediation: 'Choose the account to grant.',
  },
  account_mismatch: {
    status: 409,
    message: 'The chosen account is not the one the request names',
    remediation: 'Approve the account the request names, or deny it.',
  },
  provider_mismatch: {
    status: 409,
    message: "The account is not of the request's provider",
    remediation: "Choose an account of the request's provider.",
  },
  identity_mismatch: {
    status: 409,
    message: 'The binding reports another provider identity than the account',
    remediation: 'Link the binding to the account of its own identity.',
  },
  device_not_linked: {
    status: 409,
    message: "The request's device is not linked to the account",
    remediation: 'Link the device to the account first.',
  },
  conflict: {
    status: 409,
    message: 'The record changed while this request was handled',
    remediation: 'Read it again and repeat the call.',
  },
  refresh_unavailable: {
    status: 503,
    message: 'This instance cannot refresh subscription quota on request',
    remediation: 'Read the stored figures with subscription_usage; devices report on their own schedule.',
  },
  [STOPPED_BY_OWNER]: { status: 403, message: STOPPED_MESSAGE, remediation: STOPPED_HINT },
  internal_error: {
    status: 500,
    message: 'The gateway could not complete this call',
    remediation: 'Try again later.',
  },
};

/** A surface refusal: its public code and, from the service, the scopes or field it names. */
export interface SurfaceFailure {
  ok: false;
  code: SurfaceErrorCode;
  scopes?: string[];
  field?: string;
}

export type SurfaceResult<T> = { ok: true; value: T } | SurfaceFailure;

/** The service's refusal as a surface refusal. */
export function failure(result: Extract<AccessResult<unknown>, { ok: false }>): SurfaceFailure {
  return {
    ok: false,
    code: result.error === 'disabled' ? 'subscriptions_disabled' : result.error,
    ...(result.scopes ? { scopes: [...result.scopes] } : {}),
    ...(result.field ? { field: result.field } : {}),
  };
}

/** The message of a refusal, naming the scopes or field the service named. */
export function failureMessage(failed: SurfaceFailure): string {
  const base = SUBSCRIPTION_ERRORS[failed.code].message;
  if (failed.scopes?.length) {
    const joined = failed.scopes.join(' ');
    return failed.code === 'separation_of_duties' ? `${base}: this token holds ${joined}` : `${base}: ${joined}`;
  }
  return failed.field ? `${base}: ${failed.field}` : base;
}

/** The next step of a refusal, naming the scopes to approve where the service named them. */
export function failureRemediation(failed: SurfaceFailure): string {
  if (failed.code === 'insufficient_scope' && failed.scopes?.length) {
    return `Sign in again from this client, approve ${failed.scopes.join(' ')}, then repeat the call.`;
  }
  return SUBSCRIPTION_ERRORS[failed.code].remediation;
}

/**
 * Refusals that concern the caller rather than one account: they answer the whole call. Every
 * other refusal of one account in a multi-account call is listed in `errors` beside the others'
 * results (a partial failure).
 */
const CALLER_REFUSALS: ReadonlySet<SurfaceErrorCode> = new Set([
  'subscriptions_disabled',
  'scheduling_disabled',
  'principal_not_allowed',
  'insufficient_scope',
  'invalid_request',
]);

// ---------------------------------------------------------------------------------------------
// Schemas

const Timestamp = z.string().describe('RFC 3339 UTC timestamp');
export const AccountId = z.string().regex(OPAQUE_REF).describe('Opaque subscription account id from subscription_list');
const IntentId = z
  .string()
  .regex(OPAQUE_REF)
  .describe('Intent id returned by subscription_connect or subscription_disconnect');
const AccessKind = z.enum(GRANT_ACCESS);

export const SubscriptionAccountView = z
  .object({
    id: z.string(),
    provider: z.string(),
    alias: z.string().nullable().describe("The owner's label for the account"),
    plan: z.string().nullable(),
    identity: z
      .enum(['provider', 'manual'])
      .describe('`provider`: matched by a stable provider identity; `manual`: created and linked by the owner'),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .describe('A subscription account the owner granted this client access to');

const UsageWindowView = z.object({
  kind: z.enum(WINDOW_KINDS),
  durationSeconds: z.number().int().nullable(),
  usedPercent: z.number().nullable(),
  remainingPercent: z
    .number()
    .nullable()
    .describe('Null when the provider does not say: unknown quota is never zero or unlimited'),
  resetAt: Timestamp.nullable(),
  status: z.enum(WINDOW_STATUSES),
  freshness: z
    .enum(FRESHNESS)
    .describe('`expired` once resetAt passed, `stale` past maxAgeSeconds since observedAt, else `fresh`'),
  provenance: z.object({
    sourceKind: z.enum(SOURCE_KINDS),
    integration: z.string(),
    bindingId: z.string(),
    observedAt: Timestamp,
    receivedAt: Timestamp,
  }),
});

const UsagePoolView = z.object({
  workspace: z.string().nullable(),
  group: z.string(),
  reporters: z.number().int().describe('Distinct devices or sources that reported this pool; the pool counts once'),
  windows: z.array(UsageWindowView),
});

export const AccountUsageView = z.object({
  account: SubscriptionAccountView,
  pools: z.array(UsagePoolView),
  truncated: z.boolean().describe('True when the oldest stored samples were left out'),
});

export const AccountError = z
  .object({
    accountId: z.string(),
    error: z
      .string()
      .describe(
        "Why this account was not served: `not_found` (missing, another owner's or not granted), `internal_error`, or another refusal of the service for this account such as `conflict`",
      ),
    message: z.string(),
  })
  .describe('One account the call could not serve; the others are still answered');

export const IntentView = z.object({
  id: z.string(),
  kind: z.enum(INTENT_KINDS),
  clientId: z.string(),
  provider: z.string(),
  accountId: z.string().nullable(),
  access: z.array(AccessKind),
  deviceId: z.string().nullable(),
  redirectUri: z.string().nullable(),
  status: z.enum(['pending', 'approved', 'denied', 'expired']),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  decidedAt: Timestamp.nullable(),
});

export const BindingView = z.object({
  id: z.string(),
  deviceId: z.string(),
  provider: z.string(),
  integration: z.string(),
  sourceKind: z.enum(SOURCE_KINDS),
  accountId: z.string().nullable(),
  status: z.enum(BINDING_STATUSES),
  generation: z.number().int(),
  lastStatus: z.enum(SNAPSHOT_STATUSES).nullable(),
  lastObservedAt: Timestamp.nullable(),
  lastReceivedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

const Limit = (max: number, fallback: number) =>
  z.number().int().min(1).max(max).optional().describe(`Page size, 1 to ${max} (default ${fallback})`);
const Offset = z
  .number()
  .int()
  .min(0)
  .max(1_000_000_000)
  .optional()
  .describe('Offset of the page: the nextOffset of the previous answer (default 0)');

export const SubscriptionListInput = z.object({ limit: Limit(MAX_PAGE, 50), offset: Offset }).strict();

export const SubscriptionList = z.object({
  accounts: z.array(SubscriptionAccountView),
  nextOffset: z.number().int().nullable().describe('Offset of the next page, or null on the last one'),
});

export const SubscriptionUsageInput = z
  .object({
    accountIds: z
      .array(AccountId)
      .min(1)
      .max(MAX_ACCOUNTS_PER_CALL)
      .optional()
      .describe(`Accounts to read, at most ${MAX_ACCOUNTS_PER_CALL}; omit to read a page of every granted account`),
    limit: Limit(MAX_ACCOUNTS_PER_CALL, MAX_ACCOUNTS_PER_CALL),
    offset: Offset,
    maxAgeSeconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_AGE_SECONDS_LIMIT)
      .optional()
      .describe(`Age after which a window reads as stale, 1 to ${MAX_AGE_SECONDS_LIMIT} seconds (default 600)`),
    groups: z
      .array(z.string().regex(LABEL))
      .min(1)
      .max(MAX_GROUP_FILTERS)
      .optional()
      .describe('Only pools of these model groups'),
    workspace: z.string().regex(OPAQUE_REF).optional().describe('Only pools of this workspace'),
  })
  .strict();

export const SubscriptionUsage = z.object({
  maxAgeSeconds: z.number().int(),
  accounts: z.array(AccountUsageView),
  errors: z.array(AccountError),
  nextOffset: z
    .number()
    .int()
    .nullable()
    .describe('Offset of the next page of granted accounts (without accountIds), or null'),
});

export const SubscriptionRefreshInput = z
  .object({
    accountIds: z
      .array(AccountId)
      .min(1)
      .max(MAX_REFRESH_ACCOUNTS_PER_CALL)
      .describe(`Accounts to refresh, at most ${MAX_REFRESH_ACCOUNTS_PER_CALL}`),
  })
  .strict();

export const SubscriptionRefreshResult = z.object({
  results: z.array(
    z.object({
      accountId: z.string(),
      status: z
        .enum(REFRESH_STATUSES)
        .describe(
          '`requested`: a source was asked for a newer observation; `coalesced`: one is in flight or recent; `rate_limited`; `offline`: no source reachable; `unsupported`',
        ),
      retryAfterSeconds: z.number().int().optional(),
    }),
  ),
  errors: z.array(AccountError),
});

export const SubscriptionDiagnoseInput = z.object({ accountId: AccountId }).strict();

export const SubscriptionDiagnosis = z.object({
  account: SubscriptionAccountView,
  bindings: z.array(BindingView).describe('Devices or gateway sources linked to the account, oldest first'),
  truncated: z.boolean(),
});

const RedirectUri = z
  .string()
  .max(2048)
  .describe(
    'Where to continue after the decision: an http(s) loopback URL or an https URL on this gateway; the decision page redirects only there',
  );

export const SubscriptionConnectInput = z
  .object({
    provider: z.string().regex(SLUG).optional().describe('Provider slug, such as `codex`; required unless intentId'),
    kind: z
      .enum(['grant', 'connect'])
      .optional()
      .describe(
        '`grant` (default): access to an account the owner has; `connect`: a subscription the owner is connecting now (needs subscriptions:manage)',
      ),
    accountId: AccountId.optional().describe('The account to ask for; omit to let the owner choose'),
    access: z
      .array(AccessKind)
      .min(1)
      .max(GRANT_ACCESS.length)
      .optional()
      .describe('Access to ask for (default read); the token must hold the scope of each'),
    deviceId: z
      .string()
      .regex(OPAQUE_REF)
      .optional()
      .describe('A device whose binding must be linked to the account before it is approved'),
    redirectUri: RedirectUri.optional(),
    intentId: IntentId.optional().describe('Follow an earlier request instead of making a new one'),
  })
  .strict();

export const SubscriptionDisconnectInput = z
  .object({
    accountId: AccountId.optional().describe('The account to disconnect; required unless intentId'),
    redirectUri: RedirectUri.optional(),
    intentId: IntentId.optional().describe('Follow an earlier request instead of making a new one'),
  })
  .strict();

export const SubscriptionIntentResult = z.object({
  intent: IntentView,
  confirmationUrl: z
    .string()
    .nullable()
    .describe('While pending: the page where the owner decides, to open in a browser; null once decided'),
});

/** The REST body of `POST /subscriptions/intents`: the connect tool's input without `intentId`. */
export const NewSubscriptionIntentBody = SubscriptionConnectInput.omit({ intentId: true }).safeExtend({
  provider: z.string().regex(SLUG).describe('Provider slug, such as `codex`'),
});
/** The REST body of `POST /subscriptions/{accountId}/disconnect`. */
export const DisconnectBody = z.object({ redirectUri: RedirectUri.optional() }).strict();

export type UsageInput = z.infer<typeof SubscriptionUsageInput>;
type AccountErrorView = z.infer<typeof AccountError>;
export type IntentResult = z.infer<typeof SubscriptionIntentResult>;

// ---------------------------------------------------------------------------------------------
// Operations

const accountError = (accountId: string, code: SurfaceErrorCode): AccountErrorView => ({
  accountId,
  error: code,
  message: SUBSCRIPTION_ERRORS[code].message,
});

/** A page of the accounts this client may read. */
export async function listSubscriptions(
  ctx: GatewayContext,
  principal: Principal | undefined,
  input: z.infer<typeof SubscriptionListInput>,
): Promise<SurfaceResult<z.infer<typeof SubscriptionList>>> {
  const listed = await listGrantedSubscriptions(subscriptionAccessFor(ctx), principal, input);
  if (!listed.ok) return failure(listed);
  return { ok: true, value: { accounts: listed.value.items, nextOffset: listed.value.nextOffset } };
}

function filterPools(usage: ServiceUsage, input: UsageInput): ServiceUsage {
  if (!input.groups && input.workspace === undefined) return usage;
  const pools = usage.pools.filter(
    (pool) =>
      (!input.groups || input.groups.includes(pool.group)) &&
      (input.workspace === undefined || pool.workspace === input.workspace),
  );
  return { ...usage, pools };
}

/**
 * Stored quota of the named accounts, or of a page of every granted account: never a refresh. An
 * account this client may not read is listed in `errors` beside the others.
 */
export async function readSubscriptionUsage(
  ctx: GatewayContext,
  principal: Principal | undefined,
  input: UsageInput,
): Promise<SurfaceResult<z.infer<typeof SubscriptionUsage>>> {
  if (input.accountIds && (input.limit !== undefined || input.offset !== undefined)) {
    return { ok: false, code: 'invalid_request', field: input.limit !== undefined ? 'limit' : 'offset' };
  }
  const access = subscriptionAccessFor(ctx);
  let ids: string[];
  let nextOffset: number | null = null;
  if (input.accountIds) {
    ids = [...new Set(input.accountIds)];
  } else {
    const listed = await listGrantedSubscriptions(access, principal, {
      limit: input.limit ?? MAX_ACCOUNTS_PER_CALL,
      offset: input.offset ?? 0,
    });
    if (!listed.ok) return failure(listed);
    ids = listed.value.items.map((account) => account.id);
    nextOffset = listed.value.nextOffset;
  }
  const maxAgeSeconds = input.maxAgeSeconds ?? 600;
  const accounts: ServiceUsage[] = [];
  const errors: AccountErrorView[] = [];
  for (const id of ids) {
    const read = await readGrantedUsage(access, principal, id, { maxAgeSeconds });
    if (read.ok) {
      accounts.push(filterPools(read.value, input));
      continue;
    }
    const failed = failure(read);
    if (CALLER_REFUSALS.has(failed.code)) return failed;
    errors.push(accountError(id, failed.code));
  }
  return { ok: true, value: { maxAgeSeconds, accounts, errors, nextOffset } };
}

/**
 * Ask the refresh service for a newer observation of each authorized account. Authorization comes
 * first (`authorizeAccount(..., 'refresh')`), and the port does not authorize again. Without a
 * refresh port (a host that supplies none) the whole call is `refresh_unavailable`, after the
 * caller-level checks: never a per-account error. While the owner's stop holds, nothing is asked of
 * their devices (`stopped_by_owner`).
 */
export async function refreshSubscriptions(
  ctx: GatewayContext,
  principal: Principal | undefined,
  input: z.infer<typeof SubscriptionRefreshInput>,
): Promise<SurfaceResult<z.infer<typeof SubscriptionRefreshResult>>> {
  const access = subscriptionAccessFor(ctx);
  const authorized: SubscriptionAccount[] = [];
  const errors: AccountErrorView[] = [];
  for (const id of [...new Set(input.accountIds)]) {
    const allowed = await authorizeAccount(access, principal, id, 'refresh');
    if (allowed.ok) {
      authorized.push(allowed.value);
      continue;
    }
    const failed = failure(allowed);
    if (CALLER_REFUSALS.has(failed.code)) return failed;
    errors.push(accountError(id, failed.code));
  }
  const port = ctx.subscriptionRefresh;
  if (authorized.length > 0 && (!port || !principal)) return { ok: false, code: 'refresh_unavailable' };
  if (authorized.length > 0 && principal) {
    const stopped = await refuseStopped(ctx, principal, { action: 'gateway.subscription.refresh' });
    if (stopped) return { ok: false, code: STOPPED_BY_OWNER };
  }
  const results: { accountId: string; status: SubscriptionRefreshStatus; retryAfterSeconds?: number }[] = [];
  for (const account of authorized) {
    if (!port || !principal) break;
    try {
      const outcome = await port.refresh({ principal, account, now: ctx.now() });
      results.push({
        accountId: account.id,
        status: outcome.status,
        ...(outcome.retryAfterSeconds !== undefined ? { retryAfterSeconds: outcome.retryAfterSeconds } : {}),
      });
    } catch (error) {
      logFailure('gateway.subscriptions', 'refresh_failed', error);
      errors.push(accountError(account.id, 'internal_error'));
    }
  }
  return { ok: true, value: { results, errors } };
}

/** Binding and source health of one account. */
export async function diagnoseAccount(
  ctx: GatewayContext,
  principal: Principal | undefined,
  accountId: string,
): Promise<SurfaceResult<z.infer<typeof SubscriptionDiagnosis>>> {
  const diagnosed = await diagnoseSubscription(subscriptionAccessFor(ctx), principal, accountId);
  return diagnosed.ok ? { ok: true, value: { ...diagnosed.value } } : failure(diagnosed);
}

/** The intent with the page that decides it, while it waits. */
export function intentResult(ctx: GatewayContext, intent: SubscriptionIntent): IntentResult {
  return { intent, confirmationUrl: intent.status === 'pending' ? confirmationUrl(ctx, intent.id) : null };
}

/** Ask the owner for access (a `grant` or `connect` intent). */
export async function requestSubscriptionAccess(
  ctx: GatewayContext,
  principal: Principal | undefined,
  input: Omit<z.infer<typeof SubscriptionConnectInput>, 'intentId'> & { provider: string },
): Promise<SurfaceResult<IntentResult>> {
  const requested = await requestAccess(subscriptionAccessFor(ctx), principal, {
    kind: input.kind ?? 'grant',
    provider: input.provider,
    access: input.access ?? ['read'],
    ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
    ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
    ...(input.redirectUri !== undefined ? { redirectUri: input.redirectUri } : {}),
  });
  return requested.ok ? { ok: true, value: intentResult(ctx, requested.value) } : failure(requested);
}

/** Ask the owner to disconnect one of their accounts (a `disconnect` intent). */
export async function requestSubscriptionDisconnect(
  ctx: GatewayContext,
  principal: Principal | undefined,
  accountId: string,
  redirectUri: string | undefined,
): Promise<SurfaceResult<IntentResult>> {
  const requested = await requestDisconnect(subscriptionAccessFor(ctx), principal, accountId, {
    ...(redirectUri !== undefined ? { redirectUri } : {}),
  });
  return requested.ok ? { ok: true, value: intentResult(ctx, requested.value) } : failure(requested);
}

/** The requesting client follows one of its intents. */
export async function followIntent(
  ctx: GatewayContext,
  principal: Principal | undefined,
  intentId: string,
): Promise<SurfaceResult<IntentResult>> {
  const read = await getAccessRequest(subscriptionAccessFor(ctx), principal, intentId);
  return read.ok ? { ok: true, value: intentResult(ctx, read.value) } : failure(read);
}
