import type { Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { isOpaqueValue, isScope, OAUTH_LIMITS, type OAuthGrant } from '../../upstream/oauth-grant.js';
import { OAuthFlowError, type OAuthFlowErrorCode } from '../../upstream/oauth-http.js';
import {
  gatewayClientMetadata,
  OAUTH_CALLBACK_PATH,
  OAUTH_CLIENT_METADATA_PATH,
} from '../../upstream/oauth-service.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { type ApiEnv, apiError, parseBody } from './rest-helpers.js';
import { auditRefresh, refreshConnection, testUpstream } from './upstream-ops.js';

/**
 * Upstream OAuth routes. `POST /connections/:id/oauth/start` (behind the `mcp:manage` gate) returns
 * the authorization URL to open; the authorization server then redirects the browser to the public
 * callback, which is authenticated by the single-use, owner- and connection-bound `state` alone,
 * because the browser carries no gateway token. The callback also serves the gateway's client ID
 * metadata document.
 */
const StartBody = z
  .object({
    scope: z.string().max(OAUTH_LIMITS.maxScopeLength).optional(),
    client: z
      .object({
        id: z.string().max(OAUTH_LIMITS.maxClientIdLength),
        secret: z.string().max(OAUTH_LIMITS.maxClientSecretLength).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const START_STATUS: Record<OAuthFlowErrorCode, ContentfulStatusCode> = {
  blocked_destination: 400,
  client_required: 409,
  unsupported_server: 422,
  invalid_state: 429,
  discovery_failed: 502,
  client_registration_failed: 502,
  issuer_mismatch: 502,
  authorization_denied: 502,
  token_request_failed: 502,
  invalid_grant: 502,
};

/** The grant an `oauth` connection holds, without refreshing it; null when it has none or it is unreadable. */
async function currentGrant(gateway: GatewayContext, owner: string, id: string): Promise<OAuthGrant | null> {
  try {
    return (await gateway.connections.peekCredential(owner, id))?.oauth ?? null;
  } catch {
    // An unreadable credential (for example a retired key) cannot be revoked; deletion still proceeds.
    return null;
  }
}

/**
 * Revoke the connection's current OAuth grant at its authorization server (RFC 7009), best effort.
 * Returns null when the connection holds no grant, else whether the server confirmed revocation.
 */
export async function revokeConnectionGrant(
  gateway: GatewayContext,
  owner: string,
  id: string,
): Promise<boolean | null> {
  const grant = await currentGrant(gateway, owner, id);
  return grant ? gateway.oauth.revoke(grant) : null;
}

export function registerOAuthRoutes(api: Hono<ApiEnv>): void {
  api.post('/connections/:id/oauth/start', async (c) => {
    const { gateway, principal } = c.var;
    const action = 'gateway.connection.oauth.start';
    const id = c.req.param('id');
    const refuse = async (status: ContentfulStatusCode, error: string, message: string) => {
      await gateway.audit.record(principal, { action, outcome: 'denied', target: id, detail: { reason: error } });
      return apiError(c, status, error, message);
    };
    const body = await parseBody(c, StartBody);
    if (!body.ok) return refuse(body.status, body.error, body.message);
    const { scope, client } = body.data;
    if (scope !== undefined && !isScope(scope))
      return refuse(400, 'invalid_request', 'scope is not a valid OAuth scope');
    if (
      client &&
      (!isOpaqueValue(client.id, OAUTH_LIMITS.maxClientIdLength) ||
        (client.secret !== undefined && !isOpaqueValue(client.secret, OAUTH_LIMITS.maxClientSecretLength)))
    ) {
      return refuse(400, 'invalid_request', 'client id and secret must be non-empty visible ASCII without spaces');
    }
    const connection = await gateway.connections.get(principal.subject, id);
    if (!connection) return refuse(404, 'not_found', 'No such connection');
    const current = await currentGrant(gateway, principal.subject, id);
    try {
      const started = await gateway.oauth.start(
        principal.subject,
        { id, url: connection.url },
        {
          ...(scope !== undefined ? { scope } : {}),
          ...(client ? { client: { id: client.id, ...(client.secret ? { secret: client.secret } : {}) } } : {}),
          ...(current ? { current } : {}),
        },
      );
      await gateway.audit.record(principal, {
        action,
        outcome: 'success',
        target: id,
        detail: { registration: started.registration },
      });
      return c.json(started);
    } catch (error) {
      if (!(error instanceof OAuthFlowError)) throw error;
      await gateway.audit.record(principal, { action, outcome: 'error', target: id, detail: { code: error.code } });
      return apiError(c, START_STATUS[error.code], error.code, error.message);
    }
  });
}

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  // The callback URL carries the authorization code; never leak it in a Referer.
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function page(c: Context, status: ContentfulStatusCode, title: string, message: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
  return c.body(html, status, PAGE_HEADERS);
}

/** The audit principal of a callback: the flow's owner, acting through the browser redirect. */
function callbackPrincipal(owner: string): Principal {
  return { subject: owner, clientId: 'oauth-callback', scopes: [], expiresAt: 0 };
}

async function finishConnection(gateway: GatewayContext, principal: Principal, connection: UpstreamConnection) {
  const test = await testUpstream(gateway, connection);
  if (!test.ok) {
    await gateway.connections.update(connection.owner, connection.id, { lastErrorCode: test.error.code });
    return test;
  }
  const refreshed = await refreshConnection(gateway, test.connection);
  await auditRefresh(gateway, principal, refreshed);
  return refreshed;
}

/** Public routes: the authorization callback and the client ID metadata document. */
export function registerOAuthPublicRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
): void {
  app.get(OAUTH_CLIENT_METADATA_PATH, (c) => {
    const document = gatewayClientMetadata(new URL(services.config.resourceUrl).origin);
    if (!document) return apiError(c, 404, 'not_found', 'This gateway is not on a public HTTPS origin');
    c.header('Cache-Control', 'public, max-age=3600');
    return c.json(document);
  });

  app.get(OAUTH_CALLBACK_PATH, async (c) => {
    let gateway: GatewayContext;
    try {
      gateway = await load(services);
    } catch (error) {
      if (error instanceof GatewayUnavailableError) {
        return page(c, 503, 'Gateway unavailable', 'The gateway cannot finish the authorization right now.');
      }
      throw error;
    }
    const action = 'gateway.connection.oauth.authorize';
    const result = await gateway.oauth.complete(new URL(c.req.url).searchParams);
    if (!result.ok) {
      const { error, binding } = result;
      if (binding) {
        const principal = callbackPrincipal(binding.owner);
        // The status is left alone: a cancelled re-authorization must not break a working grant.
        await gateway.connections.update(binding.owner, binding.connectionId, {
          lastError: error.message,
          lastErrorCode: error.code,
        });
        await gateway.audit.record(principal, {
          action,
          outcome: 'error',
          target: binding.connectionId,
          detail: { code: error.code },
        });
      }
      return page(c, 400, 'Authorization failed', error.message);
    }
    const { owner, connectionId, grant } = result;
    const principal = callbackPrincipal(owner);
    const connection = await gateway.connections.get(owner, connectionId);
    if (!connection) {
      // The connection was deleted while the user was authorizing: do not keep the grant alive.
      await gateway.oauth.revoke(grant);
      return page(c, 404, 'Connection removed', 'The connection was deleted before the authorization finished.');
    }
    const previous = await currentGrant(gateway, owner, connectionId);
    await gateway.connections.setCredential(owner, connectionId, { type: 'oauth', oauth: grant });
    if (previous && previous.accessToken !== grant.accessToken) await gateway.oauth.revoke(previous);
    await gateway.audit.record(principal, {
      action,
      outcome: 'success',
      target: connectionId,
      detail: { authType: 'oauth', registration: grant.client.registration },
    });
    const outcome = await finishConnection(gateway, principal, connection);
    return outcome.ok
      ? page(c, 200, 'Connection authorized', `"${connection.name}" is connected. You can close this window.`)
      : page(
          c,
          200,
          'Connection authorized',
          `"${connection.name}" is authorized, but the upstream check failed: ${outcome.error.message}`,
        );
  });
}
