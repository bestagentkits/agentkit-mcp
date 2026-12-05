import type { Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Principal } from '../../auth/verifier.js';
import { EMA_TOKEN_PATH } from '../../enterprise/ema-metadata.js';
import { EMA_ACCESS_TOKEN_TTL_SECONDS, JWT_BEARER_GRANT } from '../../enterprise/ema-model.js';
import type { TrustedIssuer } from '../../enterprise/ema-store.js';
import { hashSecret, mintEmaAccessToken, sameHash } from '../../enterprise/ema-tokens.js';
import {
  grantedScopes,
  IdJagError,
  type IdJagFailure,
  IdJagKeysUnavailableError,
  routeIdJag,
  verifyIdJag,
} from '../../enterprise/id-jag.js';
import { rateLimitNetwork } from '../../net/ip.js';
import { sha256Base64Url } from '../../upstream/oauth-http.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { REFUSAL_AUDIT_WINDOW_MS } from './limits.js';
import { readCappedText } from './rest-helpers.js';

/**
 * The gateway's Enterprise-Managed Authorization token endpoint (MCP extension
 * `io.modelcontextprotocol/enterprise-managed-authorization`, revision 2026-07-28): an organization's
 * registered confidential client presents an ID-JAG its enterprise IdP issued for this gateway, as an
 * RFC 7523 JWT bearer grant, and gets a short-lived opaque access token for the linked AgentKit user,
 * narrowed to the organization's policy for the link's role. No refresh token is issued.
 *
 * Errors follow RFC 6749 section 5.2 with one fixed description per code, so a refusal never says
 * which check failed; the reason is audited (once per organization, reason and minute) under the
 * organization's admin. An assertion naming an issuer no organization trusts is refused before any
 * write and is not audited, so unauthenticated callers cannot fill the audit table.
 */

/** Largest token request body read. An ID-JAG is a few kilobytes; 16 KiB leaves room for the rest. */
const MAX_TOKEN_REQUEST_BYTES = 16 * 1024;
const CLIENT_ID = /^[\x21-\x7e]{1,255}$/;
const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/;
const MAX_REQUESTED_SCOPES = 16;
const TOKEN_CLIENT_ID = 'ema-token-endpoint';

type TokenErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_scope'
  | 'invalid_target'
  | 'unsupported_grant_type'
  | 'access_denied'
  | 'temporarily_unavailable'
  | 'rate_limited';

const DESCRIPTIONS: Record<TokenErrorCode, string> = {
  invalid_request: 'The token request is malformed',
  invalid_client: 'Client authentication failed',
  invalid_grant: 'The assertion is invalid, expired, replayed or not issued for this server',
  invalid_scope: 'None of the requested scopes can be granted to this identity',
  invalid_target: 'The requested resource is not served by this authorization server',
  unsupported_grant_type: `Only the ${JWT_BEARER_GRANT} grant with an ID-JAG is accepted`,
  access_denied: 'This enterprise identity is not authorized to use this gateway',
  temporarily_unavailable: 'The authorization server cannot answer right now; retry later',
  rate_limited: 'Too many token requests from this network; retry later',
};

const STATUS: Record<TokenErrorCode, ContentfulStatusCode> = {
  invalid_request: 400,
  invalid_client: 401,
  invalid_grant: 400,
  invalid_scope: 400,
  invalid_target: 400,
  unsupported_grant_type: 400,
  access_denied: 400,
  temporarily_unavailable: 503,
  rate_limited: 429,
};

/** Why a token request was refused, as audited. Never a value the client sent. */
type RefusalReason =
  | IdJagFailure
  | 'replayed'
  | 'unknown_client'
  | 'wrong_client_secret'
  | 'not_linked'
  | 'no_policy'
  | 'no_scope'
  | 'no_entitlement'
  | 'org_disabled'
  | 'owner_pin';

function tokenError(c: Context, code: TokenErrorCode, extra: { basic?: boolean; retryAfter?: number } = {}) {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  if (code === 'invalid_client' && extra.basic) c.header('WWW-Authenticate', 'Basic realm="ema"');
  if (extra.retryAfter !== undefined) c.header('Retry-After', String(extra.retryAfter));
  return c.json({ error: code, error_description: DESCRIPTIONS[code] }, STATUS[code]);
}

interface ClientCredentials {
  clientId: string;
  secret: string;
  basic: boolean;
}

/**
 * RFC 6749 section 2.3.1 client authentication: HTTP Basic (with the form-urlencoded id and secret)
 * or both in the body, never both methods at once. Null when the request authenticates no client.
 */
