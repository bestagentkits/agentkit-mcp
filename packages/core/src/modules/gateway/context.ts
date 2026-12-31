import { type ArtifactService, createArtifactService, transferPrincipal } from '../../artifacts/artifact-service.js';
import { type AuditSink, forwardEvidence, redactPayload, withoutPayloads } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import { type Catalog, createCatalog } from '../../catalog/index.js';
import { egressPolicyOf, type GatewayConfig } from '../../config.js';
import { MAX_RERANK_RESPONSE_BYTES, MAX_RERANK_TIMEOUT_MS } from '../../decisions/rerank-provider.js';
import { createEmaStore, type EmaStore } from '../../enterprise/ema-store.js';
import { createJwksCache, type JwksCache } from '../../enterprise/id-jag.js';
import {
  approvalRequiredEvent,
  createEventsService,
  type EventsService,
  type EventWrite,
  serverDisconnectedEvent,
  toolSchemaChangedEvent,
} from '../../events/index.js';
import type { FunctionRuntime } from '../../functions/runtime.js';
import type { DestinationPolicy } from '../../net/destination-policy.js';
import { createDohResolver, type Resolver } from '../../net/dns.js';
import { createSafeFetch } from '../../net/safe-fetch.js';
import { logFailure } from '../../observability/log-line.js';
import type { TraceStore } from '../../observability/trace-store.js';
import { type ApprovalService, createApprovalService } from '../../policy/approvals.js';
import { type BatchExtension, batchChanges, type SqlDatabase } from '../../store/sql.js';
import { OPENCODE_GO_MAX_RESPONSE_BYTES, OPENCODE_GO_TIMEOUT_MS } from '../../subscriptions/opencode-go.js';
import { refreshPort } from '../../subscriptions/refresh.js';
import type { SubscriptionRefreshPort } from '../../subscriptions/refresh-port.js';
import type { AttemptNews } from '../../tasks/job-runner.js';
import type { OtlpExporter } from '../../telemetry/otlp-exporter.js';
import { type ConnectionStore, createConnectionStore } from '../../upstream/connection-store.js';
import { credentialSecrets } from '../../upstream/credential.js';
import { type CredentialVault, createCredentialVault, parseKeyring } from '../../upstream/credential-vault.js';
import { createOAuthService, type OAuthService } from '../../upstream/oauth-service.js';
import type { ModuleServices } from '../module.js';
import { MAX_CONNECTIONS_PER_OWNER } from './limits.js';
import { createProfileStore, type ProfileStore } from './profile-store.js';
import {
  auditRateLimited,
  createRateLimiter,
  type RateLimitBucket,
  type RateLimiter,
  type RateLimitRule,
  type RateLimitRules,
  rateLimitMessage,
  resolveRateLimitRules,
} from './rate-limit.js';

