import { type AuditSink, redactPayload, withoutPayloads } from '../../audit/audit.js';
import { type Catalog, createCatalog } from '../../catalog/index.js';
import { type GatewayConfig, isLoopback } from '../../config.js';
import { createEmaStore, type EmaStore } from '../../enterprise/ema-store.js';
import { createJwksCache, type JwksCache } from '../../enterprise/id-jag.js';
import { DEFAULT_DENIED_HOST_SUFFIXES, type DestinationPolicy } from '../../net/destination-policy.js';
import { createDohResolver, type Resolver } from '../../net/dns.js';
import { createSafeFetch } from '../../net/safe-fetch.js';
import { type ApprovalService, createApprovalService } from '../../policy/approvals.js';
import type { SqlDatabase } from '../../store/sql.js';
import { type ConnectionStore, createConnectionStore } from '../../upstream/connection-store.js';
import { credentialSecrets } from '../../upstream/credential.js';
import { createCredentialVault, parseKeyring } from '../../upstream/credential-vault.js';
import { createOAuthService, type OAuthService } from '../../upstream/oauth-service.js';
import type { ModuleServices } from '../module.js';
import { MAX_CONNECTIONS_PER_OWNER } from './limits.js';
import { createProfileStore, type ProfileStore } from './profile-store.js';
import {
  createRateLimiter,
  type RateLimitBucket,
  type RateLimiter,
  type RateLimitRule,
  type RateLimitRules,
  resolveRateLimitRules,
} from './rate-limit.js';

/** Options for {@link createGatewayModule}. Production uses the defaults. */
export interface GatewayModuleOptions {
  /** Underlying fetch wrapped by the SSRF guard (tests inject an in-process upstream). */
  fetch?: typeof fetch;
  /**
   * DNS check for upstream destinations: every resolved address must be public. Defaults to the
   * DoH resolver, so a public name pointing at a private or metadata address is refused in every
   * runtime. Tests inject a stub.
   */
  resolver?: Resolver;
  /** Clock in Unix milliseconds. */
  now?: () => number;
  /** Approval lifetime; defaults to the approval service default. */
  approvalTtlMs?: number;
  /**
   * Per-owner rate limits and budgets, replacing the defaults of the named bucket
   * (`DEFAULT_RATE_LIMITS`). An empty list turns that bucket's limits off.
   */
  rateLimits?: Partial<Record<RateLimitBucket, readonly RateLimitRule[]>>;
  /** Days audit events are kept by the purge; defaults to `DEFAULT_AUDIT_RETENTION_DAYS`. */
  auditRetentionDays?: number;
  /**
   * Record `mcp_call_tool` arguments with the audit event. Off by default: turn it on only with the
   * consent of the people whose calls are recorded. Recorded arguments lose sensitive keys, the
   * connection's own stored credential values, bearer, basic and JWT-shaped tokens, and secrets in
   * URLs, and are capped at 8 KiB; redaction is pattern-based, so it narrows rather than removes the
   * risk of storing a secret an agent put in an argument.
   *
   * With the default SQL sink payloads live in `audit_payloads` and the retention purge removes
   * them. A log sink (`logAuditSink` or a custom one) writes them to runtime logs instead, which
   * the purge cannot reach; their retention is the log platform's.
   */
  recordAuditPayloads?: boolean;
  /**
   * Waits between checks while another runtime renews a connection's OAuth grant; defaults to a
   * timer. Tests inject one that does not wait.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * The client's network address, which keys the rate limit of the unauthenticated OAuth callback
   * routes. Defaults to Cloudflare's `CF-Connecting-IP` header, which only Cloudflare can set; a
   * runtime not behind Cloudflare passes its own (the Node adapter passes the socket's address).
   * Requests without a known address share one limit.
   */
  clientAddress?: (request: Request) => string | undefined;
  /**
   * Enterprise-Managed Authorization hooks, used only when `EMA_ENABLED` is on. `checkEntitlement`
   * answers whether an enterprise identity linked to an AgentKit user may get a grant. Without it the
   * organization registry is the entitlement ({@link organizationRegistryEntitlement}): an
   * organization an `EMA_ADMIN_SUBJECTS` admin registered and has not disabled or deleted is
   * entitled. A supplied hook replaces that default; a disabled organization is refused either way.
   */
  enterprise?: EnterpriseOptions;
}

