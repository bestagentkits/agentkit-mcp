import type { Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { createApiVaultStore } from '../../apivault/store.js';
import { recordDurably } from '../../audit/audit.js';
import { mayCallHost, rateLimitKey } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import { resetRefreshFailures } from '../../catalog/refresh-state.js';
import { createOAuthFinishSealer, OAUTH_FINISH_PATH, oauthFinishCookie } from '../../console/session.js';
import { rateLimitNetwork } from '../../net/ip.js';
import { logFailure } from '../../observability/log-line.js';
import { type Trace, traceOf } from '../../telemetry/tracer.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { parseStoredCredential, type UpstreamCredential } from '../../upstream/credential.js';
import { isFlowToken } from '../../upstream/oauth-flow-store.js';
import { isOpaqueValue, isScope, OAUTH_LIMITS } from '../../upstream/oauth-grant.js';
import { OAuthFlowError, type OAuthFlowErrorCode, sha256Base64Url } from '../../upstream/oauth-http.js';
import {
  type CallbackAdmission,
  gatewayClientMetadata,
  OAUTH_CALLBACK_PATH,
  OAUTH_CLIENT_METADATA_PATH,
} from '../../upstream/oauth-service.js';
import type { ModuleServices } from '../module.js';
import { connectionHealth } from './connection-health.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { auditRateLimited, rateLimitMessage } from './rate-limit.js';
import { connectionPlacementMoves, editorOf } from './rest-api-vault.js';
import { type ApiContext, type ApiEnv, apiError, parseBody, readCappedText } from './rest-helpers.js';
import { hostRefusal } from './service-access.js';
import { budgetScope } from './service-tenants.js';
import {
  auditRefresh,
  currentGrant,
  isRenewalBusy,
  RENEWAL_BUSY_RETRY_AFTER_S,
  refreshConnection,
  testUpstream,
} from './upstream-ops.js';
import { connectionView } from './views.js';

/**
 * Upstream OAuth routes, in the order a flow uses them:
 *
 * 1. `POST /connections/:id/oauth/start` (management API) returns the authorization URL to open.
 * 2. The authorization server redirects the browser to the public callback (`GET`). It checks the
 *    single-use state, the callback path and `iss`, parks the code without exchanging it, and shows
 *    a page naming the connection and the issuer with a confirm button.
 * 3. The confirm button (`POST`, carrying the state and a nonce rendered only to that browser) shows
 *    a one-time confirmation code.
 * 4. `POST /connections/:id/oauth/complete` (management API, the owner's own token) redeems the
 *    code; only then is the code exchanged and the grant stored.
 *
 * Steps 2 and 3 carry no gateway token, so on their own they can never attach a grant: if the
 * owner sent the authorization URL to someone else, that person would also have to hand back the
 * confirmation code, which the page tells them never to do.
 */
export const StartBody = z
  .object({
    scope: z.string().max(OAUTH_LIMITS.maxScopeLength).optional(),
    client: z
      .object({
        id: z.string().max(OAUTH_LIMITS.maxClientIdLength),
        secret: z.string().max(OAUTH_LIMITS.maxClientSecretLength).optional(),
      })
      .strict()
      .optional(),
    /**
     * Only for a REST collection with the `oauth` protocol staged (ADR 0044): the authorization
     * server's issuer, for an API that publishes no protected resource metadata.
     */
    issuer: z.string().max(OAUTH_LIMITS.maxUrlLength).optional(),
  })
  .strict();

export const CompleteBody = z.object({ code: z.string().max(64) }).strict();

export const FLOW_STATUS: Record<OAuthFlowErrorCode, ContentfulStatusCode> = {
  blocked_destination: 400,
  invalid_state: 400,
  client_required: 409,
  unsupported_server: 422,
  too_many_pending: 429,
  invalid_client: 502,
  unauthorized_client: 502,
  discovery_failed: 502,
  client_registration_failed: 502,
  issuer_mismatch: 502,
  authorization_denied: 502,
  token_request_failed: 502,
  invalid_grant: 502,
};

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
    const { scope, client, issuer } = body.data;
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
    // A REST connection (ADR 0033) is authorized with OAuth only where the `oauth` protocol is
    // staged (ADR 0044); its resource is the active environment's base URL.
    if (connection.kind === 'database')
      return refuse(409, 'oauth_not_supported', 'Use a runner grant for database connections');
    let resourceUrl = connection.url;
    if (connection.kind === 'rest') {
      if (!gateway.config.apiVaultEnabled || !gateway.config.apiVaultProtocols.includes('oauth')) {
        return refuse(
          409,
          'oauth_not_supported',
          'A REST connection is authorized with OAuth only when the oauth protocol is enabled (API_VAULT_PROTOCOLS); store its credential',
        );
      }
      const active = await createApiVaultStore(gateway.db, gateway.now).activeEnvironment(principal.subject, id);
      if (!active) return refuse(409, 'no_environment', 'The REST connection has no active environment to authorize');
      resourceUrl = active.baseUrl;
    } else if (issuer !== undefined) {
      return refuse(400, 'invalid_request', 'issuer applies only to a REST collection; an MCP server is discovered');
    }
    if (!mayCallHost(principal, resourceUrl)) {
      const { message, hint } = hostRefusal(gateway, principal);
      return refuse(400, 'blocked_destination', `${message}. ${hint}`);
    }
    if (issuer !== undefined) {
      try {
        const url = new URL(issuer);
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error();
      } catch {
        return refuse(400, 'invalid_request', 'issuer must be an https URL without credentials, query or fragment');
      }
    }
    // Metered before any outbound request: each start may discover and register at a third party.
    const limited = await gateway.rateLimiter.checkAndConsume(rateLimitKey(principal), 'oauth_start');
    if (!limited.ok) {
      await auditRateLimited(gateway.audit, principal, action, limited, id);
      c.header('Retry-After', String(limited.retryAfter));
      return c.json({ error: limited.error, message: rateLimitMessage(limited), retryAfter: limited.retryAfter }, 429);
    }
    try {
      const started = await gateway.oauth.start(
        principal.subject,
        { id, url: resourceUrl },
        {
          ...(scope !== undefined ? { scope } : {}),
          ...(issuer !== undefined ? { issuer } : {}),
          // A person (directly or through a delegated agent) can sign in to the console; a service
          // principal cannot, so it keeps redeeming the confirmation code through the API.
          ...(principal.kind !== 'service' ? { browserFinish: true } : {}),
          ...(client ? { client: { id: client.id, ...(client.secret ? { secret: client.secret } : {}) } } : {}),
        },
        budgetScope(principal),
      );
      await gateway.audit.record(principal, {
        action,
        outcome: 'success',
        target: id,
        detail: { registration: started.registration },
      });
      return c.json({
        ...started,
        next: `Open authorizationUrl in your browser and approve access; the gateway's page then finishes the connection (it asks you to sign in with AgentKit when needed). Only if it shows a confirmation code instead, submit it with POST /api/v1/connections/${id}/oauth/complete {"code": "..."}`,
      });
    } catch (error) {
      if (!(error instanceof OAuthFlowError)) throw error;
      const outcome = error.code === 'too_many_pending' ? 'denied' : 'error';
      await gateway.audit.record(principal, { action, outcome, target: id, detail: { code: error.code } });
      // The sign-in server is often on another host than the server itself: say who can allow it.
      const limited = error.code === 'blocked_destination' && principal.agentAccess?.hosts !== undefined;
      const { message, hint } = hostRefusal(gateway, principal);
      const text = limited ? `${error.message}. ${message}. ${hint}` : error.message;
      return apiError(c, FLOW_STATUS[error.code], error.code, text);
    }
  });

  /**
   * Renew the connection's OAuth grant now with its refresh token, without waiting for the next call
   * to need it. A grant that cannot be renewed (none stored, no refresh token, or refused for good by
   * its authorization server) answers 409 `authorization_required`: reconnect through `oauth/start`.
   * A renewal the authorization server fails answers 502 `renewal_failed` and is noted on the
   * connection, also when the current access token is still usable and stays in use.
   * The stored renewal is recorded as `gateway.connection.renew` (security retention), best effort as
   * every renewal is, since the authorization server already issued the new token; a refusal or
   * failure is recorded durably as `gateway.connection.oauth.renew` (503 `audit_unavailable` when
   * that record cannot be stored).
   */
  api.post('/connections/:id/oauth/renew', async (c) => {
    const { gateway, principal } = c.var;
    const action = 'gateway.connection.oauth.renew';
    const owner = principal.subject;
    const id = c.req.param('id');
    const fail = async (
      status: ContentfulStatusCode,
      error: string,
      message: string,
      outcome: 'denied' | 'error' = 'denied',
    ) => {
      await recordDurably(gateway.db, gateway.audit, principal, {
        action,
        outcome,
        target: id,
        detail: { code: error },
      });
      return apiError(c, status, error, message);
    };
    const connection = await gateway.connections.get(owner, id);
    if (!connection) return fail(404, 'not_found', 'No such connection');
    if (connection.authType !== 'oauth') {
      return fail(409, 'not_oauth', 'This connection does not use OAuth; there is no grant to renew');
    }
    const reconnect = `reconnect it: POST /api/v1/connections/${id}/oauth/start`;
    const stored = (await gateway.connections.peekCredential(owner, id))?.oauth;
    if (!stored) return fail(409, 'authorization_required', `The connection holds no OAuth grant; ${reconnect}`);
    if (!stored.refreshToken) {
      return fail(
        409,
        'authorization_required',
        `The grant has no refresh token, so it cannot be renewed; ${reconnect}`,
      );
    }
    const renewal = await gateway.connections.refreshOAuth(owner, id, principal);
    if (renewal.failure) {
      const { code, message } = renewal.failure;
      if (code === 'renewal_busy') {
        c.header('Retry-After', String(RENEWAL_BUSY_RETRY_AFTER_S));
        return fail(503, 'renewal_busy', message, 'error');
      }
      await gateway.connections.update(owner, id, { lastErrorCode: code, lastError: message });
      if (code === 'auth_required') {
        return fail(409, 'authorization_required', `${message}; ${reconnect}`, 'error');
      }
      return fail(502, 'renewal_failed', message, 'error');
    }
    // A renewed grant fixes the connection, so earlier failures no longer back off the scheduler.
    if (renewal.renewed) await resetRefreshFailures(gateway.db, owner, id);
    const current = (await gateway.connections.get(owner, id)) ?? connection;
    return c.json({
      renewed: renewal.renewed,
      connection: connectionView(current),
      health: await connectionHealth(gateway, current),
    });
  });

  api.post('/connections/:id/oauth/complete', async (c) => {
    const { gateway, principal } = c.var;
    const action = 'gateway.connection.oauth.authorize';
    const owner = principal.subject;
    const id = c.req.param('id');
    const fail = async (
      status: ContentfulStatusCode,
      error: string,
      message: string,
      outcome: 'denied' | 'error' = 'denied',
    ) => {
      await gateway.audit.record(principal, { action, outcome, target: id, detail: { code: error } });
      return apiError(c, status, error, message);
    };
    const body = await parseBody(c, CompleteBody);
    if (!body.ok) return fail(body.status, body.error, body.message);
    const connection = await gateway.connections.get(owner, id);
    if (!connection) return fail(404, 'not_found', 'No such connection');
    const result = await gateway.oauth.complete(owner, id, body.data.code);
    if (!result.ok) {
      const { error } = result;
      if (result.exchanged) {
        // The status is left alone: a failed re-authorization must not break a working grant.
        await gateway.connections.update(owner, id, { lastError: error.message, lastErrorCode: error.code });
      }
      return fail(FLOW_STATUS[error.code], error.code, error.message, result.exchanged ? 'error' : 'denied');
    }
    const { grant } = result;
    const previous = await currentGrant(gateway, owner, id);
    if (!(await storeGrant(c, connection, { type: 'oauth', oauth: grant }))) {
      // The connection was deleted while the code was being exchanged: do not keep the grant alive.
      await gateway.oauth.revoke(grant);
      return fail(404, 'not_found', 'The connection was deleted before the authorization finished');
    }
    // A new authorization fixes the connection, so earlier failures no longer back off the scheduler.
    await resetRefreshFailures(gateway.db, owner, id);
    // The same client at the same server: many servers end every token of that client and user on
    // any revocation, which would kill the new grant. The old refresh token was replaced or lapses.
    const replacesClient = previous && (previous.issuer !== grant.issuer || previous.client.id !== grant.client.id);
    const revoked = replacesClient ? await gateway.oauth.revoke(previous) : null;
    await gateway.audit.record(principal, {
      action,
      outcome: 'success',
      target: id,
      detail: {
        authType: 'oauth',
        registration: grant.client.registration,
        ...(previous ? { grantRevoked: revoked } : {}),
      },
    });
    const outcome = await finishConnection(gateway, principal, connection, traceOf(c.req.raw));
    return c.json(
      outcome.ok
        ? { connection: connectionView(outcome.connection), catalog: outcome.summary }
        : { connection: connectionView(outcome.connection), error: outcome.error.code, message: outcome.error.message },
    );
  });
}

