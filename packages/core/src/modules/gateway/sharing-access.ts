import type { CallToolResult } from '@modelcontextprotocol/server';
import type { RestCallControls } from '../../apivault/call-controls.js';
import { constraintSchema } from '../../apivault/sharing-constraints.js';
import {
  type LimitScope,
  parseSharedServerName,
  sharedServerName,
  type WorkspaceRole,
  type WorkspaceShare,
} from '../../apivault/sharing-model.js';
import { createSharingStore, type MemberShare } from '../../apivault/sharing-store.js';
import type { Principal } from '../../auth/principal.js';
import {
  type CatalogTool,
  policyRow,
  type VisibleSummary,
  type VisibleTool,
  type visibleSummaries,
  visibleTools,
} from '../../catalog/index.js';
import { decide, evaluatePolicy, type PolicyRule } from '../../policy/evaluate.js';
import { toolError } from '../../tools/tool-results.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import type { GatewayContext } from './context.js';
import { consumeOwnerBudget, releaseOwnerBudget, windowRetryAfter } from './rate-limit.js';
import { validateArguments } from './schema-validate.js';

/**
 * How a member reaches a shared REST collection (ADR 0039). Every function here reads the member's
 * rights live: the share, the workspace, the member's own row and the share owner's row in one
 * query, so a member removed (or a right taken away) a moment ago is refused by the next call,
 * search, listing or direct (pinned) tool call, with no cache to outlive the change.
 */

/** A shared server as one member reaches it now. */
export interface SharedTarget {
  /** The server name the member uses: `S_<workspace>_<share>`. */
  name: string;
  access: MemberShare;
  /** The share owner's connection (enabled, `rest`). */
  connection: UpstreamConnection;
}

/** Whether a principal may hold workspace rights at all: a person, or an agent acting for one. */
function canBeMember(principal: Principal): boolean {
  return principal.kind === 'user' || principal.kind === 'delegated';
}

export function sharingOn(ctx: GatewayContext): boolean {
  return ctx.config.apiVaultEnabled && ctx.config.apiVaultSharingEnabled;
}

export function holds(access: MemberShare, role: WorkspaceRole): boolean {
  return access.roles.includes(role);
}

/** Whether the share puts this operation into the workspace. */
export function shareCovers(share: WorkspaceShare, toolName: string): boolean {
  return share.operations === null || share.operations.includes(toolName);
}

/**
 * The shared server a member names, or null when sharing is off, the name is not a shared server
 * name, the caller is not a person (or an agent for one) who is a member now, or the share's
 * connection is gone or disabled. One query for the membership, one for the connection.
 */
export async function resolveSharedServer(
  ctx: GatewayContext,
  principal: Principal,
  name: string,
): Promise<SharedTarget | null> {
  if (!sharingOn(ctx) || !canBeMember(principal)) return null;
  const parsed = parseSharedServerName(name);
  if (!parsed) return null;
  const access = await createSharingStore(ctx.db, ctx.now).resolve(principal.subject, parsed.slug, parsed.share);
  if (!access) return null;
  const connection = await ctx.connections.get(access.share.owner, access.share.connectionId);
  if (!connection?.enabled || connection.kind !== 'rest') return null;
  return { name, access, connection };
}

/** Every shared server the member reaches now, with its connection (bounded by the member cap). */
export async function memberSharedServers(ctx: GatewayContext, principal: Principal): Promise<SharedTarget[]> {
  if (!sharingOn(ctx) || !canBeMember(principal)) return [];
  const shares = await createSharingStore(ctx.db, ctx.now).memberShares(principal.subject);
  const targets: SharedTarget[] = [];
  for (const access of shares) {
    const connection = await ctx.connections.get(access.share.owner, access.share.connectionId);
    if (!connection?.enabled || connection.kind !== 'rest') continue;
    targets.push({ name: sharedServerName(access.workspace.slug, access.share.name), access, connection });
  }
  return targets;
}

/**
 * The shared tools the member may discover on `targets`: the owner's visible catalog rows of each
 * shared connection that the share covers and the owner's `discover` policies allow, named by the
 * shared server. One catalog query and one policy query per target. `read` without the schemas is
 * enough to search and list.
 */
export async function sharedVisibleTools(ctx: GatewayContext, targets: readonly SharedTarget[]): Promise<VisibleTool[]>;
export async function sharedVisibleTools(
  ctx: GatewayContext,
  targets: readonly SharedTarget[],
  read: typeof visibleSummaries,
): Promise<VisibleSummary[]>;
export async function sharedVisibleTools(
  ctx: GatewayContext,
  targets: readonly SharedTarget[],
  read: typeof visibleSummaries = visibleTools,
): Promise<VisibleSummary[]> {
  const out: VisibleSummary[] = [];
  for (const target of targets) {
    const owner = target.access.share.owner;
    const { results: rules } = await ctx.db
      .prepare("SELECT id, level, target, action, effect FROM policies WHERE owner = ? AND action = 'discover'")
      .bind(owner)
      .all<PolicyRule>();
    for (const entry of await read(ctx.db, owner, target.connection.id)) {
      if (!shareCovers(target.access.share, entry.tool.name)) continue;
      if (decide({ subject: owner, action: 'discover', tool: policyRow(entry.tool) }, rules).effect !== 'allow')
        continue;
      out.push({ tool: entry.tool, connectionName: target.name });
    }
  }
  return out;
}

/** Whether the owner's `discover` policies let members see this shared tool. One query. */
export async function sharedDiscoverable(ctx: GatewayContext, target: SharedTarget, tool: CatalogTool) {
  if (!shareCovers(target.access.share, tool.name)) return false;
  const owner = target.access.share.owner;
  const decision = await evaluatePolicy(ctx.db, { subject: owner, action: 'discover', tool: policyRow(tool) });
  return decision.effect === 'allow';
}

