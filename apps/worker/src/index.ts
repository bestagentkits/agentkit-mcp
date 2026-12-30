/// <reference path="./quickjs-wasm.d.ts" />

import { loadConsoleAssets } from '@agentkit-mcp/console';
import {
  builtinSkillFiles,
  configWarnings,
  createGatewayApp,
  createGatewayModule,
  createR2ArtifactStorage,
  createStaticSkillProvider,
  createSwarmModule,
  DEFAULT_MODULES,
  type DocumentReader,
  ensureSchema,
  type GatewayConfig,
  type GitHubConnector,
  type GitHubStatusConnector,
  gatewayContextLoader,
  gatewayModule,
  type ModuleServices,
  parseConfig,
  provideQuickJSWasm,
  type R2BucketLike,
  runtimeChannel,
  type ServiceBinding,
  type SkillProvider,
  type SqlDatabase,
  sqlAuditSink,
  stagingOperatorControl,
  swarmDocuments,
  swarmModelCredential,
  swarmRuntimeOverBinding,
  type ToolAnswer,
  withSkillxSkills,
} from '@agentkit-mcp/core';
import { databaseRuntime } from './database-runtime.js';
import { CallObject, type CallObjects, durableBackground } from './durable-calls.js';
import { keepAliveInRequest, type WaitUntil, withRequestContext } from './request-context.js';

// Code Mode's interpreter (ADR 0042), loaded only when a run needs it: Workers cannot compile
// WebAssembly from bytes, so the module comes precompiled from the bundle.
provideQuickJSWasm(async () => (await import('@jitl/quickjs-ng-wasmfile-release-sync/wasm')).default);