/** What an entitlement decision is about, besides the linked AgentKit user. */
export interface EntitlementRequest {
  /** The organization whose trusted IdP issued the ID-JAG. */
  organizationId: string;
}

/** True when the grant is entitled; false refuses with `access_denied`; a throw answers 503 and refuses. */
export type CheckEntitlement = (agentkitSubject: string, request: EntitlementRequest) => Promise<boolean>;

export interface EnterpriseOptions {
  checkEntitlement?: CheckEntitlement;
}

/** What the gateway's EMA token endpoint and admin API need beyond the shared context. */
export interface EnterpriseRuntime {
  store: EmaStore;
  keys: JwksCache;
  checkEntitlement: CheckEntitlement;
}

/**
 * The default entitlement: the organization registry itself. Registering an organization is
 * restricted to `EMA_ADMIN_SUBJECTS` and audited, and the extension leaves entitlement to the
 * resource server, so an organization that a current admin registered and has not disabled or
 * deleted is entitled. Read fresh on every token request.
 */
export function organizationRegistryEntitlement(store: EmaStore, adminSubjects: readonly string[]): CheckEntitlement {
  return (_agentkitSubject, request) => store.organizationEntitled(request.organizationId, adminSubjects);
}

/** The default {@link GatewayModuleOptions.clientAddress}: Cloudflare's connecting address. */
export function cloudflareClientAddress(request: Request): string | undefined {
  return request.headers.get('cf-connecting-ip') ?? undefined;
}

/** Everything a gateway tool or route needs, built once per runtime. */
export interface GatewayContext {
  db: SqlDatabase;
  config: GatewayConfig;
  audit: AuditSink;
  connections: ConnectionStore;
  catalog: Catalog;
  approvals: ApprovalService;
  /** Exposure profiles: which connections and tools hosts see, and the exposure mode. */
  profiles: ProfileStore;
  /** Upstream OAuth: discovery, authorization flows, refresh and revocation. */
  oauth: OAuthService;
  /** Per-owner rate limits and budgets for tool calls and management changes. */
  rateLimiter: RateLimiter;
  destinationPolicy: DestinationPolicy;
  /**
   * SSRF-safe fetch for one connection; requests carrying `credentialHeaders` never follow
   * cross-origin redirects. `options.maxRedirects` lowers the redirect allowance (0 refuses all).
   */
  upstreamFetch(credentialHeaders: readonly string[], options?: { maxRedirects?: number }): typeof fetch;
  now: () => number;
  /** The client's network address, if known (see {@link GatewayModuleOptions.clientAddress}). */
  clientAddress(request: Request): string | undefined;
  /** Enterprise-Managed Authorization, present only with `EMA_ENABLED` on. */
  enterprise: EnterpriseRuntime | undefined;
}

export class GatewayUnavailableError extends Error {
  override name = 'GatewayUnavailableError';
}

/**
 * The SSRF policy for upstream traffic: the default denied zones plus every name this instance
 * answers to (the MCP host and each `ALLOWED_HOSTS` entry, so no alias recurses into ourselves), and
 * private networks only by explicit loopback-dev opt-in. Loopback names are left to that opt-in, so
 * a loopback dev instance can still reach a local upstream on another port.
 */
export function destinationPolicyFor(config: GatewayConfig, resolver: Resolver): DestinationPolicy {
  const ownHosts = [new URL(config.resourceUrl).hostname, ...config.allowedHosts.filter((host) => !isLoopback(host))];
  return {
    allowPrivateNetworks: config.upstreamAllowPrivateNetworks,
    deniedHostSuffixes: [...new Set([...DEFAULT_DENIED_HOST_SUFFIXES, ...ownHosts])],
    resolver,
  };
}

