import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { durableCommit } from '../../audit/audit.js';
import { notFound, ownedConnection } from './rest-connections.js';
import { type ApiEnv, apiError, pageParams, readBody, refuseServicePrincipal } from './rest-helpers.js';
import { toolDetail } from './views.js';

export const ToolPatch = z
  .object({
    enabled: z.boolean().optional(),
    approve: z.literal(true).optional(),
    /** The fingerprint the manager reviewed; required with `approve`. */
    fingerprint: z.string().max(80).optional(),
  })
  .strict()
  .refine((body) => body.enabled !== undefined || body.approve !== undefined, 'nothing to update');

export const UPDATE_FAILURES = {
  not_found: [404, 'No such tool on this connection'],
  fingerprint_required: [400, 'Send the fingerprint you reviewed with approve'],
  fingerprint_mismatch: [409, 'The tool changed since you reviewed it; review the current definition'],
} as const;

/** Catalog routes of one connection; mounted behind the `mcp:manage` gate, owner-scoped. */
export function registerToolRoutes(api: Hono<ApiEnv>): void {
  api.get('/connections/:id/tools', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const { items, nextOffset } = await c.var.gateway.catalog.list(c.var.principal.subject, connection.id, page);
    return c.json({ items: items.map(toolDetail), nextOffset });
  });

  api.patch('/connections/:id/tools/:name', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, ToolPatch);
    if (body instanceof Response) return body;
    if (body.approve) {
      if (principal.kind === 'service') {
        return refuseServicePrincipal(
          c,
          'gateway.tool.update',
          'A service principal cannot approve tool definitions; a person must review and approve them',
          { target: `${c.req.param('id')}/${c.req.param('name').slice(0, 128)}` },
        );
      }
      if (body.fingerprint === undefined) {
        const [status, message] = UPDATE_FAILURES.fingerprint_required;
        return apiError(c, status, 'fingerprint_required', message);
      }
    }
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const name = c.req.param('name');
    // The change commits with its audit row (fail closed); a patch that changes nothing records none.
    const result = await gateway.catalog.update(
      principal.subject,
      connection.id,
      name,
      {
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.approve ? { approve: true } : {}),
        ...(body.fingerprint !== undefined ? { expectedFingerprint: body.fingerprint } : {}),
      },
      durableCommit(gateway.db, gateway.audit, principal, {
        action: 'gateway.tool.update',
        outcome: 'success',
        target: `${connection.id}/${name}`,
        detail: { approved: !!body.approve },
      }),
    );
    if (!result.ok) {
      const [status, message] = UPDATE_FAILURES[result.reason];
      return apiError(c, status, result.reason, message);
    }
    return c.json({ tool: toolDetail(result.tool) });
  });
}