/** Worker bindings. String vars come from wrangler.jsonc; secrets from `wrangler secret`. */
export interface Env {
  MCP_RESOURCE_URL: string;
  OAUTH_ISSUER: string;
  OAUTH_JWKS_URL?: string;
  AUTH_MODE?: string;
  ALLOWED_HOSTS?: string;
  ALLOWED_ORIGINS?: string;
  MODULES?: string;
  /** D1 database for the gateway module (connections, catalog, approvals, policies, audit). */
  DB?: SqlDatabase;
  /**
   * Optional R2 bucket binding for artifact bytes. Without it the artifact feature is unavailable
   * whatever `ARTIFACTS_ENABLED` says; with it, the scheduled GC also runs.
   */
  ARTIFACTS?: R2BucketLike;
  /** `true` serves the artifact gateway (needs the ARTIFACTS binding). */
  ARTIFACTS_ENABLED?: string;
  /** Largest artifact in bytes (default 10 MiB, at most 32 MiB). */
  ARTIFACTS_MAX_BYTES?: string;
  /** Comma-separated hosts artifacts may be pulled from (`files.example.com`, `*.example.com`). */
  ARTIFACTS_TRANSFER_HOSTS?: string;
  /** `true` serves the draft MCP File Transfer extension (needs ARTIFACTS_ENABLED). */
  MCP_FILE_TRANSFER_ENABLED?: string;
  /** Secret: JSON keyring sealing upstream credentials. Never logged. */
  DATA_ENCRYPTION_KEYS?: string;
  DATA_ENCRYPTION_KEY_ID?: string;
  UPSTREAM_ALLOW_PRIVATE_NETWORKS?: string;
  UPSTREAM_REQUIRE_TOOL_APPROVAL?: string;
  UPSTREAM_MAX_RESULT_BYTES?: string;
  /** `true` advertises the MCP Tasks extension and serves catalog refreshes as tasks. */
  MCP_TASKS_ENABLED?: string;
  /**
   * `true` turns on Enterprise-Managed Authorization (off by default). Without an entitlement hook
   * wired into the gateway module, the organization registry decides entitlement: an organization an
   * `EMA_ADMIN_SUBJECTS` admin registered and has not disabled or deleted is entitled.
   */
  EMA_ENABLED?: string;
  /** The gateway's EMA authorization server issuer; defaults to `<resource origin>/ema`. */
  EMA_ISSUER?: string;
  /** Comma-separated AgentKit subjects allowed to manage enterprise organizations. */
  EMA_ADMIN_SUBJECTS?: string;
  /** Comma-separated exact SkillX pins served next to the built-in skills. */
  SKILLX_PACKAGES?: string;
  SKILLX_BASE_URL?: string;
  /** Refused by the config until per-caller entitlement leases exist; declared so it is detected. */
  SKILLX_TOKEN?: string;
  /**
   * Most upstream catalogs one cron run refreshes (1 to 100). Unset keeps the gateway default,
   * which fits the Workers Free per-invocation budget. The run budget (`SCHEDULED_RUN_BUDGET`) may
   * refresh fewer: on `free` at most 2 per run.
   */
  SCHEDULED_REFRESH_LIMIT?: string;
  /** `free` (default: 45 D1 queries, 50 fetches per cron run) or `paid` (900 and 900) on Workers Paid. */
  SCHEDULED_RUN_BUDGET?: string;
  /** OTLP/HTTP base URL; set to export traces (off by default). */
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  /** Secret: `key=value` export headers such as a collector API key. Never logged. */
  OTEL_EXPORTER_OTLP_HEADERS?: string;
  /** Fraction, 0 to 1, of unauthenticated requests whose traces are exported; defaults to 0 (none). */
  OTEL_UNAUTHENTICATED_SAMPLE_RATIO?: string;
  /** `otlp` to also export request duration metrics to the same endpoint; defaults to `none`. */
  OTEL_METRICS_EXPORTER?: string;
  /** `none` to stop exporting traces while metrics or logs still go to the endpoint; defaults to `otlp`. */
  OTEL_TRACES_EXPORTER?: string;
  /** `otlp` to also export the scrubbed `log/v1` lines to the same endpoint; defaults to `none`. */
  OTEL_LOGS_EXPORTER?: string;
  /** `true` lets the collector be a private or cluster-internal host; never widens upstream access. */
  OTEL_EXPORTER_OTLP_ALLOW_PRIVATE_NETWORKS?: string;
  /** The gateway's OAuth client for RFC 8693 token exchange (needed by the build_with_ak, account, contributor and agentkit_api modules). */
  AGENTKIT_MCP_GATEWAY_CLIENT_ID?: string;
  /** Secret: the token-exchange client secret. Never logged. */
  AGENTKIT_MCP_GATEWAY_CLIENT_SECRET?: string;
  /** Build with AK REST API base URL; defaults to `${OAUTH_ISSUER}/api/build-with-ak`. */
  BUILD_WITH_AK_API_URL?: string;
  /** Resource indicator the delegated Build with AK token is requested for; the module stays off without it. */
  BUILD_WITH_AK_AUDIENCE?: string;
  /** Account API base URL; defaults to `${OAUTH_ISSUER}/api/v1/account`. */
  ACCOUNT_API_URL?: string;
  /** Resource indicator the delegated Account API token is requested for; the account module stays off without it. */
  ACCOUNT_API_AUDIENCE?: string;
  /** Contributor API base URL; defaults to `${OAUTH_ISSUER}/api/v1/contributor`. */
  CONTRIBUTOR_API_URL?: string;
  /** Resource indicator the delegated Contributor API token is requested for; the contributor module stays off without it. */
  CONTRIBUTOR_API_AUDIENCE?: string;
  /** Base URL of the AgentKit website; defaults to the issuer. */
  AGENTKIT_API_URL?: string;
  /** Audience of the website API token exchange; the `agentkit_api` module is off without it. */
  AGENTKIT_API_AUDIENCE?: string;
  /** Base URL of the page where a person decides a held call; defaults to `${OAUTH_ISSUER}/account/mcp/approvals`. */
  APPROVAL_PAGE_URL?: string;
  /** Pins a self-hosted instance to one owner: tokens of any other subject are refused. Unset on the hosted service. */
  GATEWAY_OWNER_SUBJECT?: string;
  /** The `akgw_` tokens a self-hosted gateway's registration issued, served at `/.well-known/agentkit-mcp-gateway`. */
  GATEWAY_VERIFICATION_TOKENS?: string;
  /**
   * Durable Object binding of `BackgroundCalls`, where tool calls that take long go on after their
   * request (ADR 0064). Without it every call ends with its request.
   */
  BACKGROUND_CALLS?: CallObjects;
  /** `false` ends every tool call with its request, within 30 seconds; on when unset. */
  GATEWAY_BACKGROUND_CALLS_ENABLED?: string;
  /** `true` turns on the MCP Events webhook gateway (needs `MODULES=gateway`); off when unset. */
  MCP_EVENTS_ENABLED?: string;
  /** `true` serves saved gateway workflows: `/api/v1/workflows`, `mcp_list_workflows` and `mcp_run_workflow` (needs `MODULES=gateway`); off when unset. */
  GATEWAY_WORKFLOWS_ENABLED?: string;
  /** `true` serves REST APIs as governed connections: `kind: "rest"`, their operation and environment routes (needs `MODULES=gateway`); off when unset. */
  API_VAULT_ENABLED?: string;
  /** `true` lets owners share REST collections into workspaces with roles and limits: `/api/v1/api-workspaces` and `S_<workspace>_<share>` servers (needs `API_VAULT_ENABLED`); off when unset. */
  API_VAULT_SHARING_ENABLED?: string;
  /** `true` lets a REST connection run on an enrolled device of its owner (ADR 0041): `/api/v1/api-devices`, `/api/v1/api-vault-device` and the connection route (needs `API_VAULT_ENABLED` and `API_VAULT_DEVICE_GRANT_KEY`); off when unset. */
  API_VAULT_DEVICE_ENABLED?: string;
  /** Secret: the 32-byte Ed25519 seed (unpadded base64url) device grants are signed with; required with `API_VAULT_DEVICE_ENABLED`. */
  API_VAULT_DEVICE_GRANT_KEY?: string;
  /** Comma-separated API Vault protocol adapters to serve (ADR 0044): `oauth`, `login`, `cookies`, `hmac`, `graphql`, `webhooks` (needs `API_VAULT_ENABLED`); none when unset. */
  API_VAULT_PROTOCOLS?: string;
  /** `true` lets REST collections follow a public OpenAPI URL or Git file and take suggested fixes from sanitized logs and history, as reviewable proposals (ADR 0045; needs `API_VAULT_ENABLED`, and `GATEWAY_MONITORING_ENABLED` for periodic checks); off when unset. */
  API_VAULT_SYNC_ENABLED?: string;
  /** `true` serves the observability tools and routes and advertises `observability:read` (needs `MODULES=gateway`); off when unset. */
  OBSERVABILITY_ENABLED?: string;
  /** 1 to 20 user ids allowed to read the instance-wide operator diagnostics view (needs `OBSERVABILITY_ENABLED`); off when unset. */
  OBSERVABILITY_OPERATOR_SUBJECTS?: string;
  /** `true` lets owners rerank Decision Layer routes with their own model provider key (needs `MODULES=gateway`); off when unset. */
  DECISION_RERANK_ENABLED?: string;
  /** `true` turns on the subscription quota feature: the `subscription_*` tools, `/api/v1/subscriptions` and the device pairing API (needs `MODULES=gateway` and `CONSOLE_OAUTH_CLIENT_ID`); off when unset. */
  SUBSCRIPTIONS_ENABLED?: string;
  /** `true` lets owners store an OpenCode Go API key on the console so the gateway reads its quota on request (needs `SUBSCRIPTIONS_ENABLED`; only on a gateway the subscriber runs for themselves, see ADR 0029); off when unset. */
  SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED?: string;
  /** `true` serves advisory scheduling recommendations over granted subscription quota (`subscription_schedule`, needs `SUBSCRIPTIONS_ENABLED`); never enables execution; off when unset. */
  SUBSCRIPTION_SCHEDULING_ENABLED?: string;
  /** `true` serves Swarm, durable agent runs (needs the gateway module, `CONSOLE_OAUTH_CLIENT_ID`, `SWARM_RUNTIME_KEY` and the `SWARM_RUNTIME` binding); off when unset. */
  SWARM_ENABLED?: string;
  /** Staging-only service binding for signed operator decisions, independent of gateway authentication. */
  SWARM_OPERATOR_ENABLED?: string;
  SWARM_OPERATOR_PUBLIC_JWK?: string;
  /** Secret: the key shared with the Swarm runtime Worker, at least 32 bytes. */
  SWARM_RUNTIME_KEY?: string;
  /** Days Swarm keeps goal, results and files of a run, 1 to 90; 30 when unset. */
  SWARM_FILE_RETENTION_DAYS?: string;
  /** Days Swarm keeps the logs of a run, 1 to 90; 14 when unset. */
  SWARM_LOG_RETENTION_DAYS?: string;
  /** Minutes the results of a private run can be taken out before they are deleted, 5 to 1440; 60 when unset. */
  SWARM_PRIVATE_EXPORT_MINUTES?: string;
  /** Days Swarm keeps state and cost of a run without content, 30 to 365; 90 when unset. */
  SWARM_RECORD_RETENTION_DAYS?: string;
  /** Whole US dollars the Swarm runs one person starts on a UTC day may cost together; no limit when unset. */
  SWARM_MAX_USD_PER_OWNER_DAY?: string;
  /** Whole US dollars the Swarm runs of everyone started on a UTC day may cost together; no limit when unset. */
  SWARM_MAX_USD_PER_DAY?: string;
  /** The client of the page where a person raises or removes their Swarm limits; nobody can when unset. */
  SWARM_LIMITS_CLIENT_ID?: string;
  /** Secret, as it names a person: the owner id of the one person whose Swarm runs use their own OpenCode Go subscription (the runtime needs the same value, ADR 0029); nobody when unset. */
  SWARM_OPENCODE_OWNER?: string;
  /** `true`: only that person can preview and start Swarm runs. */
  SWARM_OWNER_ONLY?: string;
  /** How many issues or tasks one Swarm request may hold, 1 to 10; 1 when unset. */
  SWARM_ISSUES_PER_RUN?: string;
  /** Explicit G2 operating limits on staging only, off by default. */
  SWARM_G2_LIMITS_ENABLED?: string;
  /** Service binding to the Swarm runtime Worker. */
  SWARM_RUNTIME?: ServiceBinding;
  /** Explicit pilot binding to the offline DocumentExtraction service. */
  SWARM_DOCUMENT_READER?: DocumentReader;
  /** `true` lets a person connect GitHub and coding runs name a repository (needs `SWARM_ENABLED` and the `SWARM_GITHUB` binding); off when unset. */
  SWARM_GITHUB_ENABLED?: string;
  /** `true` lets runs fix failing checks of their own draft. Deploy the runtime and the GitHub Worker first. */
  SWARM_CI_FIX_ENABLED?: string;
  /** `true` lets runs be given skills. Deploy the runtime first. */
  SWARM_SKILLS_ENABLED?: string;
  /** `true` permits connected reads in research and offline patch-only coding runs (needs `SWARM_ENABLED`); off when unset. */
  SWARM_TOOLS_ENABLED?: string;
  SWARM_TOOLS_EXTENDED_ENABLED?: string;
  SWARM_GITHUB_TRIGGERS_ENABLED?: string;
  SWARM_GITHUB_WEBHOOK_SECRET?: string;
  /** `false` stops the owner from watching the output of coding agents (within `SWARM_ENABLED`); on when unset. */
  SWARM_LIVE_OUTPUT_ENABLED?: string;
  /** `false` hides what agents said and did from the owner's console (within `SWARM_ENABLED`); on when unset. */
  SWARM_TRANSCRIPT_ENABLED?: string;
  /** Registrable domain of `apps/swarm-preview`; set, coding runs may show their owner a preview. Off when unset. */
  SWARM_PREVIEW_DOMAIN?: string;
  /** Service binding to the `GitHubConnection` entrypoint of `apps/swarm-github`. */
  SWARM_GITHUB?: GitHubConnector;
  /** Service binding to the `GitHubStatus` entrypoint; without it triggered work leaves no comment. */
  SWARM_GITHUB_STATUS?: GitHubStatusConnector;
  /** `true` serves the read-only web console at `/console` (needs `MODULES=gateway` and `DATA_ENCRYPTION_KEYS`); off when unset. */
  CONSOLE_ENABLED?: string;
  /** Community sign-in for self-hosted Workers (docs/community-sign-in.md). */
  SIGNIN_GITHUB_CLIENT_ID?: string;
  SIGNIN_GITHUB_CLIENT_SECRET?: string;
  SIGNIN_GOOGLE_CLIENT_ID?: string;
  SIGNIN_GOOGLE_CLIENT_SECRET?: string;
  SIGNIN_ALLOWED_USERS?: string;
  /** The console's public client at the authorization server; set, the console offers "Sign in with AgentKit" (needs `CONSOLE_ENABLED`). */
  CONSOLE_OAUTH_CLIENT_ID?: string;
  /** Days the scheduled purge keeps security audit records (1 to 3650); defaults to 90. */
  AUDIT_RETENTION_DAYS?: string;
  /** Days the purge keeps diagnostic records (1 to the audit retention); defaults to 7. */
  DIAGNOSTIC_RETENTION_DAYS?: string;
  /** Days a locally stored trace is kept (1 to 7); defaults to 7. */
  LOCAL_TRACE_RETENTION_DAYS?: string;
  /** Most locally stored traces per owner (1 to 250); defaults to 250. */
  LOCAL_TRACE_MAX_PER_OWNER?: string;
  /** JSON infrastructure rate card the usage reports estimate cost from; no estimate when unset. */
  USAGE_RATE_CARD?: string;
  /** `true` opts this deployment in to the first-party product analytics contribution; off when unset. No receiver exists yet, so nothing is sent. */
  PRODUCT_ANALYTICS_OPT_IN?: string;
  DEPLOY_ENV?: string;
  APP_VERSION?: string;
  APP_COMMIT?: string;
}

