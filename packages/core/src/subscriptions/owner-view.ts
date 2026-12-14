import type { Principal } from '../auth/principal.js';
import { DEFAULT_FRESH_SECONDS } from './snapshot.js';
import {
  type AccessResult,
  deciderGate,
  deny,
  MAX_AGE_SECONDS_LIMIT,
  note,
  refuse,
  reviewAccessRequest,
  type SubscriptionAccessContext,
} from './subscription-access.js';
import { listOpenIntents, publicIntent, type SubscriptionIntent } from './subscription-intents.js';
import {
  type AccountUsage,
  getAccount,
  listAccounts,
  listBindings,
  listGrants,
  MAX_PAGE,
  type Page,
  readUsage,
  type SubscriptionAccount,
  type SubscriptionBinding,
  type SubscriptionGrant,
} from './subscription-store.js';

/**
 * The owner's own view of their subscriptions on the trusted decision surface (the console):
 * accounts with their stored quota, devices (bindings), the clients granted access, and the
 * pending consent intents. Every read passes exactly the gate of a decision ({@link deciderGate}: a
 * person holding `subscriptions:manage` and no quota, `subscriptions:report` or `mcp:invoke` scope,
 * through the pinned decider client) and needs no grant, because the owner reads their own data
 * there rather than a client's. The decider token never holds a quota scope, so an agent's token
 * never reaches these reads, and a client's grant never widens them. Reads are recorded best effort
 * as `gateway.subscription.owner.read` with ids and counts only; they never refresh.
 */

/** Most accounts one owner usage page covers: each costs two queries, as a granted usage read does. */
export const MAX_OWNER_USAGE_PAGE = 10;

/** One account as the owner sees it on the decision surface. */
export interface OwnerAccount {
  usage: AccountUsage;
  /** Every binding linked to the account, oldest first, at most {@link MAX_PAGE}. */
  bindings: SubscriptionBinding[];
  /** The active grants on the account, oldest first, at most {@link MAX_PAGE}. */
  grants: SubscriptionGrant[];
  /** True when either list was cut at {@link MAX_PAGE}. */
  truncated: boolean;
}

function maxAgeOf(value: number | undefined): number | null {
  const maxAge = value ?? DEFAULT_FRESH_SECONDS;
  return Number.isInteger(maxAge) && maxAge >= 1 && maxAge <= MAX_AGE_SECONDS_LIMIT ? maxAge : null;
}

/** The decision surface's gate for an owner read; null when it passes. */
async function ownerGate<T>(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  target?: string,
): Promise<AccessResult<T> | null> {
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, 'owner.read', denied ?? deny('principal_not_allowed'), target);
  return null;
}

/**
 * One of the owner's accounts for a change on the decision surface (a refresh asked by the owner),
 * after the decider gate; `not_found` for a missing or another owner's id.
 */
export async function authorizeOwnerAccount(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  accountId: string,
  action: string,
): Promise<AccessResult<SubscriptionAccount>> {
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, action, denied ?? deny('principal_not_allowed'), accountId);
  const account = await getAccount(ctx.db, decider.subject, accountId);
  if (!account) return refuse(ctx, decider, action, deny('not_found'), accountId);
  return { ok: true, value: account };
}

/**
 * A page of the owner's accounts, oldest first, each with its quota merged from stored snapshots.
 * At most {@link MAX_OWNER_USAGE_PAGE} accounts: one query for the page and two per account.
 */
export async function listOwnerUsage(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  options: { limit?: number; offset?: number; maxAgeSeconds?: number; provider?: string } = {},
): Promise<AccessResult<{ maxAgeSeconds: number; accounts: AccountUsage[]; nextOffset: number | null }>> {
  const refused = await ownerGate<never>(ctx, decider);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const maxAge = maxAgeOf(options.maxAgeSeconds);
  if (maxAge === null) return deny('invalid_request', { field: 'maxAgeSeconds' });
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? MAX_OWNER_USAGE_PAGE), 1), MAX_OWNER_USAGE_PAGE);
  const owner = decider.subject;
  const now = ctx.now();
  const page = await listAccounts(ctx.db, owner, {
    limit,
    offset: options.offset ?? 0,
    provider: options.provider,
  });
  const accounts: AccountUsage[] = [];
  for (const account of page.items) {
    // An account deleted between the page and its read is left out, as if it was never listed.
    const usage = await readUsage(ctx.db, owner, account.id, now, maxAge * 1000);
    if (usage) accounts.push(usage);
  }
  await note(ctx, decider, 'owner.read', 'allowed', undefined, { view: 'usage', count: accounts.length });
  return { ok: true, value: { maxAgeSeconds: maxAge, accounts, nextOffset: page.nextOffset } };
}