/** Options for {@link createGatewayModule}. Production uses the defaults. */
export interface GatewayModuleOptions {
  databaseRuntime?: import('./database-runtime.js').DatabaseRuntime;
  /**
   * Fetch for the scheduled paid-kit lease revocation sweep (`KIT_SKILLS_ENABLED`): the
   * authorization server's client-credentials token and revocation list. Defaults to the global fetch.
   */
  kitLeaseFetch?: typeof fetch;
  /** Underlying fetch wrapped by the SSRF guard (tests inject an in-process upstream). */
  fetch?: typeof fetch;
  /**
   * Underlying fetch behind the SSRF guard for MCP Events webhook requests; defaults to `fetch`.
   * Webhook destinations are public only, whatever `UPSTREAM_ALLOW_PRIVATE_NETWORKS` says, so a
   * runtime that pins connections passes one that refuses private addresses at connect time
   * instead of its upstream fetch, which honours the private-network opt-in.
   */
  eventsFetch?: typeof fetch;
  /**
   * Underlying fetch for public document imports and `artifact_pull`; defaults to `fetch`.
   * Both receive third-party documents, so destinations are public only,
   * whatever `UPSTREAM_ALLOW_PRIVATE_NETWORKS` says: the guard refuses private addresses in its DNS
   * check, and a runtime that pins connections passes one that refuses them at connect time.
   */
  transferFetch?: typeof fetch;
  /**
   * Underlying fetch behind the SSRF guard for the owners' rerank model providers (with
   * `DECISION_RERANK_ENABLED`); defaults to `fetch`. Provider destinations are public only, whatever
   * `UPSTREAM_ALLOW_PRIVATE_NETWORKS` says, so a runtime that pins connections passes one that
   * refuses private addresses at connect time. Tests inject a fake provider.
   */
  rerankFetch?: typeof fetch;
  /**
   * Underlying fetch behind the SSRF guard for gateway-managed subscription providers (with
   * `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`); defaults to `fetch`. The destination is a fixed
   * public HTTPS URL, so a runtime that pins connections passes one that refuses private addresses at
   * connect time. Tests inject a fake provider.
   */
  subscriptionProviderFetch?: typeof fetch;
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
  /** Longest wait on an in-band approval retry for a pending decision; defaults to 15 seconds. */
  approvalWaitMs?: number;
  /** Longest a tool call waits for room in the owner's rate limit; defaults to `CALL_WAIT_MS`, 0 never waits. */
  callWaitMs?: number;
  /**
   * Per-owner rate limits and budgets, replacing the defaults of the named bucket
   * (`DEFAULT_RATE_LIMITS`). An empty list turns that bucket's limits off.
   */
  rateLimits?: Partial<Record<RateLimitBucket, readonly RateLimitRule[]>>;
  /** Days audit events are kept by the purge; defaults to `DEFAULT_AUDIT_RETENTION_DAYS`. */
  auditRetentionDays?: number;
  /**
   * Days diagnostic audit rows (`DIAGNOSTIC_ACTIONS`) are kept, purged independently of the audit
   * retention and never longer; defaults to `DEFAULT_DIAGNOSTIC_RETENTION_DAYS`.
   */
  diagnosticRetentionDays?: number;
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
   * Waits between checks while another runtime renews a connection's OAuth grant, and before the
   * immediate retry of an MCP Events delivery; defaults to a timer. Tests inject one that does not
   * wait.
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
  /**
   * Keeps work alive after the response that started it: on Workers the request's `ctx.waitUntil`,
   * on Node the adapter's in-flight tracker. With `MCP_EVENTS_ENABLED`, the deliveries of an event
   * a request commits are attempted right away through it; without it they wait for the scheduled
   * run, which also retries and recovers every delivery either way.
   */
  background?: (work: Promise<unknown>) => void;
  /**
   * Where tool calls go on after their request ended (ADR 0064): `in-process` for a process that
   * outlives its requests (Node), or a runtime's own place for them (the Worker's Durable Object).
   * Without it every call ends with its request.
   */
  callBackground?: 'in-process' | CallBackground;
  /** Longest a request waits for a call that runs in the background; `CALL_WAIT_MS` by default. */
  callBackgroundWaitMs?: number;
  /**
   * Builds the subscription refresh port over this runtime's gateway context, once per context and
   * only with `SUBSCRIPTIONS_ENABLED`, in place of the default: the device refresh of #76
   * (`refreshPort` in `subscriptions/refresh.ts`). The contract is in `subscriptions/refresh-port.ts`.
   */
  subscriptionRefresh?: (ctx: GatewayContext) => SubscriptionRefreshPort;
  /**
   * The sandbox reusable functions run on (with `GATEWAY_FUNCTIONS_ENABLED`, ADR 0043). Defaults to
   * `defaultFunctionRuntime()` in `functions/runtime.ts`: the Code Mode QuickJS sandbox. A host may
   * inject `UNAVAILABLE_FUNCTION_RUNTIME` to turn execution off; tests wrap the default's broker.
   */
  functionRuntime?: FunctionRuntime;
}