const VERSION = '0.0.0-development';

/** What Hono expects as an execution context; only `waitUntil` is ever called. */
type ExecutionContextLike = Parameters<App['fetch']>[2];

/**
 * The context of the request this isolate started most recently. Concurrent requests may hand a
 * refresh to another live request's context, which keeps the isolate alive just as well; the
 * provider ignores a `waitUntil` that throws because that request already ended.
 */
let liveContext: WaitUntil | undefined;

/**
 * The gateway module of requests: an event a request commits is delivered right away under the
 * `waitUntil` of that same request (its async context), never of another request that happens to
 * be live, so a concurrent request ending first cannot cut the attempt short. Without a request
 * context the attempt still runs, and the cron recovers it if the isolate stops first. Cron runs use
 * the plain module: their own delivery step, after the refresh, sends the events the run commits
 * within the run's Workers Free budget.
 */
const workerGatewayModule = createGatewayModule({ databaseRuntime, background: keepAliveInRequest });
/** Swarm, connected to its runtime over the service binding. Throws when it is on without one. */
const swarmModuleFor = (env: Env, config: GatewayConfig) =>
  createSwarmModule({
    runtime: config.swarmEnabled ? swarmRuntimeOverBinding(config, env.SWARM_RUNTIME) : undefined,
    github: env.SWARM_GITHUB,
    documentReader: env.SWARM_DOCUMENT_READER,
    githubStatus: env.SWARM_GITHUB_STATUS,
    gatewayContext: gatewayContextLoader({ background: keepAliveInRequest }),
  });