/** One of the owner's accounts with its quota, its devices and the clients granted on it. Five queries. */
export async function readOwnerAccount(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  accountId: string,
  options: { maxAgeSeconds?: number } = {},
): Promise<AccessResult<OwnerAccount>> {
  const refused = await ownerGate<never>(ctx, decider, accountId);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const maxAge = maxAgeOf(options.maxAgeSeconds);
  if (maxAge === null) return deny('invalid_request', { field: 'maxAgeSeconds' });
  const owner = decider.subject;
  const usage = await readUsage(ctx.db, owner, accountId, ctx.now(), maxAge * 1000);
  if (!usage) return refuse(ctx, decider, 'owner.read', deny('not_found'), accountId);
  const bindings = await listBindings(ctx.db, owner, { accountId, limit: MAX_PAGE });
  const grants = await listGrants(ctx.db, owner, { accountId, limit: MAX_PAGE });
  await note(ctx, decider, 'owner.read', 'allowed', accountId, {
    view: 'account',
    bindings: bindings.items.length,
    grants: grants.items.length,
  });
  return {
    ok: true,
    value: {
      usage,
      bindings: bindings.items,
      grants: grants.items,
      truncated: bindings.nextOffset !== null || grants.nextOffset !== null,
    },
  };
}

/** A page of every binding (device or source) of the owner, linked or not, oldest first. */
export async function listOwnerBindings(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  options: { limit?: number; offset?: number } = {},
): Promise<AccessResult<Page<SubscriptionBinding>>> {
  const refused = await ownerGate<never>(ctx, decider);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const page = await listBindings(ctx.db, decider.subject, options);
  await note(ctx, decider, 'owner.read', 'allowed', undefined, { view: 'bindings', count: page.items.length });
  return { ok: true, value: page };
}

/** A page of the owner's active grants on every account, oldest first, for grant review. */
export async function listOwnerGrants(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  options: { limit?: number; offset?: number } = {},
): Promise<AccessResult<Page<SubscriptionGrant>>> {
  const refused = await ownerGate<never>(ctx, decider);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const page = await listGrants(ctx.db, decider.subject, options);
  await note(ctx, decider, 'owner.read', 'allowed', undefined, { view: 'grants', count: page.items.length });
  return { ok: true, value: page };
}

/**
 * A page of the owner's accounts without their quota, oldest first, optionally of one provider: the
 * accounts to choose from when linking a device or approving a pairing. One query.
 */
export async function listOwnerAccounts(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  options: { limit?: number; offset?: number; provider?: string } = {},
): Promise<AccessResult<Page<SubscriptionAccount>>> {
  const refused = await ownerGate<never>(ctx, decider);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const page = await listAccounts(ctx.db, decider.subject, options);
  await note(ctx, decider, 'owner.read', 'allowed', undefined, { view: 'accounts', count: page.items.length });
  return { ok: true, value: page };
}

/**
 * A page of the owner's open consent intents, newest first: the undecided, unexpired ones, and each
 * approved disconnect whose account still exists, so an interrupted disconnect can be finished.
 */
export async function listOwnerIntents(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  options: { limit?: number; offset?: number } = {},
): Promise<AccessResult<Page<SubscriptionIntent>>> {
  const refused = await ownerGate<never>(ctx, decider);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const page = await listOpenIntents(ctx.db, decider.subject, ctx.now(), options);
  await note(ctx, decider, 'owner.read', 'allowed', undefined, { view: 'intents', count: page.items.length });
  return { ok: true, value: { items: page.items.map(publicIntent), nextOffset: page.nextOffset } };
}

/** An intent as the owner reviews it before deciding, with the accounts the decision can concern. */
export interface OwnerIntentReview {
  intent: SubscriptionIntent;
  /** The account the intent names, or null when it names none (or it is gone). */
  account: SubscriptionAccount | null;
  /**
   * When the intent names no account and is still pending: the owner's accounts of its provider,
   * oldest first, at most {@link MAX_PAGE}, to choose from; empty otherwise.
   */
  candidates: SubscriptionAccount[];
  /**
   * True for an approved `disconnect` whose account still exists: its deletion did not commit after
   * the decision did, and approving it again finishes it.
   */
  unfinishedDisconnect: boolean;
}

/**
 * The owner reviews an intent of any kind ({@link reviewAccessRequest}: the decider gate, never the
 * client that asked), with the account it names or the accounts it could be approved for. At most
 * three queries after the gate's.
 */
export async function reviewOwnerIntent(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  intentId: string,
): Promise<AccessResult<OwnerIntentReview>> {
  const reviewed = await reviewAccessRequest(ctx, decider, intentId);
  if (!reviewed.ok || !decider) return reviewed as AccessResult<never>;
  const intent = reviewed.value;
  const owner = decider.subject;
  const account = intent.accountId ? await getAccount(ctx.db, owner, intent.accountId) : null;
  const candidates =
    intent.accountId === null && intent.status === 'pending'
      ? (await listAccounts(ctx.db, owner, { provider: intent.provider, limit: MAX_PAGE })).items
      : [];
  const unfinishedDisconnect = intent.kind === 'disconnect' && intent.status === 'approved' && account !== null;
  await note(ctx, decider, 'intent.review', 'allowed', intentId, { kind: intent.kind, candidates: candidates.length });
  return { ok: true, value: { intent, account, candidates, unfinishedDisconnect } };
}
