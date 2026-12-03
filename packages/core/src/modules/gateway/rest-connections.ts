import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { assertPublicDestination } from '../../net/destination-policy.js';
import { SafeFetchError } from '../../net/errors.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { ConnectionStoreError } from '../../upstream/connection-model.js';
import { CredentialError, parseCredential, type UpstreamCredential } from '../../upstream/credential.js';
import { describeOAuthGrant, type OAuthGrantDescription } from '../../upstream/oauth-grant.js';
import type { GatewayContext } from './context.js';
import { countConnections, MAX_CONNECTIONS_PER_OWNER } from './limits.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, paginate, parseBody } from './rest-helpers.js';
import { revokeConnectionGrant } from './rest-oauth.js';
import { auditRefresh, type OpFailure, type RefreshOutcome, refreshConnection, testUpstream } from './upstream-ops.js';
import { connectionView } from './views.js';

const NewConnectionBody = z
  .object({
    name: z.string().max(32),
    url: z.string().max(2048),
    // Validated by parseCredential; kept opaque here so schema errors never echo values.
    credential: z.unknown().default({ type: 'none' }),
  })
  .strict();
const ConnectionPatch = z
  .object({
    enabled: z.boolean().optional(),
    // Replaces the stored credential; validated by parseCredential like POST, never echoed.
    credential: z.unknown().optional(),
  })
  .strict()
  .refine((body) => body.enabled !== undefined || body.credential !== undefined, 'nothing to update');

export async function ownedConnection(c: ApiContext) {
  const { gateway, principal } = c.var;
  return gateway.connections.get(principal.subject, c.req.param('id') ?? '');
}

export const notFound = (c: ApiContext) => apiError(c, 404, 'not_found', 'No such connection');

/** Answer a refused connection change and audit it with the error code only, never submitted values. */
async function refuse(
  c: ApiContext,
  action: string,
  refusal: { status: ContentfulStatusCode; error: string; message: string },
  target?: string,
): Promise<Response> {
  await c.var.gateway.audit.record(c.var.principal, {
    action,
    outcome: 'denied',
    ...(target !== undefined ? { target } : {}),
    detail: { reason: refusal.error },
  });
  return apiError(c, refusal.status, refusal.error, refusal.message);
}

/** A credential from a request body, or the refusal to send back. */
function credentialFrom(raw: unknown): UpstreamCredential | { status: 400; error: string; message: string } {
  try {
    return parseCredential(raw);
  } catch (error) {
    if (error instanceof CredentialError) return { status: 400, error: error.code, message: error.message };
    throw error;
  }
}

type TestOutcome =
  | { ok: true; connection: UpstreamConnection }
  | { ok: false; connection: UpstreamConnection; error: OpFailure };

/** Record the exact failure code next to the message upstream-ops stored. */
async function noteFailure(gateway: GatewayContext, connection: UpstreamConnection, error: OpFailure) {
  return (
    (await gateway.connections.update(connection.owner, connection.id, { lastErrorCode: error.code })) ?? connection
  );
}

/**
 * Run an upstream operation; when it fails with `auth_required` on an `oauth` connection, renew the
 * grant once and retry. A 401 is answered before the upstream acts, so retrying is safe.
 */
async function withRenewal<T extends TestOutcome | RefreshOutcome>(
  gateway: GatewayContext,
  connection: UpstreamConnection,
  run: (connection: UpstreamConnection) => Promise<T>,
): Promise<T> {
  let outcome = await run(connection);
  if (
    !outcome.ok &&
    outcome.error.code === 'auth_required' &&
    connection.authType === 'oauth' &&
    (await gateway.connections.refreshOAuth(connection.owner, connection.id))
  ) {
    outcome = await run(outcome.connection);
  }
  if (!outcome.ok) return { ...outcome, connection: await noteFailure(gateway, outcome.connection, outcome.error) };
  return outcome;
}

