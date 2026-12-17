import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import { recordWithChange } from '../../audit/audit.js';
import { canDecideApprovals } from '../../auth/principal.js';
import type { PolicyRule } from '../../policy/evaluate.js';
import {
  OVERRIDE_MODES,
  type OverrideMode,
  overrideEffect,
  overrideModeOf,
  PERMISSION_MODES,
  permissionModeOf,
} from '../../policy/permission-mode.js';
import { batchChanges, type SqlStatement } from '../../store/sql.js';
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
 * owner's own `invoke` rules at one level and target, in one batch with its audit record, so what
 * `POST /policies` can do these can too, and no more: the lattice in `evaluate.ts` is unchanged.
 */
export function registerPermissionRoutes(api: Hono<ApiEnv>): void {
  api.get('/permissions', async (c) => {
    const { results } = await c.var.gateway.db
      .prepare(
        `SELECT id, level, target, action, effect FROM policies
         WHERE owner = ? AND action = 'invoke' AND level IN ('user', 'connection', 'tool') ORDER BY target, id`,
      )
      .bind(c.var.principal.subject)
      .all<PolicyRule>();
    const user = results.filter((rule) => rule.level === 'user' && rule.target === '*');
    const byTarget = new Map<string, PolicyRule[]>();
    for (const rule of results) {
      if (rule.level === 'user') continue;
      const key = `${rule.level}\u0000${rule.target}`;
      byTarget.set(key, [...(byTarget.get(key) ?? []), rule]);
    }
    const overrides: Override[] = [...byTarget.values()].map((rules) => {
      const [first] = rules as [PolicyRule];
      const slash = first.target.indexOf('/');
      const isTool = first.level === 'tool' && slash > 0;
      return {
        level: isTool ? 'tool' : 'connection',
        connectionId: isTool ? first.target.slice(0, slash) : first.target,
        tool: isTool ? first.target.slice(slash + 1) : null,
        mode: overrideModeOf(rules),
        policyIds: rules.map((rule) => rule.id),
      };
    });
    return c.json({ mode: permissionModeOf(user), userPolicyIds: user.map((rule) => rule.id), overrides });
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
        'Only a person signed in directly can turn on allow-all; a service principal or delegated actor cannot',
        { detail: { mode: body.mode } },
      );
    }
    const applied = await replaceInvokeRules(c, 'user', '*', body.mode === 'allow_all' ? 'allow' : null, {
      action: 'gateway.permission_mode.set',
      detail: { mode: body.mode },
    });
    if (applied instanceof Response) return applied;
    return c.json({ mode: body.mode });
  });

  api.put('/permissions/overrides', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, PermissionOverrideBody);
    if (body instanceof Response) return body;
    // As for `POST /policies`: a service principal may tighten (ask, deny), never allow.
    if (body.mode === 'auto' && principal.kind === 'service') {
      return refuseServicePrincipal(
        c,
        'gateway.permission_override.set',
        'A service principal cannot set auto overrides; a person must grant them',
        { detail: { mode: body.mode } },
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
    });
    if (applied instanceof Response) return applied;
    return c.json({
      override: { level, connectionId: body.connectionId, tool: body.tool ?? null, mode: body.mode },
    });
  });
}

/**
 * Replaces every `invoke` rule of the owner at exactly one level and target with at most one rule
 * of `effect`, in one batch with its audit record. The insert is bounded by the per-owner policy
 * cap, counted after the delete; it can only miss the cap when there was nothing to delete, so a
 * refused change removes nothing.
 */
async function replaceInvokeRules(
  c: Context<ApiEnv>,
  level: 'user' | 'connection' | 'tool',
  target: string,
  effect: string | null,
  event: { action: string; detail: Record<string, unknown> },
): Promise<true | Response> {
  const { gateway, principal } = c.var;
  const owner = principal.subject;
  const statements: SqlStatement[] = [
    gateway.db
      .prepare("DELETE FROM policies WHERE owner = ? AND level = ? AND target = ? AND action = 'invoke'")
      .bind(owner, level, target),
  ];
  const id = crypto.randomUUID();
  if (effect !== null) {
    const scope = budgetScope(principal);
    statements.push(
      gateway.db
        .prepare(
          `INSERT INTO policies (id, owner, level, target, action, effect, created_at)
           SELECT ?, ?, ?, ?, 'invoke', ?, ? WHERE (SELECT COUNT(*) FROM policies WHERE ${scope.sql}) < ?`,
        )
        .bind(id, owner, level, target, effect, gateway.now(), ...scope.params, MAX_POLICIES_PER_OWNER),
    );
  }
  const results = await recordWithChange(gateway.db, gateway.audit, principal, {
    statements,
    event: {
      action: event.action,
      outcome: 'success',
      target,
      detail: { ...event.detail, ...(effect === null ? {} : { policyId: id }) },
    },
    ...(effect === null
      ? {}
      : { guard: { sql: 'EXISTS (SELECT 1 FROM policies WHERE id = ? AND owner = ?)', params: [id, owner] } }),
    applied: (written) => effect === null || batchChanges(written[1]) > 0,
  });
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