/**
 * The share's checks of one call that need no counter and send nothing, before any approval is
 * requested: the caller holds `caller`, its agent (OAuth client) is allowed, the arguments meet
 * the operation's parameter constraints, and the pages it asks for fit the data limit.
 */
export function checkSharedCall(
  target: SharedTarget,
  principal: Principal,
  tool: CatalogTool,
  args: Record<string, unknown>,
  controls: RestCallControls | undefined,
): CallToolResult | null {
  const { share } = target.access;
  if (!holds(target.access, 'caller')) {
    return toolError(
      'share_forbidden',
      'Your role in this workspace does not let you call its shared operations',
      'Ask a workspace admin for the caller role.',
    );
  }
  const limits = share.limits;
  if (limits.agents && !limits.agents.includes(principal.clientId)) {
    return limitRefusal('agent', 'This agent (OAuth client) may not call the operations of this share');
  }
  const constraints = limits.parameters?.[tool.name];
  if (constraints) {
    const check = validateArguments(constraintSchema(constraints, tool.inputSchema as Record<string, unknown>), args);
    if (!check.ok) {
      return limitRefusal(
        'parameter',
        check.code === 'invalid_arguments'
          ? `Argument ${check.path === '' ? '(root)' : `"${check.path}"`} is outside what this share allows`
          : 'The share constraint on these arguments cannot be checked safely',
      );
    }
  }
  const pages = 1 + (controls?.page?.follow ?? 0);
  if (limits.data?.maxPages !== undefined && pages > limits.data.maxPages) {
    return limitRefusal('pages', `This share allows at most ${limits.data.maxPages} pages per call`);
  }
  return null;
}

function limitRefusal(limit: string, message: string, extra: Record<string, number | boolean> = {}): CallToolResult {
  return toolError('share_limit_exceeded', message, 'Nothing was sent. Stay within the workspace limits.', {
    limit,
    ...extra,
  });
}

/** The counter key of a limit kept per workspace, member or member and agent. */
function scopeKey(shareId: string, per: LimitScope, principal: Principal): string {
  const who =
    per === 'workspace' ? '*' : per === 'member' ? principal.subject : `${principal.subject}#${principal.clientId}`;
  return `api-share:${shareId}:${per}:${who}`;
}

interface Taken {
  key: string;
  bucket: string;
  rule: { windowMs: number; limit: number };
  units: number;
  at: number;
}

/**
 * Consume the share's counted limits for one call about to be sent: the rate, every count window
 * and the cost budget, each with one atomic conditional upsert (the rate limiter's), so parallel
 * calls can never pass a limit. A refusal gives back what this call already took and nothing is
 * sent; `release` gives everything back when the call is refused later, before sending.
 */
export async function consumeShareLimits(
  ctx: GatewayContext,
  target: SharedTarget,
  principal: Principal,
  toolName: string,
): Promise<{ ok: true; release: () => Promise<void> } | { ok: false; result: CallToolResult }> {
  const { share } = target.access;
  const limits = share.limits;
  const at = ctx.now();
  const wanted: Array<Taken & { kind: string }> = [];
  if (limits.rate) {
    wanted.push({
      kind: 'rate',
      key: scopeKey(share.id, limits.rate.per, principal),
      bucket: 'api_share_rate',
      rule: { windowMs: 60_000, limit: limits.rate.perMinute },
      units: 1,
      at,
    });
  }
  // Two windows of the same length and scope keep separate counters (each counts a call once): the
  // first keeps the plain key, a later one its rank among those windows, so changing a window's
  // maximum keeps its count.
  const sameWindow = new Map<string, number>();
  for (const count of limits.count ?? []) {
    const base = scopeKey(share.id, count.per, principal);
    const shape = `${count.per}/${count.windowSeconds}`;
    const rank = sameWindow.get(shape) ?? 0;
    sameWindow.set(shape, rank + 1);
    wanted.push({
      kind: 'count',
      key: rank === 0 ? base : `${base}#${rank}`,
      bucket: 'api_share_count',
      rule: { windowMs: count.windowSeconds * 1000, limit: count.max },
      units: 1,
      at,
    });
  }
  if (limits.cost) {
    const weight = limits.cost.weights?.[toolName] ?? limits.cost.defaultWeight;
    if (weight > 0) {
      wanted.push({
        kind: 'cost',
        key: scopeKey(share.id, limits.cost.per, principal),
        bucket: 'api_share_cost',
        rule: { windowMs: limits.cost.windowSeconds * 1000, limit: limits.cost.budget },
        units: weight,
        at,
      });
    }
  }
  const taken: Taken[] = [];
  const release = async () => {
    for (const item of taken.splice(0)) {
      await releaseOwnerBudget(ctx.db, item.key, item.bucket, item.rule, item.at, item.units);
    }
  };
  for (const item of wanted) {
    if (await consumeOwnerBudget(ctx.db, item.key, item.bucket, item.rule, item.at, item.units)) {
      taken.push(item);
      continue;
    }
    await release();
    const messages: Record<string, string> = {
      rate: `This share allows ${item.rule.limit} calls per minute`,
      count: `This share allows ${item.rule.limit} calls per ${item.rule.windowMs / 1000} seconds`,
      cost: `This call would pass the share's cost budget of ${item.rule.limit} per ${item.rule.windowMs / 1000} seconds`,
    };
    return {
      ok: false,
      result: limitRefusal(item.kind, messages[item.kind] ?? 'A share limit was reached', {
        retryable: true,
        retryAfterSeconds: windowRetryAfter(at, item.rule.windowMs),
      }),
    };
  }
  return { ok: true, release };
}
