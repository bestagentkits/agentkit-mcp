import type { Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Principal } from '../../auth/verifier.js';
import { EMA_TOKEN_PATH } from '../../enterprise/ema-metadata.js';
import {
  consentedPolicy,
  EMA_ACCESS_TOKEN_TTL_SECONDS,
  ID_JAG_CLOCK_TOLERANCE_SECONDS,
  JWT_BEARER_GRANT,
} from '../../enterprise/ema-model.js';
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
import { logFailure, writeLog } from '../../observability/log-line.js';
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
 * The client is authenticated first, before the assertion is even parsed, so an unauthenticated
 * caller always gets `invalid_client` and cannot learn which enterprise IdPs or tenants the instance
 * trusts; the assertion's issuer must then be one the client's own organization trusts.
 *
 * Errors use only the RFC 6749 section 5.2 codes, with one fixed description per code, so a refusal
 * never says which check failed; the reason is audited (once per organization, reason and minute)
 * under the organization's admin. Rate limiting answers HTTP 429 with `Retry-After` and
 * `invalid_request`. A request naming a client ID no organization registered is refused before any
 * write and is not audited, so unauthenticated callers cannot fill the audit table.
 *
 * Every read the decision depends on happens after the grant's `issued_at` is taken, so an admin
 * change that lands while the request runs (after its revocation statement already ran) leaves a
 * grant the resource server refuses; see `findLiveGrant`.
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
  | 'temporarily_unavailable';

/** A refusal as answered: the RFC 6749 code, its HTTP status and its one fixed description. */
interface TokenRefusal {
  code: TokenErrorCode;
  status: ContentfulStatusCode;
  description: string;
}

const REFUSALS = {
  invalid_request: { code: 'invalid_request', status: 400, description: 'The token request is malformed' },
  invalid_client: { code: 'invalid_client', status: 401, description: 'Client authentication failed' },
  invalid_grant: {
    code: 'invalid_grant',
    status: 400,
    description:
      'The assertion is invalid, expired, replayed, not issued for this server, or not for an identity authorized here',
  },
  invalid_scope: {
    code: 'invalid_scope',
    status: 400,
    description: 'None of the requested scopes can be granted to this identity',
  },
  invalid_target: {
    code: 'invalid_target',
    status: 400,
    description: 'The requested resource is not served by this authorization server',
  },
  unsupported_grant_type: {
    code: 'unsupported_grant_type',
    status: 400,
    description: `Only the ${JWT_BEARER_GRANT} grant with an ID-JAG is accepted`,
  },
  temporarily_unavailable: {
    code: 'temporarily_unavailable',
    status: 503,
    description: 'The authorization server cannot answer right now; retry later',
  },
  // RFC 6749 defines no rate-limit code: HTTP 429 with a standard code, Retry-After telling when.
  rate_limited: {
    code: 'invalid_request',
    status: 429,
    description: 'Too many token requests from this network; retry after the number of seconds in Retry-After',
  },
} as const satisfies Record<string, TokenRefusal>;

type RefusalKind = keyof typeof REFUSALS;

/** Why a token request was refused, as audited. Never a value the client sent. */
type RefusalReason =
  | IdJagFailure
  | 'replayed'
  | 'changed_during_issuance'
  | 'wrong_client_secret'
  | 'not_linked'
  | 'no_policy'
  | 'no_scope'
  | 'no_entitlement'
  | 'org_disabled'
  | 'owner_pin';

function tokenError(c: Context, kind: RefusalKind, extra: { basic?: boolean; retryAfter?: number } = {}) {
  const refusal: TokenRefusal = REFUSALS[kind];
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  if (refusal.code === 'invalid_client' && extra.basic) c.header('WWW-Authenticate', 'Basic realm="ema"');
  if (extra.retryAfter !== undefined) c.header('Retry-After', String(extra.retryAfter));
  return c.json({ error: refusal.code, error_description: refusal.description }, refusal.status);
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
    logFailure('gateway.ema', 'token_rate_limit_failed', error);
    return { ok: false, retryAfter: 60 };
  }
}

function endpointPrincipal(owner: string): Principal {
  return { subject: owner, clientId: TOKEN_CLIENT_ID, scopes: [], expiresAt: 0, kind: 'system' };
}

/** The organization a refusal is audited for: its id, its admin and the issuer row when known. */
interface RefusalScope {
  orgId: string;
  owner: string;
  issuerId?: string;
}

/** Audit a refusal for an organization under its admin, once per reason and window. */
async function auditRefusal(
  gateway: GatewayContext,
  scope: RefusalScope,
  reason: RefusalReason,
  clientId: string,
): Promise<void> {
  try {
    const first = await gateway.rateLimiter.firstInWindow(
      scope.owner,
      `refusal:ema_token:${scope.orgId}:${reason}`,
      REFUSAL_AUDIT_WINDOW_MS,
    );
    if (!first) return;
    await gateway.audit.record(endpointPrincipal(scope.owner), {
      action: 'ema.token.issue',
      outcome: 'denied',
      target: `org:${scope.orgId}`,
      detail: { reason, ...(scope.issuerId !== undefined ? { issuer: scope.issuerId } : {}), clientId },
    });
  } catch (error) {
    logFailure('gateway.ema', 'refusal_audit_failed', error);
  }
}

