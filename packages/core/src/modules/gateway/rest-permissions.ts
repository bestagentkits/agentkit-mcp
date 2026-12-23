import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import { recordWithChange, type SqlGuard } from '../../audit/audit.js';
import { canDecideApprovals } from '../../auth/principal.js';
import type { PolicyRule } from '../../policy/evaluate.js';
import {
  choiceStatement,
  chosenStatement,
  isAutomatic,
  type PermissionChoice,
  upcomingSwitch,
} from '../../policy/permission-choice.js';
import {
  OVERRIDE_MODES,
  type OverrideMode,
  overrideEffect,
  overrideModeOf,
  PERMISSION_MODES,
  permissionModeOf,
} from '../../policy/permission-mode.js';
import { batchChanges, batchRows, type SqlStatement } from '../../store/sql.js';
import { MAX_POLICIES_PER_OWNER } from './limits.js';
import { type ApiEnv, apiError, readBody, refuseServicePrincipal } from './rest-helpers.js';
import { budgetScope, capHolder } from './service-tenants.js';

export const PermissionModeBody = z.object({ mode: z.enum(PERMISSION_MODES) }).strict();
export const PermissionOverrideBody = z
  .object({
    connectionId: z.string().min(1).max(200),
    tool: z.string().min(1).max(200).optional(),
    mode: z.enum(OVERRIDE_MODES),
  })
  .strict();

interface Override {
  level: 'connection' | 'tool';
  connectionId: string;
  tool: string | null;
  mode: OverrideMode;
  policyIds: string[];
}

/**
 * The owner's permission mode and its connection and tool overrides. Every route only rewrites the
 * owner's own `invoke` rules at one level and target, and the stored mode choice (ADR 0050), in one
 * batch with its audit record.
 */
export function registerPermissionRoutes(api: Hono<ApiEnv>): void {
  api.get('/permissions', async (c) => {
    const { gateway, principal } = c.var;
    const [stored, chosen] = await gateway.db.batch([
      gateway.db
        .prepare(
          `SELECT id, level, target, action, effect FROM policies
           WHERE owner = ? AND action = 'invoke' AND level IN ('user', 'connection', 'tool') ORDER BY target, id`,
        )
        .bind(principal.subject),
      choiceStatement(gateway.db, principal.subject),
    ]);
    const results = batchRows<PolicyRule>(stored);
    const choice = batchRows<PermissionChoice>(chosen)[0] ?? null;
    // The preset never covers a service principal's calls (ADR 0050), so its mode never says so.
    const preset = principal.kind === 'service' ? 'review' : gateway.config.permissionPreset;
    const now = gateway.now();
    const user = results.filter((rule) => rule.level === 'user' && rule.target === '*');
    const byTarget = new Map<string, PolicyRule[]>();
    for (const rule of results) {
      if (rule.level === 'user') continue;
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
    const isChosen = ruled || choice?.mode === 'chosen';
    return c.json({
      mode: permissionModeOf(user, isAutomatic(choice, preset, now)),
      source: isChosen ? 'chosen' : 'preset',
      upcoming: ruled ? null : upcomingSwitch(choice, preset, now),
      userPolicyIds: user.map((rule) => rule.id),
      overrides,
    });
  });

  api.put('/permissions', async (c) => {
    const { principal } = c.var;
    const body = await readBody(c, PermissionModeBody);
    if (body instanceof Response) return body;
    // Allow-all waives every approval prompt, so only someone who could decide those approvals (a
    // person signed in directly) may turn it on; a service principal or delegated actor cannot.
    if (body.mode === 'allow_all' && !canDecideApprovals(principal)) {
      return refuseServicePrincipal(
        c,
        'gateway.permission_mode.set',
        'Only a person signed in directly can choose Automatic; a service principal or delegated actor cannot',
        { target: '*', detail: { mode: body.mode } },
      );
    }
    const applied = await replaceInvokeRules(c, 'user', '*', body.mode === 'allow_all' ? 'allow' : null, {
      action: 'gateway.permission_mode.set',
      detail: { mode: body.mode },
      chosen: true,
      keep: ['approve'],
    });
    if (applied instanceof Response) return applied;
    return c.json({ mode: body.mode });
  });

  api.put('/permissions/overrides', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, PermissionOverrideBody);
    if (body instanceof Response) return body;
    // Like allow-all, an auto override waives approvals, so only a person signed in directly may set
    // it. Anyone else may tighten; `keep` stops them from putting anything weaker in place of a rule.
    if (body.mode === 'auto' && !canDecideApprovals(principal)) {
      return refuseServicePrincipal(
        c,
        'gateway.permission_override.set',
        'Only a person signed in directly can set auto overrides; a service principal or delegated actor cannot',
        { target: body.connectionId, detail: { mode: body.mode, ...(body.tool ? { tool: body.tool } : {}) } },
      );
    }
    if (body.connectionId.includes('/') || !(await gateway.connections.get(principal.subject, body.connectionId))) {
      return apiError(c, 400, 'invalid_target', 'connectionId must be one of your connection ids');
    }
    const level = body.tool === undefined ? 'connection' : 'tool';
    const target = body.tool === undefined ? body.connectionId : `${body.connectionId}/${body.tool}`;
    const applied = await replaceInvokeRules(c, level, target, overrideEffect(body.mode), {
      action: 'gateway.permission_override.set',
      detail: { level, policyTarget: target, mode: body.mode },
      keep: body.mode === 'inherit' ? ['approve', 'deny'] : body.mode === 'ask' ? ['deny'] : [],
    });
    if (applied instanceof Response) return applied;
    return c.json({
      override: { level, connectionId: body.connectionId, tool: body.tool ?? null, mode: body.mode },
    });
  });
}