/** A place where the attempt of a background job runs, whatever becomes of the request that made it. */
export interface CallBackground {
  /** Hand the job over. Resolves once it is certain to be tried; a job already running is left alone. */
  start(jobId: string): Promise<void>;
  /** Wait for the attempt to end or to report progress after `seen`, at most `waitMs`. */
  watch(jobId: string, options: { waitMs: number; seen: number }): Promise<AttemptNews>;
  /** Stop the attempt now, if it runs. */
  cancel(jobId: string): Promise<void>;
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
  databaseRuntime?: import('./database-runtime.js').DatabaseRuntime;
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
  /** The same two services with OAuth discovery, registration, sign-in and renewal held to these hosts. */
  grantsWithin(onlyHosts: readonly string[]): Pick<GatewayContext, 'oauth' | 'connections'>;
  /** Per-owner rate limits and budgets for tool calls and management changes. */
  rateLimiter: RateLimiter;
  destinationPolicy: DestinationPolicy;
  /**
   * SSRF-safe fetch for one connection; requests carrying `credentialHeaders` never follow
   * cross-origin redirects. `options.maxRedirects` lowers the redirect allowance (0 refuses all);
   * `maxResponseBytes` and `timeoutMs` replace the guard's body and time bounds.
   */
  upstreamFetch(credentialHeaders: readonly string[], options?: UpstreamFetchOptions): typeof fetch;
  /** The keyring's sealing operations (credentials, flows, intents, artifact metadata). */
  vault: CredentialVault;
  /**
   * SSRF-safe fetch for the owners' rerank model providers: public destinations only, no redirect,
   * a capped answer. Present only with `DECISION_RERANK_ENABLED`.
   */
  rerankFetch?: typeof fetch;
  /**
   * SSRF-safe fetch for gateway-managed subscription providers: public destinations only, no
   * redirect, a capped answer. Present only with `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`.
   */
  subscriptionProviderFetch?: typeof fetch;
  /**
   * The artifact gateway, present whenever the runtime binds artifact storage, so the scheduled GC
   * can remove bytes after the feature is turned off. Surfaces also check `config.artifactsEnabled`.
   */
  artifacts: ArtifactService | undefined;
  now: () => number;
  /** Longest wait on an in-band approval retry (see {@link GatewayModuleOptions.approvalWaitMs}). */
  approvalWaitMs?: number;
  /** Longest wait for the call limit (see {@link GatewayModuleOptions.callWaitMs}). */
  callWaitMs?: number;
  /** Waits between reads of a pending approval (see {@link GatewayModuleOptions.sleep}). */
  sleep?: (ms: number) => Promise<void>;
  /** The client's network address, if known (see {@link GatewayModuleOptions.clientAddress}). */
  clientAddress(request: Request): string | undefined;
  /** Enterprise-Managed Authorization, present only with `EMA_ENABLED` on. */
  enterprise: EnterpriseRuntime | undefined;
  /** MCP Events webhook delivery; present only with `MCP_EVENTS_ENABLED`. */
  events?: EventsService;
  /**
   * Turns an event write into statements for a producer's batch plus an immediate delivery attempt
   * after it commits; present only with `MCP_EVENTS_ENABLED`.
   */
  outbox?: (write: EventWrite) => BatchExtension;
  /** Local request trace storage, present with `OBSERVABILITY_ENABLED` (its counts feed the status). */
  traceStore?: TraceStore;
  /** The OTLP exporter, when export is configured (its health feeds the status). */
  telemetry?: OtlpExporter;
  /** The subscription refresh port, present exactly when `SUBSCRIPTIONS_ENABLED` is on. */
  subscriptionRefresh?: SubscriptionRefreshPort;
  /** The injected function runtime (see {@link GatewayModuleOptions.functionRuntime}), if any. */
  functionRuntime?: FunctionRuntime;
  /** A long-lived process (Node): a request has no query ceiling. */
  longLived?: boolean;
  /** Where long tool calls run; absent when this instance ends every call with its request. */
  callBackground?: CallBackground;
  /** Keeps work going past the request it began in (see {@link GatewayModuleOptions.background}). */
  background?: (work: Promise<unknown>) => void;
  /** Longest a request waits for one (see {@link GatewayModuleOptions.callBackgroundWaitMs}). */
  callBackgroundWaitMs?: number;
  /** Ends at once what other modules still run for an owner who stopped every agent. */
  endStoppedWork?: (owner: string) => Promise<void>;
}

export interface UpstreamFetchOptions {
  /** Public document imports must refuse private networks even on a loopback development gateway. */
  publicOnly?: boolean;
  maxRedirects?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
  /** The only hosts a request, or a redirect of it, may go to (`serviceScopedContext`). */
  onlyHosts?: readonly string[];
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
  return { ...egressPolicyOf(config), resolver };
}

