import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import { canDecideApprovals, type Principal } from '../../auth/principal.js';
import { OVERRIDE_MODES, PERMISSION_MODES } from '../../policy/permission-mode.js';
import { MAX_POLICIES_PER_OWNER } from './limits.js';
import { mayStop, RESUME_ACTION, resumeAgents, STOP_ACTION, stopAgents } from './owner-stop.js';
import {
  alreadyHolds,
  auditOf,
  changePermissions,
  MODE_ACTION,
  OVERRIDE_ACTION,
  type PermissionChange,
  readPermissionState,
  readPermissions,
} from './permission-service.js';
import { type ApiEnv, apiError, readBody, refuseServicePrincipal } from './rest-helpers.js';
import { serviceClientsPageUrl } from './service-access.js';
import { capHolder } from './service-tenants.js';

export const PermissionModeBody = z.object({ mode: z.enum(PERMISSION_MODES) }).strict();
export const PermissionOverrideBody = z
  .object({
    connectionId: z.string().min(1).max(200),
    tool: z.string().min(1).max(200).optional(),
    mode: z.enum(OVERRIDE_MODES),
  })
  .strict();
export const PermissionTightenBody = z.union([
  z.object({ mode: z.literal('default') }).strict(),
  PermissionOverrideBody.extend({ mode: z.enum(['ask', 'deny']) }).strict(),
]);

/**
 * Whether the caller may only tighten. Someone acting for the person (delegated, enterprise) cannot
 * remove an ask or deny rule, as it cannot turn on Automatic. A service principal manages only its own
 * tenant, where the preset never applies.
 */
const tightensOnly = (principal: Principal) => principal.kind !== 'service' && !canDecideApprovals(principal);

export const NoFields = z.object({}).strict();
/** The route that stops every agent, under `/api/v1`. */
export const STOP_PATH = '/permissions/stop';

/** The management API of the owner's permission mode and its overrides (`permission-service.ts`). */
export function registerPermissionRoutes(api: Hono<ApiEnv>): void {
  api.post(STOP_PATH, async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, NoFields);
    if (body instanceof Response) return body;
    if (!mayStop(principal)) {
      return refuseServicePrincipal(
        c,
        STOP_ACTION,
        'Only the person whose agents they are, or a client acting for them, can stop every agent',
        { target: '*' },
      );
    }
    return c.json(await stopAgents(gateway, principal));
  });

  api.post('/permissions/resume', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, NoFields);
    if (body instanceof Response) return body;
    if (!canDecideApprovals(principal)) {
      return refuseServicePrincipal(
        c,
        RESUME_ACTION,
        'Only the person signed in directly can let agents work again; a service principal or delegated actor cannot',
        { target: '*' },
      );
    }
    await resumeAgents(gateway, principal);
    return c.json({ stoppedAt: null });
  });

  api.get('/permissions', async (c) => c.json(await readPermissions(c.var.gateway, c.var.principal)));

  api.put('/permissions', async (c) => {
    const { principal } = c.var;
    const body = await readBody(c, PermissionModeBody);
    if (body instanceof Response) return body;
    const owned = await refuseOwnersMode(c, body.mode);
    if (owned) return owned;
    // Allow-all waives every approval prompt, so only someone who could decide those approvals (a
    // person signed in directly) may turn it on; a service principal or delegated actor cannot.
    if (body.mode === 'allow_all' && !canDecideApprovals(principal)) {
      return refuseServicePrincipal(
        c,
        MODE_ACTION,
        'Only a person signed in directly can choose Automatic; a service principal or delegated actor cannot',
        { target: '*', detail: { mode: body.mode } },
      );
    }
    return (await applied(c, { mode: body.mode })) ?? c.json({ mode: body.mode });
  });

  api.put('/permissions/overrides', async (c) => {
    const { principal } = c.var;
    const body = await readBody(c, PermissionOverrideBody);
    if (body instanceof Response) return body;
    // Like allow-all, an auto override waives approvals, so only a person signed in directly may set
    // it. Anyone else may tighten, but not put anything weaker in place of a rule.
    if (body.mode === 'auto' && !canDecideApprovals(principal)) {
      return refuseServicePrincipal(
        c,
        OVERRIDE_ACTION,
        'Only a person signed in directly can set auto overrides; a service principal or delegated actor cannot',
        { target: body.connectionId, detail: { mode: body.mode, ...(body.tool ? { tool: body.tool } : {}) } },
      );
    }
    const refused =
      (await unknownConnection(c, body.connectionId)) ??
      (await applied(c, { connectionId: body.connectionId, tool: body.tool, override: body.mode }));
    return (
      refused ??
      c.json({
        override: {
          level: body.tool === undefined ? 'connection' : 'tool',
          connectionId: body.connectionId,
          tool: body.tool ?? null,
          mode: body.mode,
        },
      })
    );
  });

  // The only permission change the console replays: whoever calls it, it never loosens, so a script
  // in the console's page cannot lift a control with it.
  api.post('/permissions/tighten', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, PermissionTightenBody);
    if (body instanceof Response) return body;
    const change: PermissionChange =
      'connectionId' in body
        ? { connectionId: body.connectionId, tool: body.tool, override: body.mode }
        : { mode: body.mode };
    if ('connectionId' in body) {
      const unknown = await unknownConnection(c, body.connectionId);
      if (unknown) return unknown;
    } else {
      const owned = await refuseOwnersMode(c, body.mode);
      if (owned) return owned;
    }
    const state = await readPermissionState(gateway, principal);
    if (alreadyHolds(change, state)) return c.json({ changed: false, permissions: state.permissions });
    const result = await changePermissions(gateway, principal, change, true);
    if (result === 'limit_reached') return limitReached(c);
    // A stricter rule there stays and is no failure: what was asked for already holds.
    return c.json({ changed: result === 'applied', permissions: await readPermissions(gateway, principal) });
  });
}

