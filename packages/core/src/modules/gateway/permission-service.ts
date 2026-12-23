import { recordWithChange, type SqlGuard } from '../../audit/audit.js';
import type { Principal } from '../../auth/principal.js';
import type { PolicyRule } from '../../policy/evaluate.js';
import { stopStatement } from '../../policy/owner-stop.js';
import {
  callsAutomatically,
  choiceStatement,
  chosenStatement,
  type PermissionChoice,
  upcomingSwitch,
} from '../../policy/permission-choice.js';
import {
  type OverrideMode,
  overrideEffect,
  overrideModeOf,
  type PermissionMode,
  permissionModeOf,
} from '../../policy/permission-mode.js';
import { batchChanges, batchRows, type SqlStatement } from '../../store/sql.js';
import type { GatewayContext } from './context.js';
import { MAX_POLICIES_PER_OWNER } from './limits.js';
import { serviceClientsPageUrl } from './service-access.js';
import { budgetScope } from './service-tenants.js';

/**
 * The owner's permission mode and its connection and tool overrides, read and changed the same way by
 * the management API and the `permission_mode` tool. Every change only rewrites the owner's own
 * `invoke` rules at one level and target, and the stored mode choice (ADR 0050), in one batch with its
 * audit record.
 */

export interface Override {
  level: 'connection' | 'tool';
  connectionId: string;
  tool: string | null;
  mode: OverrideMode;
  policyIds: string[];
}

export interface Permissions {
  mode: PermissionMode | 'custom';
  source: 'chosen' | 'preset';
  upcoming: { mode: 'allow_all'; at: number | null } | null;
  userPolicyIds: string[];
  overrides: Override[];
  /** REST environments with an Auto rule: their calls run without asking under Review too, unless a stricter rule holds them. */
  autoEnvironments: { connectionId: string; environmentId: string }[];
  /** When the person stopped every agent (ADR 0061), or null while agents may work. */
  stoppedAt: number | null;
  /** The account page where a person changes the mode; null on an instance with its own issuer or page. */
  settingsUrl: string | null;
}

/** The AgentKit account page of the permission mode, or null when this instance does not use it. */
export function permissionsPageUrl(ctx: GatewayContext): string | null {
  const { approvalPageUrl, issuer } = ctx.config;
  return approvalPageUrl === `${issuer}/account/mcp/approvals` ? `${issuer}/account/mcp/permissions` : null;
}

/** {@link Permissions} with what decides whether a change alters anything. */
export interface PermissionState {
  permissions: Permissions;
  /** Effects of the account-wide `invoke` rules. */
  accountEffects: ReadonlySet<string>;
  /** Whether a choice is stored, so no preset or announced switch applies. */
  choiceStored: boolean;
}

/** The caller's {@link Permissions}. */
export async function readPermissions(ctx: GatewayContext, principal: Principal): Promise<Permissions> {
  return (await readPermissionState(ctx, principal)).permissions;
}

/** Whether the caller's work runs without a person's review unless a rule asks for one (ADR 0050). */
export async function worksAutomatically(ctx: GatewayContext, principal: Principal): Promise<boolean> {
  return (await readPermissions(ctx, principal)).mode === 'allow_all';
}

/** The caller's {@link PermissionState}, in one batch. */
export async function readPermissionState(ctx: GatewayContext, principal: Principal): Promise<PermissionState> {
  const [stored, chosen, stop] = await ctx.db.batch([
    ctx.db
      .prepare(
        `SELECT id, level, target, action, effect FROM policies
         WHERE owner = ? AND action = 'invoke' AND level IN ('user', 'connection', 'tool', 'environment')
         ORDER BY target, id`,
      )
      .bind(principal.subject),
    choiceStatement(ctx.db, principal.subject),
    stopStatement(ctx.db, principal),
  ]);
  const results = batchRows<PolicyRule>(stored);
  const choice = batchRows<PermissionChoice>(chosen)[0] ?? null;
  // A service principal's mode is its owner's setting (ADR 0052), never the preset or a switch.
  const service = principal.kind === 'service';
  const preset = service ? 'review' : ctx.config.permissionPreset;
  const now = ctx.now();
  const user = results.filter((rule) => rule.level === 'user' && rule.target === '*');
  const byTarget = new Map<string, PolicyRule[]>();
  const environments = new Map<string, PolicyRule[]>();
  for (const rule of results) {
    if (rule.level === 'user') continue;
    if (rule.level === 'environment') {
      environments.set(rule.target, [...(environments.get(rule.target) ?? []), rule]);
      continue;
    }
    // A tool rule always names `<connectionId>/<tool>`; a malformed stored target is left out.
    const slash = rule.target.indexOf('/');
    if (rule.level === 'tool' ? slash <= 0 || slash === rule.target.length - 1 : slash !== -1) continue;
    const key = `${rule.level}\u0000${rule.target}`;
    byTarget.set(key, [...(byTarget.get(key) ?? []), rule]);
  }
  const overrides: Override[] = [...byTarget.values()].map((rules) => {
    const [first] = rules as [PolicyRule];
    const slash = first.target.indexOf('/');
    const isTool = first.level === 'tool';
    return {
      level: isTool ? 'tool' : 'connection',
      connectionId: isTool ? first.target.slice(0, slash) : first.target,
      tool: isTool ? first.target.slice(slash + 1) : null,
      mode: overrideModeOf(rules),
      policyIds: rules.map((rule) => rule.id),
    };
  });
  // A deny is a stop, not a mode: under it an announced switch is still ahead.
  const ruled = user.some((rule) => rule.effect !== 'deny');
  const isChosen = ruled || (service ? principal.agentAccess?.mode !== undefined : choice?.mode === 'chosen');
  const autoEnvironments = [...environments]
    .filter(([target, rules]) => target.includes('/') && overrideModeOf(rules) === 'auto')
    .map(([target]) => {
      const slash = target.indexOf('/');
      return { connectionId: target.slice(0, slash), environmentId: target.slice(slash + 1) };
    });
  const permissions: Permissions = {
    mode: permissionModeOf(user, callsAutomatically(principal, choice, preset, now)),
    source: isChosen ? 'chosen' : 'preset',
    upcoming: ruled || service ? null : upcomingSwitch(choice, preset, now),
    userPolicyIds: user.map((rule) => rule.id),
    overrides,
    autoEnvironments,
    stoppedAt: batchRows<{ stopped_at: number }>(stop)[0]?.stopped_at ?? null,
    settingsUrl: service ? serviceClientsPageUrl(ctx) : permissionsPageUrl(ctx),
  };
  return {
    permissions,
    accountEffects: new Set(user.map((rule) => rule.effect)),
    choiceStored: choice?.mode === 'chosen',
  };
}