const modulesFor = (env: Env, config: GatewayConfig) => {
  const swarm = swarmModuleFor(env, config);
  const gateway = env.BACKGROUND_CALLS
    ? createGatewayModule({
        databaseRuntime,
        background: keepAliveInRequest,
        callBackground: durableBackground(env.BACKGROUND_CALLS),
      })
    : workerGatewayModule;
  return DEFAULT_MODULES.map((module) => [gateway, swarm].find(({ id }) => id === module.id) ?? module);
};

type App = ReturnType<typeof createGatewayApp>;
let cached: { key: string; app: Promise<App> } | undefined;
/** One provider per combination of optional Swarm, database and SSH Skills. */
const skillProviders = new Map<string, Promise<SkillProvider>>();

/** Parse the string variables; bindings are never part of the configuration. */
function configFor(env: Env): GatewayConfig {
  const {
    DB: _db,
    ARTIFACTS: _artifacts,
    SWARM_RUNTIME: _swarmRuntime,
    SWARM_DOCUMENT_READER: _documentReader,
    SWARM_GITHUB: _swarmGitHub,
    SWARM_GITHUB_STATUS: _swarmGitHubStatus,
    BACKGROUND_CALLS: _backgroundCalls,
    ...vars
  } = env;
  return parseConfig(vars as unknown as Record<string, string | undefined>, { version: VERSION });
}