/**
 * A service client's mode is its owner's setting, signed in its token: a mode stored here would say one
 * thing and its calls do another. It may still ask for less with an override on a connection or tool.
 */
async function refuseOwnersMode(c: Context<ApiEnv>, mode: string): Promise<Response | null> {
  const { gateway, principal } = c.var;
  if (principal.kind !== 'service') return null;
  const page = serviceClientsPageUrl(gateway);
  return refuseServicePrincipal(
    c,
    MODE_ACTION,
    `The owner of this service client sets its mode${page ? ` at ${page}` : ''}; it can set ask or deny on a connection or tool here`,
    { target: '*', detail: { mode } },
  );
}

async function unknownConnection(c: Context<ApiEnv>, connectionId: string): Promise<Response | null> {
  const { gateway, principal } = c.var;
  if (!connectionId.includes('/') && (await gateway.connections.get(principal.subject, connectionId))) return null;
  return apiError(c, 400, 'invalid_target', 'connectionId must be one of your connection ids');
}

/** Applies a change the caller may make; the answer that refuses it, or null when it applied. */
async function applied(c: Context<ApiEnv>, change: PermissionChange): Promise<Response | null> {
  const { gateway, principal } = c.var;
  const result = await changePermissions(gateway, principal, change, tightensOnly(principal));
  if (result === 'limit_reached') return limitReached(c);
  if (result === 'applied') return null;
  const { action, target, detail } = auditOf(change);
  return refuseServicePrincipal(
    c,
    action,
    'Only a person signed in directly can remove an ask or deny rule; a delegated actor cannot',
    { target, detail },
  );
}

const limitReached = (c: Context<ApiEnv>) =>
  apiError(
    c,
    409,
    'limit_reached',
    `${capHolder(c.var.principal)} ${MAX_POLICIES_PER_OWNER} policies, the most allowed; delete one first`,
  );