/** How often a new authorization is stored again when the active environment changes meanwhile. */
const GRANT_ATTEMPTS = 3;

/**
 * Store a new authorization. On a REST connection it replaces what the operations send, like a
 * credential set by hand (ADR 0034): approvals still usable are voided with it, and when it changes
 * the fingerprints, its editor is recorded and the catalog approvals are forgotten. False when the
 * connection is gone.
 */
async function storeGrant(c: ApiContext, connection: UpstreamConnection, input: UpstreamCredential) {
  const { gateway, principal } = c.var;
  const { owner, id } = connection;
  if (connection.kind !== 'rest') return gateway.connections.setCredential(owner, id, input);
  // As it is stored, with the header it adds: the placement compared below.
  const credential = parseStoredCredential(input);
  const vault = createApiVaultStore(gateway.db, gateway.now);
  for (let attempt = 1; ; attempt += 1) {
    const { edits, moves, decidedOn } = await connectionPlacementMoves(gateway, vault, connection, credential);
    if (!(await gateway.connections.get(owner, id))) return false;
    try {
      await gateway.db.batch([
        decidedOn.statement,
        ...(await gateway.connections.credentialStatements(owner, id, credential)),
        vault.voidApprovals(owner, id),
        ...(edits ? vault.markEdited(owner, id, editorOf(principal), ['credential']) : []),
        ...(moves ? [vault.forgetEnvironmentApprovals(owner, id)] : []),
      ]);
      return true;
    } catch (error) {
      // The code is spent, so a concurrent change of the active environment is decided on again here.
      if (attempt === GRANT_ATTEMPTS || (await decidedOn.holds())) throw error;
    }
  }
}