function builtinSkillsFor(config: GatewayConfig): Promise<SkillProvider> {
  const key = [
    config.swarmEnabled,
    config.enabledModules.includes('gateway'),
    config.enabledModules.includes('ssh'),
  ].join('/');
  const known = skillProviders.get(key);
  if (known) return known;
  const provider = createStaticSkillProvider(builtinSkillFiles(config)).catch((error: unknown) => {
    skillProviders.delete(key); // let the next request retry instead of failing forever
    throw error;
  });
  skillProviders.set(key, provider);
  return provider;
}

/** Build the app once per isolate and per configuration; the MCP server itself is built per request. */
function appFor(env: Env): Promise<App> {
  const key = JSON.stringify([
    env.MCP_RESOURCE_URL,
    env.OAUTH_ISSUER,
    env.OAUTH_JWKS_URL,
    env.AUTH_MODE,
    env.ALLOWED_HOSTS,
    env.ALLOWED_ORIGINS,
    env.MODULES,
    env.DATA_ENCRYPTION_KEYS,
    env.DATA_ENCRYPTION_KEY_ID,
    env.UPSTREAM_ALLOW_PRIVATE_NETWORKS,
    env.UPSTREAM_REQUIRE_TOOL_APPROVAL,
    env.UPSTREAM_MAX_RESULT_BYTES,
    env.MCP_TASKS_ENABLED,
    env.ARTIFACTS_ENABLED,
    env.ARTIFACTS_MAX_BYTES,
    env.ARTIFACTS_TRANSFER_HOSTS,
    env.MCP_FILE_TRANSFER_ENABLED,
    Boolean(env.ARTIFACTS),
    env.EMA_ENABLED,
    env.EMA_ISSUER,
    env.EMA_ADMIN_SUBJECTS,
    env.SKILLX_PACKAGES,
    env.SKILLX_BASE_URL,
    Boolean(env.SKILLX_TOKEN),
    env.OTEL_EXPORTER_OTLP_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_HEADERS,
    env.OTEL_UNAUTHENTICATED_SAMPLE_RATIO,
    env.OTEL_METRICS_EXPORTER,
    env.OTEL_TRACES_EXPORTER,
    env.OTEL_LOGS_EXPORTER,
    env.OTEL_EXPORTER_OTLP_ALLOW_PRIVATE_NETWORKS,
    // Kept in memory only, like the keyring, so a rotated secret rebuilds the app.
    env.AGENTKIT_MCP_GATEWAY_CLIENT_ID,
    env.AGENTKIT_MCP_GATEWAY_CLIENT_SECRET,
    env.BUILD_WITH_AK_API_URL,
    env.BUILD_WITH_AK_AUDIENCE,
    env.ACCOUNT_API_URL,
    env.ACCOUNT_API_AUDIENCE,
    env.CONTRIBUTOR_API_URL,
    env.CONTRIBUTOR_API_AUDIENCE,
    env.AGENTKIT_API_URL,
    env.AGENTKIT_API_AUDIENCE,
    env.APPROVAL_PAGE_URL,
    env.GATEWAY_OWNER_SUBJECT,
    env.GATEWAY_VERIFICATION_TOKENS,
    env.MCP_EVENTS_ENABLED,
    Boolean(env.BACKGROUND_CALLS),
    env.GATEWAY_BACKGROUND_CALLS_ENABLED,
    env.GATEWAY_WORKFLOWS_ENABLED,
    env.API_VAULT_ENABLED,
    env.API_VAULT_SHARING_ENABLED,
    env.API_VAULT_DEVICE_ENABLED,
    // Kept in memory only, like the keyring, so a rotated grant key rebuilds the app.
    env.API_VAULT_DEVICE_GRANT_KEY,
    env.API_VAULT_PROTOCOLS,
    env.API_VAULT_SYNC_ENABLED,
    env.OBSERVABILITY_ENABLED,
    env.OBSERVABILITY_OPERATOR_SUBJECTS,
    env.CONSOLE_ENABLED,
    env.CONSOLE_OAUTH_CLIENT_ID,
    env.DECISION_RERANK_ENABLED,
    env.SUBSCRIPTIONS_ENABLED,
    env.SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED,
    env.SUBSCRIPTION_SCHEDULING_ENABLED,
    env.SWARM_ENABLED,
    env.SWARM_RUNTIME_KEY,
    Boolean(env.SWARM_RUNTIME),
    env.SWARM_GITHUB_ENABLED,
    env.SWARM_CI_FIX_ENABLED,
    env.SWARM_SKILLS_ENABLED,
    env.SWARM_TOOLS_ENABLED,
    env.SWARM_TOOLS_EXTENDED_ENABLED,
    Boolean(env.SWARM_DOCUMENT_READER),
    env.SWARM_GITHUB_TRIGGERS_ENABLED,
    env.SWARM_GITHUB_WEBHOOK_SECRET,
    Boolean(env.SWARM_GITHUB),
    Boolean(env.SWARM_GITHUB_STATUS),
    env.SWARM_LIVE_OUTPUT_ENABLED,
    env.SWARM_TRANSCRIPT_ENABLED,
    env.SWARM_PREVIEW_DOMAIN,
    // Kept in memory only.
    env.SWARM_OPENCODE_OWNER,
    env.SWARM_OWNER_ONLY,
    env.SWARM_FILE_RETENTION_DAYS,
    env.SWARM_LOG_RETENTION_DAYS,
    env.SWARM_PRIVATE_EXPORT_MINUTES,
    env.SWARM_RECORD_RETENTION_DAYS,
    env.SWARM_MAX_USD_PER_OWNER_DAY,
    env.SWARM_MAX_USD_PER_DAY,
    env.SWARM_LIMITS_CLIENT_ID,
    env.SWARM_ISSUES_PER_RUN,
    env.SWARM_G2_LIMITS_ENABLED,
    env.DEPLOY_ENV,
    env.AUDIT_RETENTION_DAYS,
    env.DIAGNOSTIC_RETENTION_DAYS,
    env.LOCAL_TRACE_RETENTION_DAYS,
    env.LOCAL_TRACE_MAX_PER_OWNER,
    env.USAGE_RATE_CARD,
    env.PRODUCT_ANALYTICS_OPT_IN,
    env.APP_VERSION,
    env.SIGNIN_GITHUB_CLIENT_ID,
    env.SIGNIN_GITHUB_CLIENT_SECRET,
    env.SIGNIN_GOOGLE_CLIENT_ID,
    env.SIGNIN_GOOGLE_CLIENT_SECRET,
    env.SIGNIN_ALLOWED_USERS,
  ]);
  if (cached?.key === key) return cached.app;
  const db = env.DB;
  const config = configFor(env);
  const modules = modulesFor(env, config);
  // Once per isolate and configuration, like the app itself.
  for (const message of configWarnings(config)) console.warn(message);
  // The console bundle is part of the Worker upload; it is only loaded when the console is on.
  const consoleAssets = config.consoleEnabled ? loadConsoleAssets() : Promise.resolve(undefined);
  const app = Promise.all([builtinSkillsFor(config), consoleAssets]).then(([builtin, assets]) =>
    createGatewayApp({
      config,
      // SkillX refreshes outlive the request that started them; keep the isolate alive for them.
      skills: withSkillxSkills(builtin, config.skillx, { onRefresh: (refresh) => liveContext?.waitUntil(refresh) }),
      db,
      // Wrapped per app build (never at module load), like every other binding.
      ...(env.ARTIFACTS ? { artifactStorage: createR2ArtifactStorage(env.ARTIFACTS) } : {}),
      modules,
      // Library builds and re-checks that miss a listing's budget must settle, not be cancelled.
      skillLibraryBackground: keepAliveInRequest,
      ...(assets ? { consoleAssets: assets } : {}),
    }),
  );
  const entry = { key, app };
  // A failed build clears only its own cache entry, never one a later request already rebuilt.
  app.catch(() => {
    if (cached === entry) cached = undefined;
  });
  cached = entry;
  return app;
}