/** Returns a per-runtime memoized context loader. A failed keyring import is retried on the next call. */
export function contextLoader(options: GatewayModuleOptions) {
  // Validated now, so a bad option fails when the module is created rather than on a request.
  const rules = resolveRateLimitRules(options.rateLimits);
  const cache = new WeakMap<ModuleServices, Promise<GatewayContext>>();
  return (services: ModuleServices): Promise<GatewayContext> => {
    let pending = cache.get(services);
    if (!pending) {
      pending = build(services, options, rules).catch((error: unknown) => {
        cache.delete(services);
        // Never surface keyring details: the error names only that the keyring is unusable.
        console.error('gateway keyring unavailable', error instanceof Error ? error.name : 'unknown');
        throw new GatewayUnavailableError('The upstream credential keyring is unavailable; see the deployment logs');
      });
      cache.set(services, pending);
    }
    return pending;
  };
}

async function build(
  services: ModuleServices,
  options: GatewayModuleOptions,
  rules: RateLimitRules,
): Promise<GatewayContext> {
  const { db, config } = services;
  if (!db || !config.dataEncryptionKeys) throw new GatewayUnavailableError('gateway prerequisites missing');
  const keyring = await parseKeyring(config.dataEncryptionKeys, config.dataEncryptionKeyId);
  const now = options.now ?? Date.now;
  const destinationPolicy = destinationPolicyFor(config, options.resolver ?? createDohResolver());
  const vault = createCredentialVault(keyring);
  const oauth = createOAuthService({
    db,
    vault,
    policy: destinationPolicy,
    now,
    publicOrigin: new URL(config.resourceUrl).origin,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const connections = createConnectionStore(db, vault, now, {
    refreshOAuth: oauth.refresh,
    revokeOAuth: oauth.revoke,
    maxConnections: MAX_CONNECTIONS_PER_OWNER,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
  return {
    db,
    config,
    audit:
      options.recordAuditPayloads === true
        ? stripConnectionSecrets(services.audit, connections)
        : withoutPayloads(services.audit),
    connections,
    oauth,
    catalog: createCatalog(db, now),
    profiles: createProfileStore(db, now),
    approvals: createApprovalService(db, {
      now,
      ...(options.approvalTtlMs !== undefined ? { ttlMs: options.approvalTtlMs } : {}),
    }),
    rateLimiter: createRateLimiter(db, { now, rules }),
    destinationPolicy,
    upstreamFetch: (credentialHeaders, fetchOptions = {}) =>
      createSafeFetch({
        ...destinationPolicy,
        credentialHeaders,
        ...(fetchOptions.maxRedirects !== undefined ? { maxRedirects: fetchOptions.maxRedirects } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }),
    now,
    clientAddress: options.clientAddress ?? cloudflareClientAddress,
    enterprise: config.ema
      ? enterpriseRuntime(db, now, config.ema.adminSubjects, destinationPolicy, options)
      : undefined,
  };
}

function enterpriseRuntime(
  db: SqlDatabase,
  now: () => number,
  adminSubjects: readonly string[],
  destinationPolicy: DestinationPolicy,
  options: GatewayModuleOptions,
): EnterpriseRuntime {
  const store = createEmaStore(db, now);
  return {
    store,
    // IdP key sets are public; no credential header, and no redirect is followed.
    keys: createJwksCache(
      createSafeFetch({
        ...destinationPolicy,
        maxRedirects: 0,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }),
      now,
    ),
    checkEntitlement: options.enterprise?.checkEntitlement ?? organizationRegistryEntitlement(store, adminSubjects),
  };
}

/**
 * When payloads are recorded, remove the named connection's own stored credential values from them
 * before any sink sees them, so an agent echoing its upstream key into an argument does not store
 * it. If the credential cannot be read, the payload is dropped and the event is still recorded.
 */
function stripConnectionSecrets(sink: AuditSink, connections: ConnectionStore): AuditSink {
  return {
    async record(principal, event) {
      if (event.payload === undefined) return sink.record(principal, event);
      const connectionId = event.detail?.connectionId;
      let secrets: string[] = [];
      if (principal && typeof connectionId === 'string') {
        try {
          // Read as stored: recording an audit event must never refresh an OAuth grant.
          const credential = await connections.peekCredential(principal.subject, connectionId);
          if (credential) secrets = credentialSecrets(credential);
        } catch {
          const { payload: _unchecked, ...metadata } = event;
          return sink.record(principal, metadata);
        }
      }
      return sink.record(principal, { ...event, payload: redactPayload(event.payload, secrets) });
    },
  };
}
