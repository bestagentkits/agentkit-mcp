import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { assertPublicDestination } from '../../net/destination-policy.js';
import { SafeFetchError } from '../../net/errors.js';
import { ConnectionStoreError } from '../../upstream/connection-model.js';
import { CredentialError, parseCredential } from '../../upstream/credential.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, paginate, readBody } from './rest-helpers.js';
import { auditRefresh, refreshConnection, testUpstream } from './upstream-ops.js';
import { connectionView, toolDetail } from './views.js';

const NewConnectionBody = z
  .object({
    name: z.string().max(32),
    url: z.string().max(2048),
    // Validated by parseCredential; kept opaque here so schema errors never echo values.
    credential: z.unknown().default({ type: 'none' }),
  })
  .strict();
const ConnectionPatch = z.object({ enabled: z.boolean() }).strict();
const ToolPatch = z
  .object({
    enabled: z.boolean().optional(),
    approve: z.literal(true).optional(),
    fingerprint: z.string().max(80).optional(),
  })
  .strict()
  .refine((body) => body.enabled !== undefined || body.approve !== undefined, 'nothing to update');

async function ownedConnection(c: ApiContext) {
  const { gateway, principal } = c.var;
  return gateway.connections.get(principal.subject, c.req.param('id') ?? '');
}

const notFound = (c: ApiContext) => apiError(c, 404, 'not_found', 'No such connection');

/** Connection and tool management routes; mounted behind the `mcp:manage` gate, owner-scoped. */
export function registerConnectionRoutes(api: Hono<ApiEnv>): void {
  api.post('/connections', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, NewConnectionBody);
    if (body instanceof Response) return body;
    try {
      await assertPublicDestination(body.url, gateway.destinationPolicy);
    } catch (error) {
      if (error instanceof SafeFetchError) return apiError(c, 400, error.code, error.message);
      throw error;
    }
    let created: Awaited<ReturnType<typeof gateway.connections.add>>;
    try {
      created = await gateway.connections.add(principal.subject, {
        name: body.name,
        url: body.url,
        credential: parseCredential(body.credential),
      });
    } catch (error) {
      if (error instanceof ConnectionStoreError) {
        return apiError(c, error.code === 'name_taken' ? 409 : 400, error.code, error.message);
      }
      if (error instanceof CredentialError) return apiError(c, 400, error.code, error.message);
      throw error;
    }
    await gateway.audit.record(principal, { action: 'gateway.connection.add', outcome: 'success', target: created.id });
    const test = await testUpstream(gateway, created);
    if (!test.ok) return c.json({ connection: connectionView(test.connection), error: test.error }, 201);
    const refreshed = await refreshConnection(gateway, test.connection);
    await auditRefresh(gateway, principal, refreshed);
    return refreshed.ok
      ? c.json({ connection: connectionView(refreshed.connection), catalog: refreshed.summary }, 201)
      : c.json({ connection: connectionView(refreshed.connection), error: refreshed.error }, 201);
  });

  api.get('/connections', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const all = await c.var.gateway.connections.list(c.var.principal.subject);
    const { items, nextOffset } = paginate(all, page);
    return c.json({ items: items.map(connectionView), total: all.length, nextOffset });
  });

  api.get('/connections/:id', async (c) => {
    const connection = await ownedConnection(c);
    return connection ? c.json({ connection: connectionView(connection) }) : notFound(c);
  });

  api.patch('/connections/:id', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, ConnectionPatch);
    if (body instanceof Response) return body;
    const updated = await gateway.connections.update(principal.subject, c.req.param('id'), { enabled: body.enabled });
    if (!updated) return notFound(c);
    await gateway.audit.record(principal, {
      action: 'gateway.connection.update',
      outcome: 'success',
      target: updated.id,
      detail: { enabled: body.enabled },
    });
    return c.json({ connection: connectionView(updated) });
  });

  api.delete('/connections/:id', async (c) => {
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    if (!(await gateway.connections.remove(principal.subject, id))) return notFound(c);
    await gateway.catalog.removeConnection(principal.subject, id);
    await gateway.audit.record(principal, { action: 'gateway.connection.remove', outcome: 'success', target: id });
    return c.body(null, 204);
  });

  api.post('/connections/:id/refresh', async (c) => {
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const outcome = await refreshConnection(c.var.gateway, connection);
    await auditRefresh(c.var.gateway, c.var.principal, outcome);
    return outcome.ok
      ? c.json({ connection: connectionView(outcome.connection), catalog: outcome.summary })
      : c.json({ error: outcome.error.code, message: outcome.error.message }, 502);
  });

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
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const result = await gateway.catalog.update(principal.subject, connection.id, c.req.param('name'), {
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.approve ? { approve: true } : {}),
      ...(body.fingerprint !== undefined ? { expectedFingerprint: body.fingerprint } : {}),
    });
    if (!result.ok) {
      return result.reason === 'not_found'
        ? apiError(c, 404, 'not_found', 'No such tool on this connection')
        : apiError(
            c,
            409,
            'fingerprint_mismatch',
            'The tool changed since you reviewed it; review the current definition',
          );
    }
    await gateway.audit.record(principal, {
      action: 'gateway.tool.update',
      outcome: 'success',
      target: `${connection.id}/${result.tool.name}`,
      detail: { enabled: result.tool.enabled, approved: !!body.approve, fingerprint: result.tool.fingerprint },
    });
    return c.json({ tool: toolDetail(result.tool) });
  });
}