/** The part of a Workers cron trigger event this adapter uses. */
export interface ScheduledEvent {
  /** When the trigger was scheduled to fire, in Unix milliseconds. */
  scheduledTime: number;
  cron: string;
}

/** What the modules need outside a request: scheduled runs and background calls. */
const servicesFor = (env: Env, db: SqlDatabase, config: GatewayConfig): ModuleServices => ({
  config,
  db,
  audit: sqlAuditSink(db),
  authenticate: noRequestAuth,
  ...(env.ARTIFACTS ? { artifactStorage: createR2ArtifactStorage(env.ARTIFACTS) } : {}),
});

/** Scheduled runs never authenticate a request; module routes are not mounted on this path. */
const noRequestAuth: ModuleServices['authenticate'] = async () =>
  Response.json({ error: { code: 'unauthorized', message: 'Not available to scheduled runs' } }, { status: 401 });

/**
 * One object per background call. The attempt runs under the plain gateway module, whose calls stay
 * where they are.
 */
export class BackgroundCalls extends CallObject<Env> {
  protected async run(env: Env, jobId: string, attempt: { takeover: boolean }): Promise<{ again: boolean }> {
    if (!env.DB) throw new Error('background calls need the DB binding');
    return workerGatewayModule.runJob(servicesFor(env, env.DB, configFor(env)), jobId, attempt);
  }
}