/**
 * Replaces the owner's `invoke` rules at exactly one level and target with at most one rule of
 * `effect`, in one batch with its audit record. At the user level only `allow` and `approve` rules
 * are replaced, so the mode never lifts an account-wide `deny` someone wrote through
 * `POST /policies`. The delete and the insert share one precondition, the per-owner policy cap
 * counted without the rows replaced, so a refused change removes nothing.
 *
 * `event.keep` names the effects whose removal loosens. A principal acting for the person (delegated,
 * enterprise) cannot remove those, as it cannot turn on Automatic: every statement of the batch checks
 * that none is there, so a rule the person sets meanwhile is kept too. A service principal manages
 * only its own tenant, where the preset never applies.
 */
async function replaceInvokeRules(
  c: Context<ApiEnv>,
  level: 'user' | 'connection' | 'tool',
  target: string,
  effect: string | null,
  event: { action: string; detail: Record<string, unknown>; keep: string[]; chosen?: boolean },
): Promise<true | Response> {
  const { gateway, principal } = c.var;
  const owner = principal.subject;
  const replaced = `owner = ? AND level = ? AND target = ? AND action = 'invoke'${
    level === 'user' ? " AND effect IN ('allow', 'approve')" : ''
  }`;
  const replacedParams = [owner, level, target];
  const keep = principal.kind === 'service' || canDecideApprovals(principal) ? [] : event.keep;
  const kept = `SELECT 1 FROM policies WHERE ${replaced} AND effect IN (${keep.map(() => '?').join(', ')})`;
  const keptParams = [...replacedParams, ...keep];
  const free: SqlGuard =
    keep.length === 0 ? { sql: '1', params: [] } : { sql: `NOT EXISTS (${kept})`, params: keptParams };
  // Read first, for the audit record only: what the change removes.
  const { results: before } = await gateway.db
    .prepare(`SELECT id, effect FROM policies WHERE ${replaced} ORDER BY id`)
    .bind(...replacedParams)
    .all<{ id: string; effect: string }>();
  const scope = budgetScope(principal);
  const room = `((SELECT COUNT(*) FROM policies WHERE ${scope.sql}) - (SELECT COUNT(*) FROM policies WHERE ${replaced})) < ?`;
  const roomParams = [...scope.params, ...replacedParams, MAX_POLICIES_PER_OWNER];
  const statements: SqlStatement[] = [
    effect === null
      ? gateway.db
          .prepare(`DELETE FROM policies WHERE ${replaced} AND ${free.sql}`)
          .bind(...replacedParams, ...free.params)
      : gateway.db
          .prepare(`DELETE FROM policies WHERE ${replaced} AND ${free.sql} AND ${room}`)
          .bind(...replacedParams, ...free.params, ...roomParams),
  ];
  const id = crypto.randomUUID();
  if (effect !== null) {
    // After the delete the rows replaced are gone, so the same count reads the cap the same way.
    statements.push(
      gateway.db
        .prepare(
          `INSERT INTO policies (id, owner, level, target, action, effect, created_at)
           SELECT ?, ?, ?, ?, 'invoke', ?, ? WHERE ${free.sql} AND ${room}`,
        )
        .bind(id, owner, level, target, effect, gateway.now(), ...free.params, ...roomParams),
    );
  }
  const written: SqlGuard =
    effect === null ? free : { sql: 'EXISTS (SELECT 1 FROM policies WHERE id = ? AND owner = ?)', params: [id, owner] };
  // The mode is stored as chosen, so choosing to be asked never looks like not having chosen. After
  // the rules, and only when the change applied: a refused one stores no choice.
  if (event.chosen && principal.kind !== 'service') {
    statements.push(chosenStatement(gateway.db, owner, gateway.now(), written));
  }
  if (keep.length > 0) statements.push(gateway.db.prepare(`${kept} LIMIT 1`).bind(...keptParams));
  const isKept = (done: readonly unknown[]) => keep.length > 0 && batchRows(done[statements.length - 1]).length > 0;
  // Audit detail values are scalars, so the lists are comma-joined.
  const removed = {
    removedPolicyIds: before.map((row) => row.id).join(','),
    removedEffects: before.map((row) => row.effect).join(','),
  };
  const results = await recordWithChange(gateway.db, gateway.audit, principal, {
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
  if (isKept(results)) {
    return refuseServicePrincipal(
      c,
      event.action,
      'Only a person signed in directly can remove an ask or deny rule; a delegated actor cannot',
      { target, detail: event.detail },
    );
  }
  if (effect !== null && batchChanges(results[1]) === 0) {
    await gateway.audit.record(principal, {
      action: event.action,
      outcome: 'denied',
      detail: { ...event.detail, reason: 'limit_reached' },
    });
    return apiError(
      c,
      409,
      'limit_reached',
      `${capHolder(principal)} ${MAX_POLICIES_PER_OWNER} policies, the most allowed; delete one first`,
    );
  }
  return true;
}