/** What to do next for a connection's state, naming the exact route when one applies. */
function diagnosticHint(connection: UpstreamConnection): string | null {
  const base = `/api/v1/connections/${connection.id}`;
  if (!connection.enabled) return `The connection is disabled; enable it with PATCH ${base} {"enabled": true}`;
  if (connection.status === 'connected') return null;
  if (connection.status === 'pending') return `The connection has not been checked yet; run POST ${base}/test`;
  switch (connection.lastErrorCode ?? connection.status) {
    case 'auth_required':
    case 'authorization_denied':
    case 'issuer_mismatch':
    case 'invalid_grant':
    case 'token_request_failed':
      return connection.authType === 'oauth' || connection.authType === 'none'
        ? `The upstream needs authorization; start it with POST ${base}/oauth/start and open the returned URL, or set an API key or header credential with PATCH ${base}`
        : `The upstream rejected the stored credential; replace it with PATCH ${base} {"credential": ...}`;
    case 'blocked_destination':
      return 'The upstream URL or a redirect target is not an allowed destination; check the URL, then delete and re-add the connection';
    case 'timeout':
    case 'transport_error':
      return `The upstream did not answer; check that it is running and reachable, then run POST ${base}/test`;
    case 'protocol_error':
      return 'The upstream did not answer as an MCP Streamable HTTP server; check that the URL points at its MCP endpoint';
    case 'too_large':
      return 'The upstream tool list exceeds the gateway limits; ask its operator to reduce it';
    default:
      return `Run POST ${base}/test to check the connection again`;
  }
}

/** Connection health for its owner: timestamps, codes and the auth summary, never a secret. */
function healthView(connection: UpstreamConnection, oauth: OAuthGrantDescription | null) {
  return {
    status: connection.status,
    enabled: connection.enabled,
    lastSuccessAt: connection.lastSuccessAt,
    lastErrorAt: connection.lastErrorAt,
    lastErrorCode: connection.lastErrorCode,
    lastError: connection.lastError,
    lastRefreshedAt: connection.lastRefreshedAt,
    negotiatedVersion: connection.negotiatedVersion,
    auth: { type: connection.authType, ...(oauth ? { oauth } : {}) },
    hint: diagnosticHint(connection),
  };
}

async function oauthSummary(gateway: GatewayContext, connection: UpstreamConnection) {
  if (connection.authType !== 'oauth') return null;
  try {
    const grant = (await gateway.connections.peekCredential(connection.owner, connection.id))?.oauth;
    return grant ? describeOAuthGrant(grant) : null;
  } catch {
    return null;
  }
}

/** Test the connection with its stored credential and, when that works, refresh its catalog. */
async function testAndRefresh(c: ApiContext, connection: UpstreamConnection) {
  const { gateway, principal } = c.var;
  const test = await withRenewal(gateway, connection, (current) => testUpstream(gateway, current));
  if (!test.ok) return { connection: connectionView(test.connection), error: test.error };
  const refreshed = await refreshConnection(gateway, test.connection);
  await auditRefresh(gateway, principal, refreshed);
  return refreshed.ok
    ? { connection: connectionView(refreshed.connection), catalog: refreshed.summary }
    : { connection: connectionView(refreshed.connection), error: refreshed.error };
}