/**
 * One call of a connected tool that a run asks for over the runtime's service binding. It is not an
 * HTTP request: nothing here authenticates a caller, and the run row decides who the call is for.
 */
export async function callSwarmTool(env: Env, call: unknown, ctx?: WaitUntil): Promise<ToolAnswer> {
  if (!env.DB) return { text: 'This gateway gives runs no connected tools', isError: true };
  const config = configFor(env);
  const services = servicesFor(env, env.DB, config);
  return withRequestContext(ctx, () => swarmModuleFor(env, config).callTool(services, call));
}

/** The private Worker binding authenticates the runtime. The caller never supplies a sender in the message. */
export async function callSwarmChannel(env: Env, owner: string, runId: string, input: unknown) {
  try {
    if (env.DB && env.SWARM_RUNTIME && configFor(env).swarmEnabled)
      return await runtimeChannel(env.DB, owner, runId, input);
  } catch {
    // Keep binding and SQL exceptions out of the model context.
  }
  return { ok: false as const, error: { code: 'runtime_unavailable', message: 'Swarm Channels unavailable' } };
}

export async function callSwarmMcp(env: Env, request: unknown, ctx?: WaitUntil) {
  if (!env.DB || !env.SWARM_RUNTIME) return null;
  return withRequestContext(ctx, async () => (await appFor(env)).swarmMcp(request));
}

export async function checkSwarmDocuments(env: Env, grant: Parameters<typeof swarmDocuments>[1]) {
  if (!env.DB || !env.SWARM_DOCUMENT_READER || !env.SWARM_RUNTIME || !env.ARTIFACTS) return false;
  const config = configFor(env);
  return config.swarmEnabled && config.artifactsEnabled && swarmDocuments(env.DB, grant);
}

/** A single provider request over the runtime binding. Never expose a database or decryption error. */
export async function getSwarmModelCredential(env: Env, request: Parameters<typeof swarmModelCredential>[2]) {
  try {
    if (!env.DB || !env.SWARM_RUNTIME) return null;
    const config = configFor(env);
    if (!config.swarmEnabled) return null;
    return await swarmModelCredential(env.DB, config, request);
  } catch {
    return null;
  }
}

/** Service-binding RPC only. No HTTP route, MCP tool, OAuth scope or runtime callback reaches it. */
export async function applySwarmOperator(env: Env, proof: unknown, ctx?: WaitUntil) {
  const unavailable = { ok: false, code: 'unavailable' } as const;
  const { DB: db, SWARM_OPERATOR_PUBLIC_JWK: publicJwk } = env;
  if (
    !db ||
    !publicJwk ||
    !env.SWARM_RUNTIME ||
    env.SWARM_OPERATOR_ENABLED !== 'true' ||
    env.DEPLOY_ENV !== 'staging' ||
    env.MCP_RESOURCE_URL !== 'https://staging.mcp.agentkit.best/mcp' ||
    env.OAUTH_ISSUER !== 'https://staging.agentkit.best'
  )
    return unavailable;
  try {
    const config = configFor(env);
    if (!config.swarmEnabled) return unavailable;
    const swarm = swarmModuleFor(env, config);
    const notify = swarm.endStoppedWork;
    if (!notify) return unavailable;
    await ensureSchema(db);
    const services = servicesFor(env, db, config);
    const apply = stagingOperatorControl({ db, publicJwk, endStopped: (owner) => notify(services, owner) });
    return await withRequestContext(ctx, () => apply(proof));
  } catch {
    // No details cross the binding. After an ambiguous commit, retry the same request ID.
    return unavailable;
  }
}

