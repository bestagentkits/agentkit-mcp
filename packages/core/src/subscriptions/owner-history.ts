import { durableCommit } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { batchChanges } from '../store/sql.js';
import {
  type AccountHistory,
  costStatement,
  deleteHistoryStatement,
  getCost,
  getHistorySettings,
  type HistorySettings,
  type HistorySettingsPatch,
  invalidCostField,
  invalidSettingsField,
  loadHistorySettings,
  readHistory,
  type SubscriptionCost,
  type SubscriptionCostInput,
  settingsStatements,
} from './history-store.js';
import { type AlertFilter, alertsDue, evaluateAlerts, listAlerts, type QuotaAlert } from './quota-alerts.js';
import {
  type AccessResult,
  deciderGate,
  deny,
  note,
  refuse,
  type SubscriptionAccessContext,
} from './subscription-access.js';
import { getAccount, MAX_PAGE } from './subscription-store.js';

/**
 * The owner's quota history, alerts and subscription cost on the trusted decision surface (#80).
 * Every call passes the decider gate of `subscription-access.ts` (a person holding
 * `subscriptions:manage` and no quota, `subscriptions:report` or `mcp:invoke` scope, through the
 * pinned console client), exactly as the owner's other reads; no grant, read scope or MCP tool
 * reaches this data, so an agent that may read current quota never reads its history or alerts.
 * Changes commit with their durable audit record, which carries booleans, counts and ids only, never
 * a figure or an amount; reads are recorded best effort.
 */

const DAY_MS = 86_400_000;

/** Why one account's history holds no local estimate. */
export const LOCAL_ESTIMATE_UNAVAILABLE =
  'subscriptions/v1 carries no local usage estimate: devices report the provider windows only';

/**
 * One account's history, kept apart from what the owner pays and from any local estimate: three
 * sources that are never added together or substituted for each other.
 */
export interface OwnerAccountHistory {
  accountId: string;
  settings: HistorySettings;
  /** Start of the period read (bounded by the retention). */
  since: string;
  /** What the provider reported through the owner's devices, bucketed, per window. */
  providerReported: AccountHistory;
  /** What the owner said they pay for the subscription, or null; never derived from usage. */
  subscriptionCost: SubscriptionCost | null;
  /** A local usage estimate: none is reported today, so it is always unavailable. */
  localEstimate: { available: false; reason: string };
}

async function ownerGate(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  action: string,
  target?: string,
): Promise<AccessResult<never> | null> {
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, action, denied ?? deny('principal_not_allowed'), target);
  return null;
}

/** The owner's history and alert settings. One query. */
export async function readOwnerHistorySettings(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
): Promise<AccessResult<HistorySettings>> {
  const refused = await ownerGate(ctx, decider, 'owner.read');
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  return { ok: true, value: await getHistorySettings(ctx.db, decider.subject) };
}

/**
 * The owner changes their history and alert settings. Turning history off deletes every stored
 * sample and turning alerts off every alert, in the same batch as the change and its record. A
 * change that changes nothing (an empty body, or the values already stored) writes nothing and
 * answers the current settings.
 */
export async function updateOwnerHistorySettings(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  patch: HistorySettingsPatch,
): Promise<AccessResult<HistorySettings>> {
  const action = 'history.settings';
  const refused = await ownerGate(ctx, decider, action);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const field = invalidSettingsField(patch);
  if (field) return deny('invalid_request', { field });
  const owner = decider.subject;
  const current = await getHistorySettings(ctx.db, owner);
  const next = {
    historyEnabled: patch.historyEnabled ?? current.historyEnabled,
    alertsEnabled: patch.alertsEnabled ?? current.alertsEnabled,
    retentionDays: patch.retentionDays ?? current.retentionDays,
    lowQuotaPercent: patch.lowQuotaPercent ?? current.lowQuotaPercent,
  };
  const unchanged =
    next.historyEnabled === current.historyEnabled &&
    next.alertsEnabled === current.alertsEnabled &&
    next.retentionDays === current.retentionDays &&
    next.lowQuotaPercent === current.lowQuotaPercent;
  if (unchanged) return { ok: true, value: current };
  const now = ctx.now();
  await durableCommit(ctx.db, ctx.audit, decider, {
    action: `gateway.subscription.${action}`,
    outcome: 'success',
    detail: {
      historyEnabled: next.historyEnabled,
      alertsEnabled: next.alertsEnabled,
      retentionDays: next.retentionDays,
      lowQuotaPercent: next.lowQuotaPercent,
    },
  })(settingsStatements(ctx.db, owner, next, now));
  return { ok: true, value: { ...next, updatedAt: new Date(now).toISOString() } };
}

/**
 * One of the owner's accounts' history over the last `days` (at most the retention), with the
 * owner-entered cost beside it. Four queries. History that is off reads as empty, never as zero. A
 * long period is answered whole at a coarser step (`providerReported.stepSeconds`).
 */