/** Security headers of every callback page; `formAction` is the only place a form may post to. */
function pageHeaders(formAction: "'none'" | "'self'") {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action ${formAction}`,
    // The callback URL carries the authorization code; never leak it in a Referer.
    'Referrer-Policy': 'no-referrer',
    // `no-transform`: an edge must not inject scripts (such as an analytics beacon) into this page.
    'Cache-Control': 'no-store, no-transform',
    'X-Content-Type-Options': 'nosniff',
  } as const;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function render(
  c: Context,
  status: ContentfulStatusCode,
  title: string,
  paragraphs: readonly string[],
  form?: { action: string; fields: Record<string, string>; button: string },
): Response {
  const text = paragraphs.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
  const formHtml = form
    ? `<form method="post" action="${escapeHtml(form.action)}">${Object.entries(form.fields)
        .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
        .join('')}<button type="submit">${escapeHtml(form.button)}</button></form>`
    : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1>${text}${formHtml}</body></html>`;
  return c.body(html, status, pageHeaders(form ? "'self'" : "'none'"));
}

function page(c: Context, status: ContentfulStatusCode, title: string, message: string): Response {
  return render(c, status, title, [message]);
}

/** The audit principal of a callback step: the flow's owner, acting through the browser redirect. */
function callbackPrincipal(owner: string): Principal {
  return { subject: owner, clientId: 'oauth-callback', scopes: [], expiresAt: 0, kind: 'system' };
}