/** Audit actions of the two changes. */
export const MODE_ACTION = 'gateway.permission_mode.set';
export const OVERRIDE_ACTION = 'gateway.permission_override.set';

/** `kept`: refused, since it would weaken an ask or deny rule. `limit_reached`: the policy cap. */
export type ReplaceResult = 'applied' | 'kept' | 'limit_reached';

/**
 * Replaces the owner's `invoke` rules at exactly one level and target with at most one rule of
 * `effect`, in one batch with its audit record. At the user level only `allow` and `approve` rules
 * are replaced, so the mode never lifts an account-wide `deny` someone wrote through
 * `POST /policies`. The delete and the insert share one precondition, the per-owner policy cap
 * counted without the rows replaced, so a refused change removes nothing. The account-wide rule is
 * exempt: there is at most one, and overrides that fill the cap must not keep a person from choosing.
 *
 * `event.only` names the effects this change may remove (null: any): with a rule of another effect
 * there it answers `kept` and changes nothing. Every statement of the batch checks it, so a rule set
 * meanwhile is kept too.
 */
async function replaceInvokeRules(
  ctx: GatewayContext,
  principal: Principal,
  level: 'user' | 'connection' | 'tool',
  target: string,
  effect: string | null,
  event: { action: string; detail: Record<string, unknown>; only: readonly string[] | null; chosen?: boolean },
): Promise<ReplaceResult> {
  const owner = principal.subject;
  const replaced = `owner = ? AND level = ? AND target = ? AND action = 'invoke'${
    level === 'user' ? " AND effect IN ('allow', 'approve')" : ''
  }`;
  const replacedParams = [owner, level, target];
  const { only } = event;
  const kept = `SELECT 1 FROM policies WHERE ${replaced} AND effect NOT IN (${(only ?? []).map(() => '?').join(', ')})`;
  const keptParams = [...replacedParams, ...(only ?? [])];
  const free: SqlGuard = only === null ? { sql: '1', params: [] } : { sql: `NOT EXISTS (${kept})`, params: keptParams };
  // Read first, for the audit record only: what the change removes.
  const { results: before } = await ctx.db
    .prepare(`SELECT id, effect FROM policies WHERE ${replaced} ORDER BY id`)
    .bind(...replacedParams)
    .all<{ id: string; effect: string }>();
  const scope = budgetScope(principal);
  const exempt = level === 'user';
  const room = exempt
    ? '1'
    : `((SELECT COUNT(*) FROM policies WHERE ${scope.sql}) - (SELECT COUNT(*) FROM policies WHERE ${replaced})) < ?`;
  const roomParams = exempt ? [] : [...scope.params, ...replacedParams, MAX_POLICIES_PER_OWNER];
  const statements: SqlStatement[] = [
    effect === null
      ? ctx.db.prepare(`DELETE FROM policies WHERE ${replaced} AND ${free.sql}`).bind(...replacedParams, ...free.params)
      : ctx.db
          .prepare(`DELETE FROM policies WHERE ${replaced} AND ${free.sql} AND ${room}`)
          .bind(...replacedParams, ...free.params, ...roomParams),
  ];
  const id = crypto.randomUUID();
  if (effect !== null) {
    // After the delete the rows replaced are gone, so the same count reads the cap the same way.
    statements.push(
      ctx.db
        .prepare(
          `INSERT INTO policies (id, owner, level, target, action, effect, created_at)
           SELECT ?, ?, ?, ?, 'invoke', ?, ? WHERE ${free.sql} AND ${room}`,
        )
        .bind(id, owner, level, target, effect, ctx.now(), ...free.params, ...roomParams),
    );
  }
  const written: SqlGuard =
    effect === null ? free : { sql: 'EXISTS (SELECT 1 FROM policies WHERE id = ? AND owner = ?)', params: [id, owner] };
  // The mode is stored as chosen, so choosing to be asked never looks like not having chosen. After
  // the rules, and only when the change applied: a refused one stores no choice.
  if (event.chosen && principal.kind !== 'service') {
    statements.push(chosenStatement(ctx.db, owner, ctx.now(), written));
  }
  if (only !== null) statements.push(ctx.db.prepare(`${kept} LIMIT 1`).bind(...keptParams));
  const isKept = (done: readonly unknown[]) => only !== null && batchRows(done[statements.length - 1]).length > 0;
  // Audit detail values are scalars, so the lists are comma-joined.
  const removed = {
    removedPolicyIds: before.map((row) => row.id).join(','),
    removedEffects: before.map((row) => row.effect).join(','),
  };
  const results = await recordWithChange(ctx.db, ctx.audit, principal, {
    statements,
    event: {
      action: event.action,
      outcome: 'success',
      target,
      detail: { ...event.detail, ...removed, ...(effect === null ? {} : { policyId: id }) },
    },
    guard: written,
    applied: (done) => !isKept(done) && (effect === null || batchChanges(done[1]) > 0),
  });
  if (isKept(results)) return 'kept';
  if (effect !== null && batchChanges(results[1]) === 0) {
    await ctx.audit.record(principal, {
      action: event.action,
      outcome: 'denied',
      detail: { ...event.detail, reason: 'limit_reached' },
    });
    return 'limit_reached';
  }
  return 'applied';
}