function clientCredentials(request: Request, form: URLSearchParams): ClientCredentials | 'malformed' | null {
  const header = request.headers.get('authorization');
  const postId = form.get('client_id');
  const postSecret = form.get('client_secret');
  if (header !== null) {
    const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header.trim());
    if (!match?.[1] || postSecret !== null) return 'malformed';
    let decoded: string;
    try {
      decoded = atob(match[1]);
    } catch {
      return 'malformed';
    }
    const colon = decoded.indexOf(':');
    if (colon < 0) return 'malformed';
    let clientId: string;
    let secret: string;
    try {
      clientId = decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, ' '));
      secret = decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, ' '));
    } catch {
      return 'malformed';
    }
    // The EMA extension also sends client_id in the body; when it does it must name the same client.
    if (postId !== null && postId !== clientId) return 'malformed';
    return CLIENT_ID.test(clientId) && secret.length > 0 && secret.length <= 512
      ? { clientId, secret, basic: true }
      : 'malformed';
  }
  if (postId === null && postSecret === null) return null;
  if (postId === null || postSecret === null) return 'malformed';
  return CLIENT_ID.test(postId) && postSecret.length > 0 && postSecret.length <= 512
    ? { clientId: postId, secret: postSecret, basic: false }
    : 'malformed';
}

/** The optional `scope` parameter: distinct scope tokens, or null when absent. */
function requestedScopes(form: URLSearchParams): string[] | null | 'malformed' {
  const value = form.get('scope');
  if (value === null) return null;
  const scopes = [...new Set(value.split(' ').filter(Boolean))];
  if (scopes.length === 0 || scopes.length > MAX_REQUESTED_SCOPES || !scopes.every((scope) => SCOPE_TOKEN.test(scope)))
    return 'malformed';
  return scopes;
}

/** Per-client-network admission: a hash of the IPv4 address or IPv6 /64, never the address itself. */
async function admit(c: Context, gateway: GatewayContext): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
  try {
    const network = rateLimitNetwork(gateway.clientAddress(c.req.raw) ?? '');
    const key = network ? `ip:${(await sha256Base64Url(`ema-token\n${network}`)).slice(0, 22)}` : 'ip:unknown';
    const decision = await gateway.rateLimiter.checkAndConsume(key, 'ema_token');
    return decision.ok ? { ok: true } : { ok: false, retryAfter: decision.retryAfter };
  } catch (error) {
    console.error('ema token rate limit failed', error instanceof Error ? error.name : 'unknown');
    return { ok: false, retryAfter: 60 };
  }
}

function endpointPrincipal(owner: string): Principal {
  return { subject: owner, clientId: TOKEN_CLIENT_ID, scopes: [], expiresAt: 0, kind: 'system' };
}

/** Audit a refusal for a trusted organization under its admin, once per reason and window. */
async function auditRefusal(
  gateway: GatewayContext,
  trusted: TrustedIssuer,
  reason: RefusalReason,
  clientId: string | undefined,
): Promise<void> {
  try {
    const first = await gateway.rateLimiter.firstInWindow(
      trusted.owner,
      `refusal:ema_token:${trusted.org.id}:${reason}`,
      REFUSAL_AUDIT_WINDOW_MS,
    );
    if (!first) return;
    await gateway.audit.record(endpointPrincipal(trusted.owner), {
      action: 'ema.token.issue',
      outcome: 'denied',
      target: `org:${trusted.org.id}`,
      detail: { reason, issuer: trusted.issuer.id, ...(clientId !== undefined ? { clientId } : {}) },
    });
  } catch (error) {
    console.error('ema token refusal audit failed', error instanceof Error ? error.name : 'unknown');
  }
}

const REFUSAL_CODES: Partial<Record<RefusalReason, TokenErrorCode>> = {
  unknown_client: 'invalid_client',
  wrong_client_secret: 'invalid_client',
  not_linked: 'access_denied',
  no_policy: 'access_denied',
  no_entitlement: 'access_denied',
  org_disabled: 'access_denied',
  owner_pin: 'access_denied',
  no_scope: 'invalid_scope',
};