export async function readOwnerAccountHistory(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  accountId: string,
  options: { days?: number } = {},
): Promise<AccessResult<OwnerAccountHistory>> {
  const refused = await ownerGate(ctx, decider, 'owner.read', accountId);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const owner = decider.subject;
  const account = await getAccount(ctx.db, owner, accountId);
  if (!account) return refuse(ctx, decider, 'owner.read', deny('not_found'), accountId);
  const settings = await getHistorySettings(ctx.db, owner);
  const days = Math.min(options.days ?? settings.retentionDays, settings.retentionDays);
  const now = ctx.now();
  const since = now - days * DAY_MS;
  const providerReported = settings.historyEnabled
    ? await readHistory(ctx.db, owner, accountId, now, days)
    : { series: [], stepSeconds: 0, truncated: false };
  const subscriptionCost = await getCost(ctx.db, owner, accountId);
  await note(ctx, decider, 'owner.read', 'allowed', accountId, {
    view: 'history',
    series: providerReported.series.length,
  });
  return {
    ok: true,
    value: {
      accountId,
      settings,
      since: new Date(since).toISOString(),
      providerReported,
      subscriptionCost,
      localEstimate: { available: false, reason: LOCAL_ESTIMATE_UNAVAILABLE },
    },
  };
}

/** The owner deletes their stored history, of one account or of all; the setting stays as it is. */
export async function deleteOwnerHistory(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  options: { accountId?: string } = {},
): Promise<AccessResult<{ deleted: number }>> {
  const action = 'history.delete';
  const refused = await ownerGate(ctx, decider, action, options.accountId);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const results = await durableCommit(ctx.db, ctx.audit, decider, {
    action: `gateway.subscription.${action}`,
    outcome: 'success',
    ...(options.accountId ? { target: options.accountId } : {}),
    detail: { scope: options.accountId ? 'account' : 'all' },
  })([deleteHistoryStatement(ctx.db, decider.subject, options.accountId)]);
  return { ok: true, value: { deleted: batchChanges(results[0]) } };
}

/**
 * The owner states (or, with null, clears) what they pay for one of their accounts. The amount is
 * the owner's own figure: it is never added to provider-reported usage and never audited.
 */
export async function setOwnerAccountCost(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  accountId: string,
  cost: SubscriptionCostInput | null,
): Promise<AccessResult<{ subscriptionCost: SubscriptionCost | null }>> {
  const action = 'account.cost';
  const refused = await ownerGate(ctx, decider, action, accountId);
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  if (cost) {
    const field = invalidCostField(cost);
    if (field) return deny('invalid_request', { field });
  }
  const owner = decider.subject;
  if (!(await getAccount(ctx.db, owner, accountId))) return refuse(ctx, decider, action, deny('not_found'), accountId);
  const now = ctx.now();
  const results = await durableCommit(ctx.db, ctx.audit, decider, {
    action: `gateway.subscription.${action}`,
    outcome: 'success',
    target: accountId,
    detail: { cleared: cost === null },
  })([costStatement(ctx.db, owner, accountId, cost, now)], {
    applied: (batch) => cost === null || batchChanges(batch[0]) > 0,
  });
  // The account was deleted between the check and the write: nothing was stored.
  if (cost && batchChanges(results[0]) === 0) return refuse(ctx, decider, action, deny('not_found'), accountId);
  return {
    ok: true,
    value: { subscriptionCost: cost ? { ...cost, updatedAt: new Date(now).toISOString() } : null },
  };
}

/**
 * The owner's quota alerts, evaluated against stored state first while alerts are on (at most
 * {@link MAX_PAGE} per page). An evaluation writes alert rows, so this read evaluates at most once a
 * minute per owner (`alertsDue`); a read in between lists what is stored. With alerts off nothing is
 * evaluated or kept, and the list is empty.
 */
export async function listOwnerAlerts(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  options: { status?: AlertFilter; limit?: number; offset?: number } = {},
): Promise<AccessResult<{ enabled: boolean; alerts: QuotaAlert[]; nextOffset: number | null }>> {
  const refused = await ownerGate(ctx, decider, 'owner.read');
  if (refused || !decider) return refused ?? deny('principal_not_allowed');
  const owner = decider.subject;
  const { settings, alertsEvaluatedAt } = await loadHistorySettings(ctx.db, owner);
  if (!settings.alertsEnabled) return { ok: true, value: { enabled: false, alerts: [], nextOffset: null } };
  const now = ctx.now();
  if (alertsDue(alertsEvaluatedAt, now)) await evaluateAlerts(ctx.db, owner, now, settings.lowQuotaPercent);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), MAX_PAGE);
  const page = await listAlerts(ctx.db, owner, {
    status: options.status ?? 'open',
    limit,
    offset: options.offset ?? 0,
  });
  await note(ctx, decider, 'owner.read', 'allowed', undefined, { view: 'alerts', count: page.items.length });
  return { ok: true, value: { enabled: true, alerts: page.items, nextOffset: page.nextOffset } };
}