/** Connection routes; mounted behind the `mcp:manage` gate, owner-scoped. */
export function registerConnectionRoutes(api: Hono<ApiEnv>): void {
  api.post('/connections', async (c) => {
    const { gateway, principal } = c.var;
    const action = 'gateway.connection.add';
    const body = await parseBody(c, NewConnectionBody);
    if (!body.ok) return refuse(c, action, body);
    if ((await countConnections(gateway.db, principal.subject)) >= MAX_CONNECTIONS_PER_OWNER) {
      return refuse(c, action, {
        status: 409,
        error: 'limit_reached',
        message: `You already have ${MAX_CONNECTIONS_PER_OWNER} connections, the most allowed; delete one first`,
      });
    }
    try {
      await assertPublicDestination(body.data.url, gateway.destinationPolicy);
    } catch (error) {
      if (error instanceof SafeFetchError) {
        return refuse(c, action, { status: 400, error: error.code, message: error.message });
      }
      throw error;
    }
    const credential = credentialFrom(body.data.credential);
    if ('error' in credential) return refuse(c, action, credential);
    let created: UpstreamConnection;
    try {
      created = await gateway.connections.add(principal.subject, {
        name: body.data.name,
        url: body.data.url,
        credential,
      });
    } catch (error) {
      if (error instanceof ConnectionStoreError) {
        const status = error.code === 'name_taken' ? 409 : 400;
        return refuse(c, action, { status, error: error.code, message: error.message });
      }
      throw error;
    }
    await gateway.audit.record(principal, { action, outcome: 'success', target: created.id });
    return c.json(await testAndRefresh(c, created), 201);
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
    const action = 'gateway.connection.update';
    const id = c.req.param('id');
    const body = await parseBody(c, ConnectionPatch);
    if (!body.ok) return refuse(c, action, body, id);
    let credential: UpstreamCredential | undefined;
    if (body.data.credential !== undefined) {
      const parsed = credentialFrom(body.data.credential);
      if ('error' in parsed) return refuse(c, action, parsed, id);
      credential = parsed;
    }
    const missing = { status: 404, error: 'not_found', message: 'No such connection' } as const;
    let connection = await gateway.connections.get(principal.subject, id);
    if (!connection) return refuse(c, action, missing, id);
    if (body.data.enabled !== undefined) {
      connection = await gateway.connections.update(principal.subject, id, { enabled: body.data.enabled });
      if (!connection) return refuse(c, action, missing, id);
    }
    let revoked: boolean | null = null;
    if (credential) {
      const replacingGrant = connection.authType === 'oauth';
      if (replacingGrant) revoked = await revokeConnectionGrant(gateway, principal.subject, id);
      if (!(await gateway.connections.setCredential(principal.subject, id, credential))) {
        return refuse(c, action, missing, id);
      }
      connection = (await gateway.connections.get(principal.subject, id)) ?? connection;
    }
    await gateway.audit.record(principal, {
      action,
      outcome: 'success',
      target: id,
      detail: {
        ...(body.data.enabled !== undefined ? { enabled: body.data.enabled } : {}),
        // Which kind of credential was stored, never its value.
        ...(credential ? { authReplaced: true, authType: credential.type } : {}),
        ...(revoked !== null ? { grantRevoked: revoked } : {}),
      },
    });
    if (!credential) return c.json({ connection: connectionView(connection) });
    return c.json(await testAndRefresh(c, connection));
  });

  api.delete('/connections/:id', async (c) => {
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    const connection = await gateway.connections.get(principal.subject, id);
    if (!connection) return notFound(c);
    // Revoke an OAuth grant at its authorization server first (best effort, RFC 7009).
    const revoked =
      connection.authType === 'oauth' ? await revokeConnectionGrant(gateway, principal.subject, id) : null;
    // One batch removes the connection with its credential, catalog, approvals and policies.
    if (!(await gateway.connections.remove(principal.subject, id))) return notFound(c);
    await gateway.audit.record(principal, {
      action: 'gateway.connection.remove',
      outcome: 'success',
      target: id,
      ...(revoked !== null ? { detail: { grantRevoked: revoked } } : {}),
    });
    return c.body(null, 204);
  });

  api.get('/connections/:id/health', async (c) => {
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    return c.json({ health: healthView(connection, await oauthSummary(c.var.gateway, connection)) });
  });

  /** Health check: initialize plus one tools/list page. Never invokes a tool or changes the catalog. */
  api.post('/connections/:id/test', async (c) => {
    const { gateway, principal } = c.var;
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const startedAt = Date.now();
    const outcome = await withRenewal(gateway, connection, (current) => testUpstream(gateway, current));
    await gateway.audit.record(principal, {
      action: 'gateway.connection.test',
      outcome: outcome.ok ? 'success' : 'error',
      target: connection.id,
      detail: { durationMs: Date.now() - startedAt, ...(outcome.ok ? {} : { code: outcome.error.code }) },
    });
    const health = healthView(outcome.connection, await oauthSummary(gateway, outcome.connection));
    return c.json({
      ok: outcome.ok,
      connection: connectionView(outcome.connection),
      health,
      ...(outcome.ok ? {} : { error: outcome.error.code, message: outcome.error.message }),
    });
  });

  api.post('/connections/:id/refresh', async (c) => {
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const outcome = await withRenewal(c.var.gateway, connection, (current) =>
      refreshConnection(c.var.gateway, current),
    );
    await auditRefresh(c.var.gateway, c.var.principal, outcome);
    return outcome.ok
      ? c.json({ connection: connectionView(outcome.connection), catalog: outcome.summary })
      : c.json({ error: outcome.error.code, message: outcome.error.message }, 502);
  });
}