async function finishConnection(
  gateway: GatewayContext,
  principal: Principal,
  connection: UpstreamConnection,
  trace: Trace | undefined,
) {
  const test = await testUpstream(gateway, connection, trace);
  if (!test.ok) {
    if (isRenewalBusy(test.error)) return test;
    const updated = await gateway.connections.update(connection.owner, connection.id, {
      lastErrorCode: test.error.code,
    });
    return { ...test, connection: updated ?? test.connection };
  }
  const refreshed = await refreshConnection(gateway, test.connection, { trace });
  await auditRefresh(gateway, principal, refreshed);
  return refreshed;
}

const MAX_FORM_BYTES = 4096;

/**
 * The per-client rate limit of the unauthenticated callback routes, applied only once a request
 * matched a live flow (see {@link CallbackAdmission}), so requests with an unknown state cost one
 * read and never a counter write. The key is a hash of the client's network (an IPv4 address or an
 * IPv6 /64, see {@link rateLimitNetwork}), so the counter table holds no address. Fails closed:
 * when the limit cannot be checked, the request is refused too. `refusal` builds the page to send.
 */
function callbackAdmission(c: Context, gateway: GatewayContext) {
  let retryAfter = 60;
  const admit: CallbackAdmission = async () => {
    try {
      const network = rateLimitNetwork(gateway.clientAddress(c.req.raw) ?? '');
      const key = network ? `ip:${(await sha256Base64Url(`oauth-callback\n${network}`)).slice(0, 22)}` : 'ip:unknown';
      const decision = await gateway.rateLimiter.checkAndConsume(key, 'oauth_callback');
      if (decision.ok) return true;
      retryAfter = decision.retryAfter;
    } catch (error) {
      logFailure('gateway.oauth', 'callback_rate_limit_failed', error);
    }
    return false;
  };
  const refusal = () => {
    c.header('Retry-After', String(retryAfter));
    return page(
      c,
      429,
      'Too many requests',
      'Too many authorization requests from this network; wait a minute and try again.',
    );
  };
  return { admit, refusal };
}