/** The cron interval: with Swarm on, its scheduled pass goes first in every second run. */
const SCHEDULED_TURN_MS = 15 * 60_000;

/**
 * One cron run: purge expired audit events and rate limit counters, then (when the gateway module
 * is enabled) delete idle service tenants, refresh due upstream catalogs, at most
 * `SCHEDULED_REFRESH_LIMIT` of them, expire, settle and purge durable jobs and resume one a
 * stopped isolate abandoned, then (with `MCP_EVENTS_ENABLED`) purge expired events data and
 * deliver due MCP Events webhooks, then (with the ARTIFACTS binding) remove expired artifacts, last
 * except in the first 15 minutes of each UTC hour. With `SWARM_ENABLED`, unfinished Swarm runs move on
 * before all of this in one run and after it in the next. One run budget (`SCHEDULED_RUN_BUDGET`, `free` by
 * default) bounds the steps together; work that does not fit waits for the next run, listed under
 * `deferred`. Safe to overlap with a slow previous run. Throws after every step when one failed, so the invocation shows as failed in Workers Observability; errors are
 * logged by name only.
 */
async function runMaintenance(env: Env, scheduledTime: number): Promise<void> {
  if (!env.DB) {
    console.warn('scheduled maintenance skipped: no DB binding');
    return;
  }
  let config: GatewayConfig;
  try {
    config = configFor(env);
  } catch (error) {
    console.error('scheduled maintenance configuration error', error instanceof Error ? error.message : 'unknown');
    throw new Error('Scheduled maintenance could not parse the configuration');
  }
  const services = servicesFor(env, env.DB, config);
  // Swarm and the gateway's steps share one invocation's budget. On a free plan either can use up most
  // of it, so they take turns to go first and the other gets what is left.
  const swarmModule = swarmModuleFor(env, config);
  const swarmFirst = Math.floor(scheduledTime / SCHEDULED_TURN_MS) % 2 === 1;
  const first = swarmFirst ? await swarmModule.runScheduled(services) : null;
  const result = await gatewayModule.runScheduled(services, {
    now: scheduledTime,
    ...(first ? { runBudget: first.budgetRemaining } : {}),
  });
  const swarm = swarmFirst ? first : await swarmModule.runScheduled(services, { runBudget: result.budgetRemaining });
  if (swarm?.failed) result.failed.push('swarm');
  console.log(
    JSON.stringify({
      type: 'scheduled_maintenance',
      refresh: result.refresh,
      purge: result.purge,
      serviceTenantsPurged: result.serviceTenantsPurged,
      jobs: result.jobs,
      events: result.events,
      artifactsCollected: result.artifactsCollected,
      ...(swarm ? { swarm: { reconciled: swarm.reconciled, purged: swarm.purged } } : {}),
      deferred: result.deferred,
      budgetRemaining: swarm && !swarmFirst ? swarm.budgetRemaining : result.budgetRemaining,
      failed: result.failed,
    }),
  );
  if (result.failed.length > 0) throw new Error(`Scheduled maintenance failed: ${result.failed.join(', ')}`);
}

export default {
  // Awaited rather than handed to waitUntil, so a failed run rejects the handler itself and the
  // invocation is unambiguously marked failed.
  async scheduled(event: ScheduledEvent, env: Env): Promise<void> {
    await runMaintenance(env, event.scheduledTime);
  },

  async fetch(request: Request, env: Env, ctx?: WaitUntil): Promise<Response> {
    liveContext = ctx;
    let app: App;
    try {
      app = await appFor(env);
    } catch (error) {
      // Startup covers configuration parsing and loading skills; both retry on the next request.
      // Configuration errors name the variable and an entry position, never a value or a secret.
      console.error('gateway startup error', error instanceof Error ? error.message : 'unknown');
      return Response.json(
        {
          error: {
            code: 'unavailable',
            message: 'Gateway failed to start (configuration or skills); see the deployment logs.',
          },
        },
        { status: 503, headers: { 'Retry-After': '5' } },
      );
    }
    // The execution context lets the app hand trace exports to waitUntil, after the response; the
    // request context lets work the request commits find this request's waitUntil.
    return withRequestContext(ctx, () =>
      ctx ? app.fetch(request, {}, ctx as ExecutionContextLike) : app.fetch(request),
    );
  },
};