/** Returns a per-runtime memoized context loader. A failed keyring import is retried on the next call. */
export function contextLoader(
  options: GatewayModuleOptions,
  /** Where this context's long calls run (see {@link GatewayModuleOptions.callBackground}). */
  callBackground: (context: GatewayContext) => CallBackground | undefined = () => undefined,
) {
  // Validated now, so a bad option fails when the module is created rather than on a request.
  const rules = resolveRateLimitRules(options.rateLimits);
  const cache = new WeakMap<ModuleServices, Promise<GatewayContext>>();
  return (services: ModuleServices): Promise<GatewayContext> => {
    let pending = cache.get(services);
    if (!pending) {
      pending = build(services, options, rules, callBackground).catch((error: unknown) => {
        cache.delete(services);
        // Never surface keyring details: the error names only that the keyring is unusable.
        logFailure('gateway.context', 'keyring_unavailable', error);
        throw new GatewayUnavailableError('The upstream credential keyring is unavailable; see the deployment logs');
      });
      cache.set(services, pending);
    }
    return pending;
  };
}

/** Host lists one runtime keeps services for before it forgets them all and builds them again. */
const MAX_LIMITED_GRANTS = 500;

async function build(
  services: ModuleServices,
  options: GatewayModuleOptions,
  rules: RateLimitRules,
  callBackground: (context: GatewayContext) => CallBackground | undefined,
): Promise<GatewayContext> {
  const { db, config } = services;
  if (!db || !config.dataEncryptionKeys) throw new GatewayUnavailableError('gateway prerequisites missing');
  const keyring = await parseKeyring(config.dataEncryptionKeys, config.dataEncryptionKeyId);
  const now = options.now ?? Date.now;
  const destinationPolicy = destinationPolicyFor(config, options.resolver ?? createDohResolver());
  const vault = createCredentialVault(keyring);
  const oauthUnder = (policy: DestinationPolicy) =>
    createOAuthService({
      db,
      vault,
      policy,
      now,
      publicOrigin: new URL(config.resourceUrl).origin,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  const oauth = oauthUnder(destinationPolicy);
  // With events off nothing below writes to the outbox: no hooks are installed.
  const events = config.mcpEventsEnabled
    ? createEventsService({
        db,
        vault,
        policy: destinationPolicy,
        now,
        source: new URL(config.resourceUrl).origin,
        ...((options.eventsFetch ?? options.fetch) ? { fetch: options.eventsFetch ?? options.fetch } : {}),
        ...(options.sleep ? { sleep: options.sleep } : {}),
      })
    : undefined;
  const outbox = events ? eventHooks(events, options.background) : undefined;
  const connectionsWith = ({ refresh, revoke }: Pick<OAuthService, 'refresh' | 'revoke'>): ConnectionStore =>
    createConnectionStore(db, vault, now, {
      refreshOAuth: refresh,
      revokeOAuth: revoke,
      maxConnections: MAX_CONNECTIONS_PER_OWNER,
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(outbox ? { onFailure: async (failure) => outbox(await serverDisconnectedEvent(db, failure)) } : {}),
      // A renewed OAuth grant is security evidence, recorded best effort: no person's request waits
      // on it (the scheduler's, or a call that already holds the renewed token), so a failed write
      // never undoes the renewal. A renewal no request caused is the gateway's own, for the owner.
      onRenewed: (owner, connectionId, by) =>
        audit.record(by ?? renewalPrincipal(owner), {
          action: 'gateway.connection.renew',
          outcome: 'success',
          target: connectionId,
        }),
    });
  const connections = connectionsWith(oauth);
  // Kept per host list, so a client's concurrent calls share one renewal as everyone else's do.
  const limitedGrants = new Map<string, Pick<GatewayContext, 'oauth' | 'connections'>>();
  const audit: AuditSink =
    options.recordAuditPayloads === true
      ? stripConnectionSecrets(services.audit, connections)
      : withoutPayloads(services.audit);
  const upstreamFetch = (credentialHeaders: readonly string[], fetchOptions: UpstreamFetchOptions = {}) => {
    // Node's public egress also enforces this policy at connect time, after DNS resolution.
    const fetch = fetchOptions.publicOnly ? (options.transferFetch ?? options.fetch) : options.fetch;
    return createSafeFetch({
      ...destinationPolicy,
      credentialHeaders,
      ...(fetchOptions.publicOnly ? { allowPrivateNetworks: false } : {}),
      ...(fetchOptions.maxRedirects !== undefined ? { maxRedirects: fetchOptions.maxRedirects } : {}),
      ...(fetchOptions.maxResponseBytes !== undefined ? { maxResponseBytes: fetchOptions.maxResponseBytes } : {}),
      ...(fetchOptions.timeoutMs !== undefined ? { timeoutMs: fetchOptions.timeoutMs } : {}),
      ...(fetchOptions.onlyHosts ? { onlyHosts: fetchOptions.onlyHosts } : {}),
      ...(fetch ? { fetch } : {}),
    });
  };
  const rateLimiter = createRateLimiter(db, { now, rules });
  const artifacts = services.artifactStorage
    ? createArtifactService({
        db,
        vault,
        storage: services.artifactStorage,
        audit,
        now,
        origin: new URL(config.resourceUrl).origin,
        maxBytes: config.artifactsMaxBytes,
        transferHosts: config.artifactTransferHosts,
        // No credential is ever sent, and no redirect is followed: an allowlisted host cannot bounce
        // the pull to a host that is not on the list. Public destinations only, like webhooks.
        pullFetch: (limits) =>
          createSafeFetch({
            ...destinationPolicy,
            allowPrivateNetworks: false,
            credentialHeaders: [],
            maxRedirects: 0,
            ...limits,
            ...((options.transferFetch ?? options.fetch) ? { fetch: options.transferFetch ?? options.fetch } : {}),
          }),
        admitTransfer: async (record) => {
          const limited = await rateLimiter.checkAndConsume(record.owner, 'artifact_transfer');
          if (limited.ok) return null;
          await auditRateLimited(audit, transferPrincipal(record), 'gateway.artifact.transfer', limited, record.id);
          return { retryAfter: limited.retryAfter, message: rateLimitMessage(limited) };
        },
        firstUse: (owner, key, expiresAt) => rateLimiter.firstUntil(owner, key, expiresAt),
      })
    : undefined;
  // Provider keys ride the Authorization header: no redirect is followed, so a key can never be
  // bounced to another host, and private addresses are refused whatever the upstream opt-in says.
  const rerankFetch = config.decisionRerankEnabled
    ? createSafeFetch({
        ...destinationPolicy,
        allowPrivateNetworks: false,
        credentialHeaders: ['authorization'],
        maxRedirects: 0,
        maxResponseBytes: MAX_RERANK_RESPONSE_BYTES,
        timeoutMs: MAX_RERANK_TIMEOUT_MS,
        ...((options.rerankFetch ?? options.fetch) ? { fetch: options.rerankFetch ?? options.fetch } : {}),
      })
    : undefined;
  // The owner's provider key rides the Authorization header to a fixed URL: no redirect is
  // followed, so the key can never be bounced to another host, and private addresses are refused.
  const subscriptionProviderFetch =
    config.subscriptionsEnabled && config.subscriptionsOpenCodeGoGatewayEnabled
      ? createSafeFetch({
          ...destinationPolicy,
          allowPrivateNetworks: false,
          credentialHeaders: ['authorization'],
          maxRedirects: 0,
          maxResponseBytes: OPENCODE_GO_MAX_RESPONSE_BYTES,
          timeoutMs: OPENCODE_GO_TIMEOUT_MS,
          ...((options.subscriptionProviderFetch ?? options.fetch)
            ? { fetch: options.subscriptionProviderFetch ?? options.fetch }
            : {}),
        })
      : undefined;
  const context: GatewayContext = {
    databaseRuntime: options.databaseRuntime,
    db,
    config,
    audit,
    connections,
    oauth,
    grantsWithin: (onlyHosts) => {
      const key = JSON.stringify(onlyHosts);
      const kept = limitedGrants.get(key);
      if (kept) return kept;
      // Revoking stays open: it ends a grant the owner's client no longer uses, at the server that
      // issued it, and only once.
      const limited = { ...oauthUnder({ ...destinationPolicy, onlyHosts }), revoke: oauth.revoke };
      const grants = { oauth: limited, connections: connectionsWith(limited) };
      if (limitedGrants.size >= MAX_LIMITED_GRANTS) limitedGrants.clear();
      limitedGrants.set(key, grants);
      return grants;
    },
    catalog: createCatalog(
      db,
      now,
      outbox
        ? {
            onSchemaChanged: async (owner, connectionId, changes, at) => {
              const write = await toolSchemaChangedEvent(db, owner, connectionId, changes, at);
              return write ? outbox(write) : null;
            },
          }
        : {},
    ),
    profiles: createProfileStore(db, now),
    approvals: createApprovalService(db, {
      now,
      ...(options.approvalTtlMs !== undefined ? { ttlMs: options.approvalTtlMs } : {}),
      ...(outbox ? { onPending: async (approval) => outbox(await approvalRequiredEvent(db, approval)) } : {}),
    }),
    rateLimiter,
    destinationPolicy,
    upstreamFetch,
    vault,
    ...(rerankFetch ? { rerankFetch } : {}),
    ...(subscriptionProviderFetch ? { subscriptionProviderFetch } : {}),
    artifacts,
    now,
    ...(options.approvalWaitMs !== undefined ? { approvalWaitMs: options.approvalWaitMs } : {}),
    ...(options.callWaitMs !== undefined ? { callWaitMs: options.callWaitMs } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    clientAddress: options.clientAddress ?? cloudflareClientAddress,
    enterprise: config.ema
      ? enterpriseRuntime(db, now, config.ema.adminSubjects, destinationPolicy, options)
      : undefined,
    ...(events ? { events } : {}),
    ...(outbox ? { outbox } : {}),
    ...(services.traceStore ? { traceStore: services.traceStore } : {}),
    ...(services.telemetry ? { telemetry: services.telemetry } : {}),
    ...(services.endStoppedWork ? { endStoppedWork: services.endStoppedWork } : {}),
    ...(options.functionRuntime ? { functionRuntime: options.functionRuntime } : {}),
  };
  const place = config.backgroundCallsEnabled ? callBackground(context) : undefined;
  if (place) context.callBackground = place;
  if (options.callBackground === 'in-process') context.longLived = true;
  if (options.background) context.background = options.background;
  if (options.callBackgroundWaitMs !== undefined) context.callBackgroundWaitMs = options.callBackgroundWaitMs;
  if (config.subscriptionsEnabled) {
    // The device refresh of #76 by default; a host may supply its own port.
    context.subscriptionRefresh = options.subscriptionRefresh ? options.subscriptionRefresh(context) : refreshPort(db);
  }
  return context;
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
 * Turns an event write into the statements a producer commits, plus, when the runtime can keep work
 * alive past the response, an immediate attempt at its deliveries once the batch committed. The
 * attempt starts only when the batch recorded the event and fanned it out to at least one
 * subscription: a guard that did not hold, an event recorded before, or an owner without a matching
 * subscription costs no delivery query. A failed attempt is logged by name only; the delivery stays
 * pending for the scheduled run.
 */
function eventHooks(events: EventsService, background: GatewayModuleOptions['background']) {
  return (write: EventWrite): BatchExtension => ({
    statements: write.statements,
    ...(background
      ? {
          afterCommit: (results) => {
            const [recorded, fannedOut] = results;
            if (batchChanges(recorded) === 0 || batchChanges(fannedOut) === 0) return;
            const work = events.deliverEvents([write.eventId]).catch((error: unknown) => {
              logFailure('gateway.events', 'immediate_delivery_failed', error);
            });
            try {
              background(work);
            } catch {
              // The request that would keep it alive already ended; the attempt still runs, and the
              // scheduled run recovers its claim if the runtime stops it.
            }
          },
        }
      : {}),
  });
}

/**
 * When payloads are recorded, remove the named connection's own stored credential values from them
 * before any sink sees them, so an agent echoing its upstream key into an argument does not store
 * it. If the credential cannot be read, the payload is dropped and the event is still recorded.
 */
/** The audit principal of a renewal no request caused: the connection's owner, under the gateway's client id. */
function renewalPrincipal(owner: string): Principal {
  return { subject: owner, clientId: 'agentkit-mcp-gateway', scopes: [], expiresAt: 0, kind: 'system' };
}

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
    ...forwardEvidence(sink),
  };
}