/** Mount `POST /api/v1/ema/token` on the root app, ahead of the authenticated management API. */
export function registerEmaTokenRoute(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
): void {
  app.post(EMA_TOKEN_PATH, async (c) => {
    const { config } = services;
    const contentType = c.req.header('content-type') ?? '';
    if (!/^application\/x-www-form-urlencoded(\s*;|$)/i.test(contentType)) return tokenError(c, 'invalid_request');
    const text = await readCappedText(c.req.raw, MAX_TOKEN_REQUEST_BYTES);
    if (text === null) return tokenError(c, 'invalid_request');
    const form = new URLSearchParams(text);
    // A repeated parameter is ambiguous (RFC 6749 section 3.2); refused rather than picking one.
    for (const name of ['grant_type', 'assertion', 'client_id', 'client_secret', 'scope', 'resource']) {
      if (form.getAll(name).length > 1) return tokenError(c, 'invalid_request');
    }
    if (form.get('grant_type') !== JWT_BEARER_GRANT) {
      return tokenError(c, form.get('grant_type') === null ? 'invalid_request' : 'unsupported_grant_type');
    }
    const assertion = form.get('assertion');
    if (!assertion) return tokenError(c, 'invalid_request');
    const credentials = clientCredentials(c.req.raw, form);
    // Confidential clients only: a request that authenticates no client is invalid_client.
    if (credentials === null) return tokenError(c, 'invalid_client');
    if (credentials === 'malformed') return tokenError(c, 'invalid_request');
    const requested = requestedScopes(form);
    if (requested === 'malformed') return tokenError(c, 'invalid_scope');
    const resource = form.get('resource');
    if (resource !== null && resource !== config.resourceUrl) return tokenError(c, 'invalid_target');

    let routing: ReturnType<typeof routeIdJag>;
    try {
      routing = routeIdJag(assertion);
    } catch {
      return tokenError(c, 'invalid_grant');
    }

    let gateway: GatewayContext;
    try {
      gateway = await load(services);
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return tokenError(c, 'temporarily_unavailable');
      throw error;
    }
    const enterprise = gateway.enterprise;
    if (!enterprise) return tokenError(c, 'temporarily_unavailable');
    const admission = await admit(c, gateway);
    if (!admission.ok) return tokenError(c, 'rate_limited', { retryAfter: admission.retryAfter });

    try {
      const trusted = await enterprise.store.findTrustedIssuer(routing.issuer, routing.tenant);
      if (!trusted) return tokenError(c, 'invalid_grant');
      const refuse = async (reason: RefusalReason, code?: TokenErrorCode) => {
        await auditRefusal(gateway, trusted, reason, credentials.clientId);
        return tokenError(c, code ?? REFUSAL_CODES[reason] ?? 'invalid_grant', { basic: credentials.basic });
      };

      // Client authentication against the organization that trusts the issuer: a client registered
      // by another organization cannot redeem this organization's assertions (confused deputy).
      const stored = await enterprise.store.clientSecretHash(trusted.org.id, credentials.clientId);
      const presented = await hashSecret(credentials.secret);
      if (!stored) return refuse('unknown_client');
      if (!sameHash(stored, presented)) return refuse('wrong_client_secret');
      // A disabled organization grants nothing, whatever the entitlement decision would say.
      if (trusted.org.disabledAt !== null) return refuse('org_disabled');

      let verified: Awaited<ReturnType<typeof verifyIdJag>>;
      try {
        verified = await verifyIdJag(assertion, {
          org: trusted.org,
          issuer: trusted.issuer,
          clientId: credentials.clientId,
          resource: config.resourceUrl,
          keys: enterprise.keys,
          now: gateway.now,
        });
      } catch (error) {
        if (error instanceof IdJagError) return refuse(error.reason);
        if (error instanceof IdJagKeysUnavailableError) {
          console.warn('ema issuer keys unavailable', error.message);
          return tokenError(c, 'temporarily_unavailable');
        }
        throw error;
      }

      const identity = await enterprise.store.findLinkedIdentity(trusted.org.id, trusted.issuer.id, verified.subject);
      if (identity === 'not_linked' || identity === 'no_policy') return refuse(identity);
      const { link, policy } = identity;
      if (config.ownerSubject !== undefined && link.agentkitSubject !== config.ownerSubject) return refuse('owner_pin');
      const scopes = grantedScopes(policy.scopes, verified.scopes, requested);
      if (scopes.length === 0) return refuse('no_scope');

      // The deployment's hook when supplied, else the organization registry itself.
      let entitled: boolean;
      try {
        entitled = await enterprise.checkEntitlement(link.agentkitSubject, { organizationId: trusted.org.id });
      } catch (error) {
        console.error('ema entitlement check failed', error instanceof Error ? error.name : 'unknown');
        return tokenError(c, 'temporarily_unavailable');
      }
      if (entitled !== true) return refuse('no_entitlement');

      const issuedAt = gateway.now();
      const token = mintEmaAccessToken();
      const grantId = crypto.randomUUID();
      const inserted = await enterprise.store.insertGrant({
        id: grantId,
        orgId: trusted.org.id,
        linkId: link.id,
        issuerId: trusted.issuer.id,
        agentkitSubject: link.agentkitSubject,
        clientId: credentials.clientId,
        scopes,
        issuedAt,
        expiresAt: issuedAt + EMA_ACCESS_TOKEN_TTL_SECONDS * 1000,
        jti: verified.jti,
        tokenHash: await hashSecret(token),
      });
      if (inserted === 'replayed') return refuse('replayed');

      const principal: Principal = {
        subject: link.agentkitSubject,
        clientId: credentials.clientId,
        scopes,
        expiresAt: Math.floor(issuedAt / 1000) + EMA_ACCESS_TOKEN_TTL_SECONDS,
        kind: 'enterprise',
        enterprise: { orgId: trusted.org.id, linkId: link.id, grantId },
      };
      await gateway.audit.record(principal, {
        action: 'ema.token.issue',
        outcome: 'success',
        target: `org:${trusted.org.id}`,
        detail: { role: link.role, scopes: scopes.join(' '), issuer: trusted.issuer.id },
      });
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');
      return c.json({
        access_token: token,
        token_type: 'Bearer',
        expires_in: EMA_ACCESS_TOKEN_TTL_SECONDS,
        scope: scopes.join(' '),
      });
    } catch (error) {
      console.error('ema token request failed', error instanceof Error ? error.name : 'unknown');
      return tokenError(c, 'temporarily_unavailable');
    }
  });
}