/** A change of the mode, or of the override of one connection or tool. */
export type PermissionChange =
  | { mode: PermissionMode }
  | { connectionId: string; tool: string | undefined; override: OverrideMode };

/** The effects a change may remove at its own target without weakening what is there; null for any. */
function noStricterThan(change: PermissionChange): readonly string[] | null {
  if ('mode' in change || change.override === 'inherit' || change.override === 'auto') return ['allow'];
  return change.override === 'ask' ? ['allow', 'approve'] : null;
}

/** Whether the change exists to let calls run without asking: only a person signed in directly makes it. */
export const waivesApproval = (change: PermissionChange): boolean =>
  'mode' in change ? change.mode === 'allow_all' : change.override === 'auto';

/** Whether the change would alter nothing, neither now nor once another rule is removed. */
export function alreadyHolds(change: PermissionChange, state: PermissionState): boolean {
  const { permissions, accountEffects, choiceStored } = state;
  if ('mode' in change) {
    if (change.mode === 'allow_all') return permissions.mode === 'allow_all';
    // Review by preset is still to be stored as chosen, so a later preset or switch leaves it alone.
    return !accountEffects.has('allow') && (choiceStored || accountEffects.has('approve'));
  }
  return overrideAt(state, change) === change.override;
}

/** The override in place at one connection or tool. */
export function overrideAt(
  { permissions }: PermissionState,
  { connectionId, tool }: { connectionId: string; tool: string | undefined },
): OverrideMode {
  const at = permissions.overrides.find(
    (entry) => entry.connectionId === connectionId && entry.tool === (tool ?? null),
  );
  return at?.mode ?? 'inherit';
}

/** Where a change writes: its level and policy target. */
export function targetOf(change: PermissionChange): { level: 'user' | 'connection' | 'tool'; target: string } {
  if ('mode' in change) return { level: 'user', target: '*' };
  return change.tool === undefined
    ? { level: 'connection', target: change.connectionId }
    : { level: 'tool', target: `${change.connectionId}/${change.tool}` };
}

/** A change as audited: its action, target and detail. */
export function auditOf(change: PermissionChange): {
  action: string;
  target: string;
  detail: Record<string, string>;
} {
  const { level, target } = targetOf(change);
  return 'mode' in change
    ? { action: MODE_ACTION, target, detail: { mode: change.mode } }
    : { action: OVERRIDE_ACTION, target, detail: { level, policyTarget: target, mode: change.override } };
}

/**
 * Applies a change. With `tightenOnly` one that {@link waivesApproval}, or that would put anything
 * weaker in place of an ask or deny rule at its target, changes nothing and answers `kept`.
 */
export async function changePermissions(
  ctx: GatewayContext,
  principal: Principal,
  change: PermissionChange,
  tightenOnly: boolean,
): Promise<ReplaceResult> {
  if (tightenOnly && waivesApproval(change)) return 'kept';
  const only = tightenOnly ? noStricterThan(change) : null;
  const { level, target } = targetOf(change);
  const { action, detail } = auditOf(change);
  const effect = 'mode' in change ? (change.mode === 'allow_all' ? 'allow' : null) : overrideEffect(change.override);
  return replaceInvokeRules(ctx, principal, level, target, effect, { action, detail, only, chosen: 'mode' in change });
}
