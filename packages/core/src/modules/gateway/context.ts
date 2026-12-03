import { type AuditSink, withoutPayloads } from '../../audit/audit.js';
import { type Catalog, createCatalog } from '../../catalog/index.js';
import { type GatewayConfig, isLoopback } from '../../config.js';
import { DEFAULT_DENIED_HOST_SUFFIXES, type DestinationPolicy } from '../../net/destination-policy.js';
import { createDohResolver, type Resolver } from '../../net/dns.js';
import { createSafeFetch } from '../../net/safe-fetch.js';
import { type ApprovalService, createApprovalService } from '../../policy/approvals.js';
import type { SqlDatabase } from '../../store/sql.js';
import { type ConnectionStore, createConnectionStore } from '../../upstream/connection-store.js';
import { createCredentialVault, parseKeyring } from '../../upstream/credential-vault.js';
import type { ModuleServices } from '../module.js';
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
   * Record `mcp_call_tool` arguments with the audit event, redacted by key and size-capped. Off by
   * default: turn it on only with the consent of the people whose calls are recorded.
   */
  recordAuditPayloads?: boolean;
}

/** Everything a gateway tool or route needs, built once per runtime. */
export interface GatewayContext {
  db: SqlDatabase;
  config: GatewayConfig;
  audit: AuditSink;
  connections: ConnectionStore;
  catalog: Catalog;
  approvals: ApprovalService;
  /** Per-owner rate limits and budgets for tool calls and management changes. */
  rateLimiter: RateLimiter;
  destinationPolicy: DestinationPolicy;
  /** SSRF-safe fetch for one connection; requests carrying `credentialHeaders` never follow cross-origin redirects. */
  upstreamFetch(credentialHeaders: readonly string[]): typeof fetch;
  now: () => number;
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
  return {
    db,
    config,
    audit: options.recordAuditPayloads === true ? services.audit : withoutPayloads(services.audit),
    connections: createConnectionStore(db, createCredentialVault(keyring), now),
    catalog: createCatalog(db, now),
    approvals: createApprovalService(db, {
      now,
      ...(options.approvalTtlMs !== undefined ? { ttlMs: options.approvalTtlMs } : {}),
    }),
    rateLimiter: createRateLimiter(db, { now, rules }),
    destinationPolicy,
    upstreamFetch: (credentialHeaders) =>
      createSafeFetch({
        ...destinationPolicy,
        credentialHeaders,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }),
    now,
  };
}