/** The page for a callback or confirmation whose state is unknown, expired, used or malformed. */
function unknownFlowPage(c: Context, step: 'callback' | 'confirm') {
  return page(
    c,
    400,
    'Authorization failed',
    step === 'callback'
      ? 'This authorization response is unknown, expired or was already used; start the authorization again'
      : 'This confirmation is unknown, expired or was already used; start the authorization again',
  );
}

/** Public routes: the authorization callback (both steps) and the client ID metadata document. */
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

  // With "Sign in with AgentKit", the browser finishes the flow with the owner's console session
  // (`console/oauth-finish.ts`); without it, the owner redeems the confirmation code through the API.
  const { config } = services;
  const finishSealer =
    config.consoleEnabled && config.consoleOAuthClientId && config.dataEncryptionKeys
      ? createOAuthFinishSealer(
          {
            keys: config.dataEncryptionKeys,
            ...(config.dataEncryptionKeyId ? { currentKeyId: config.dataEncryptionKeyId } : {}),
          },
          config.resourceUrl,
        )
      : undefined;

  const gatewayOrPage = async (c: Context): Promise<GatewayContext | Response> => {
    try {
      return await load(services);
    } catch (error) {
      if (error instanceof GatewayUnavailableError) {
        return page(c, 503, 'Gateway unavailable', 'The gateway cannot finish the authorization right now.');
      }
      throw error;
    }
  };

  const callback = async (c: Context) => {
    const url = new URL(c.req.url);
    // A malformed state can match no flow: refused before any database access.
    if (!isFlowToken(url.searchParams.get('state'))) return unknownFlowPage(c, 'callback');
    const gateway = await gatewayOrPage(c);
    if (gateway instanceof Response) return gateway;
    const limit = callbackAdmission(c, gateway);
    const result = await gateway.oauth.callback(url.pathname, url.searchParams, limit.admit);
    if (!result.ok) {
      if (result.refused) return limit.refusal();
      const { error, binding } = result;
      if (binding) {
        // The status is left alone: a cancelled re-authorization must not break a working grant.
        await gateway.connections.update(binding.owner, binding.connectionId, {
          lastError: error.message,
          lastErrorCode: error.code,
        });
        await gateway.audit.record(callbackPrincipal(binding.owner), {
          action: 'gateway.connection.oauth.authorize',
          outcome: 'error',
          target: binding.connectionId,
          detail: { code: error.code },
        });
      }
      return page(c, 400, 'Authorization failed', error.message);
    }
    const { binding, issuer, nonce, browserFinish } = result;
    const connection = await gateway.connections.get(binding.owner, binding.connectionId);
    if (!connection) {
      return page(c, 404, 'Connection removed', 'The connection was deleted before the authorization finished.');
    }
    return render(
      c,
      200,
      'Confirm the connection',
      [
        `An AgentKit gateway account asks to connect its MCP server connection "${connection.name}" to your account at ${issuer}.`,
        'Continue only if you started this yourself, from your own gateway account. If someone sent you this link, close this window: continuing would let them use your account.',
      ],
      {
        action: url.pathname,
        fields: {
          state: url.searchParams.get('state') ?? '',
          nonce,
          // Choosing the browser finish grants nothing: the finish page redeems only for the owner.
          ...(finishSealer && browserFinish ? { finish: 'browser' } : {}),
        },
        button: 'Continue',
      },
    );
  };

  const confirm = async (c: Context) => {
    const text = await readCappedText(c.req.raw, MAX_FORM_BYTES);
    const form = new URLSearchParams(text ?? '');
    const state = form.get('state');
    const nonce = form.get('nonce');
    // A malformed state or nonce can match no flow: refused before any database access.
    if (!isFlowToken(state) || !isFlowToken(nonce)) return unknownFlowPage(c, 'confirm');
    const gateway = await gatewayOrPage(c);
    if (gateway instanceof Response) return gateway;
    const limit = callbackAdmission(c, gateway);
    const result = await gateway.oauth.confirm(state, nonce, limit.admit);
    if (!result.ok)
      return result.refused ? limit.refusal() : page(c, 400, 'Authorization failed', result.error.message);
    const { binding, confirmationCode, expiresAt } = result;
    await gateway.audit.record(callbackPrincipal(binding.owner), {
      action: 'gateway.connection.oauth.confirm',
      outcome: 'success',
      target: binding.connectionId,
    });
    if (finishSealer && form.get('finish') === 'browser') {
      // The owner finishes in this browser, signed in to the console; the code never reaches the page.
      const connection = await gateway.connections.get(binding.owner, binding.connectionId);
      if (!connection) {
        return page(c, 404, 'Connection removed', 'The connection was deleted before the authorization finished.');
      }
      const sealed = await finishSealer.seal({
        owner: binding.owner,
        connectionId: binding.connectionId,
        connectionName: connection.name,
        code: confirmationCode,
        expiresAt: Math.floor(expiresAt / 1000),
      });
      c.header(
        'Set-Cookie',
        oauthFinishCookie(services.config.resourceUrl, sealed, (expiresAt - gateway.now()) / 1000),
      );
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      return c.redirect(OAUTH_FINISH_PATH, 303);
    }
    const left = Math.max(1, Math.floor((expiresAt - gateway.now()) / 60_000));
    const minutes = left === 1 ? '1 minute' : `${left} minutes`;
    return render(c, 200, 'One more step', [
      `Confirmation code: ${confirmationCode}`,
      `Submit it from your own management client within ${minutes}: POST /api/v1/connections/${binding.connectionId}/oauth/complete with {"code": "${confirmationCode}"}.`,
      'Never give this code to anyone else: whoever submits it gets access to your upstream account.',
    ]);
  };

  for (const path of [OAUTH_CALLBACK_PATH, `${OAUTH_CALLBACK_PATH}/:issuerKey`]) {
    app.get(path, callback);
    app.post(path, confirm);
  }
}