/** The answer of each refusal reason; every other reason is `invalid_grant`. */
const REFUSAL_CODES: Partial<Record<RefusalReason, RefusalKind>> = {
  wrong_client_secret: 'invalid_client',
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
      // The grant's issue time, taken before the first read: every row read below must still be
      // unchanged since strictly before it when the resource server looks the grant up.
      const issuedAt = gateway.now();

      // Client authentication comes first. A client ID is unique only within its organization, so the
      // client is looked up by its ID and the hash of the presented secret together, then the hash is
      // compared again in constant time.
      const presented = await hashSecret(credentials.secret);
      const found = await enterprise.store.findClient(credentials.clientId, presented);
      const client = found && sameHash(found.secretHash, presented) ? found : undefined;
      if (!client) {
        for (const candidate of await enterprise.store.findClients(credentials.clientId)) {
          await auditRefusal(gateway, candidate, 'wrong_client_secret', credentials.clientId);
        }
        return tokenError(c, 'invalid_client', { basic: credentials.basic });
      }
      const authenticated = client;
      const refuse = async (reason: RefusalReason, issuerId?: string) => {
        await auditRefusal(
          gateway,
          { ...authenticated, ...(issuerId !== undefined ? { issuerId } : {}) },
          reason,
          credentials.clientId,
        );
        return tokenError(c, REFUSAL_CODES[reason] ?? 'invalid_grant', { basic: credentials.basic });
      };

      let routing: ReturnType<typeof routeIdJag>;
      try {
        routing = routeIdJag(assertion);
      } catch (error) {
        return refuse(error instanceof IdJagError ? error.reason : 'malformed');
      }
      // The assertion's issuer must be one the client's own organization trusts: a client cannot
      // redeem another organization's assertions (confused deputy).
      const trusted = await enterprise.store.findTrustedIssuer(routing.issuer, routing.tenant);
      if (!trusted || trusted.org.id !== authenticated.orgId) return refuse('untrusted_issuer');
      const issuerId = trusted.issuer.id;
      // A disabled organization grants nothing, whatever the entitlement decision would say.
      if (trusted.org.disabledAt !== null) return refuse('org_disabled', issuerId);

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
        if (error instanceof IdJagError) return refuse(error.reason, issuerId);
        if (error instanceof IdJagKeysUnavailableError) {
          // The class name only: the message can quote the issuer's response.
          writeLog({
            severity: 'warning',
            component: 'gateway.ema',
            event: 'issuer_keys_unavailable',
            outcome: 'error',
            errorCode: 'issuer_keys_unavailable',
            error,
          });
          return tokenError(c, 'temporarily_unavailable');
        }
        throw error;
      }

      const identity = await enterprise.store.findLinkedIdentity(trusted.org.id, issuerId, verified.subject);
      if (identity === 'not_linked' || identity === 'no_policy') return refuse(identity, issuerId);
      const { link } = identity;
      if (config.ownerSubject !== undefined && link.agentkitSubject !== config.ownerSubject) {
        return refuse('owner_pin', issuerId);
      }
      // The role's current policy, narrowed to what the person consented to.
      const policy = consentedPolicy(identity.policy, link.consent);
      const scopes = grantedScopes(policy.scopes, verified.scopes, requested);
      if (scopes.length === 0) return refuse('no_scope', issuerId);

      // The deployment's hook when supplied, else the organization registry itself.
      let entitled: boolean;
      try {
        entitled = await enterprise.checkEntitlement(link.agentkitSubject, { organizationId: trusted.org.id });
      } catch (error) {
        logFailure('gateway.ema', 'entitlement_check_failed', error);
        return tokenError(c, 'temporarily_unavailable');
      }
      if (entitled !== true) return refuse('no_entitlement', issuerId);

      const token = mintEmaAccessToken();
      const grantId = crypto.randomUUID();
      const inserted = await enterprise.store.insertGrant({
        id: grantId,
        orgId: trusted.org.id,
        linkId: link.id,
        issuerId,
        agentkitSubject: link.agentkitSubject,
        clientId: credentials.clientId,
        scopes,
        issuedAt,
        expiresAt: issuedAt + EMA_ACCESS_TOKEN_TTL_SECONDS * 1000,
        jti: verified.jti,
        tokenHash: await hashSecret(token),
        observed: {
          link: link.updatedAt,
          issuer: trusted.issuer.updatedAt,
          client: authenticated.updatedAt,
          policy: identity.policy.updatedAt,
          org: trusted.org.updatedAt,
        },
        replay: {
          issuer: trusted.issuer.issuer,
          tenant: trusted.issuer.tenant,
          jti: verified.jti,
          // Past this the assertion is refused as expired anyway.
          expiresAt: (verified.expiresAt + ID_JAG_CLOCK_TOLERANCE_SECONDS) * 1000,
        },
      });
      if (inserted === 'replayed') return refuse('replayed', issuerId);
      if (inserted === 'changed') return refuse('changed_during_issuance', issuerId);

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
        detail: { role: link.role, scopes: scopes.join(' '), issuer: issuerId },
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
      logFailure('gateway.ema', 'token_request_failed', error);
      return tokenError(c, 'temporarily_unavailable');
    }
  });
}
