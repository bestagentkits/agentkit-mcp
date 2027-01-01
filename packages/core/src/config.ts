import { type ApiProtocol, parseApiProtocols } from './apivault/protocols/protocol-flags.js';

/** Runtime-agnostic gateway configuration. Adapters (Workers, Node) build it from their environment. */

import { fromB64url } from './apivault/device/device-crypto.js';
import {
  DEFAULT_AUDIT_RETENTION_DAYS,
  MAX_API_HISTORY_RETENTION_DAYS,
  MAX_AUDIT_RETENTION_DAYS,
  MIN_API_HISTORY_RETENTION_DAYS,
  MIN_AUDIT_RETENTION_DAYS,
} from './modules/gateway/limits.js';
import { assertPublicUrl, DEFAULT_DENIED_HOST_SUFFIXES, type DestinationPolicy } from './net/destination-policy.js';
import { MAX_TRACES_PER_OWNER, TRACE_RETENTION_DAYS } from './observability/trace-views.js';
import { parseUsageRateCard, type UsageRateCard } from './observability/usage-cost.js';
import { PERMISSION_PRESETS, type PermissionPreset } from './policy/permission-choice.js';
import { isCommunitySubject, parseSignin, type SigninConfig } from './signin/config.js';
import { normalizeBaseUrl, SKILLX_DEFAULT_BASE_URL } from './skillx/client.js';
import { SkillxError } from './skillx/errors.js';
import { checkPublisher, checkReservedAlias } from './skillx/identity.js';
import { isValidVersion } from './skillx/schema-fields.js';
import { parsePackageRef } from './skillx/skillx-skill-provider.js';
import { DEFAULT_RETENTION, type RetentionSettings, SWARM_LIMITS } from './swarm/limits.js';
import type { OperatorLimits } from './swarm/spend-limits.js';

export type AuthMode = 'required' | 'optional' | 'disabled';

export interface GatewayConfig {
  /** Canonical public MCP endpoint, e.g. https://staging.mcp.agentkit.best/mcp. Also the OAuth resource (audience). */
  resourceUrl: string;
  /** OAuth authorization server issuer, e.g. https://agentkit.best. */
  issuer: string;
  /** JWKS URL of the issuer. Defaults to `${issuer}/.well-known/jwks.json`. */
  jwksUrl?: string;
  /**
   * `required`: every MCP request needs a valid bearer token.
   * `optional`: anonymous requests reach public capabilities; a presented token must still be valid.
   * `disabled`: tokens are ignored (loopback development only; refused on public hosts).
   */
  authMode: AuthMode;
  /** Hostnames allowed in the Host header (DNS-rebinding protection). */
  allowedHosts: string[];
  /**
   * Exact origins (`scheme://host[:port]`) allowed to call the MCP endpoint from a browser, or `*`
   * for any. A request with any other Origin gets 403; requests without an Origin are unaffected.
   */
  allowedOrigins: string[];
  /** Optional modules switched on for this instance (`MODULES=gateway`). Skills are always on. */
  enabledModules: string[];
  /** Deployment label shown by diagnostics, e.g. `staging`. */
  environment: string;
  version: string;
  /** Build commit, when known. */
  commit?: string;
  /**
   * `DATA_ENCRYPTION_KEYS`: JSON keyring `{ keyId: base64 32-byte key }` sealing upstream
   * credentials. A secret: kept non-enumerable so serializing or logging the config never shows it.
   */
  dataEncryptionKeys?: string;
  /** `DATA_ENCRYPTION_KEY_ID`: id of the key new ciphertexts use; optional for a one-key ring. */
  dataEncryptionKeyId?: string;
  /**
   * `PERMISSION_PRESET`: the permission mode of an account that never chose one (ADR 0050):
   * `automatic` (the default) or `review`, which holds every call that is not a `read`.
   */
  permissionPreset: PermissionPreset;
  /** `UPSTREAM_ALLOW_PRIVATE_NETWORKS`: let upstream connections reach loopback/private hosts (loopback dev only). */
  upstreamAllowPrivateNetworks: boolean;
  /** `UPSTREAM_REQUIRE_TOOL_APPROVAL`: newly discovered upstream tools stay quarantined until a manager approves them. */
  upstreamRequireToolApproval: boolean;
  /**
   * `MCP_TASKS_ENABLED`: advertise the MCP Tasks extension, serve `tasks/get`, `tasks/update` and
   * `tasks/cancel`, and register `mcp_refresh_catalog`. Off by default.
   */
  mcpTasksEnabled: boolean;
  /**
   * `MCP_EVENTS_ENABLED`: the gateway-owned MCP Events webhook delivery (event outbox, webhook
   * subscriptions under `/api/v1/events`, scheduled delivery). Off by default; needs the `gateway`
   * module. Not the native Events extension, which is never advertised in the capabilities or
   * `initialize`. Off means no routes, no outbox writes and no deliveries.
   */
  mcpEventsEnabled: boolean;
  /**
   * `GATEWAY_BACKGROUND_CALLS_ENABLED` (on unless `false`): tool calls that take long go on after their
   * request ended, where the runtime has a place for them (ADR 0064). Off, every call ends with its
   * request, within 30 seconds.
   */
  backgroundCallsEnabled: boolean;
  /**
   * `GATEWAY_WORKFLOWS_ENABLED`: saved gateway workflows (ADR 0030): the `/api/v1/workflows` routes,
   * the `mcp_list_workflows`, `mcp_run_workflow` and `mcp_save_workflow` meta-tools (ADR 0088) and their run history. Off by default;
   * needs the `gateway` module. Off means no routes (404), no tools and no run writes.
   */
  gatewayWorkflowsEnabled: boolean;
  /**
   * `GATEWAY_FUNCTIONS_ENABLED`: reusable functions (ADR 0043): the `/api/v1/functions` routes, the
   * function MCP tools and their audit records. Off by default; needs the `gateway` module. Off means
   * no routes (404), no tools and no writes. Runs use the Code Mode QuickJS sandbox (ADR 0042)
   * whether or not `GATEWAY_CODE_MODE_ENABLED` is on; that flag gates only `mcp_run_code`.
   */
  gatewayFunctionsEnabled: boolean;
  /**
   * `GATEWAY_MONITORING_ENABLED`: connection monitoring and impact (ADR 0031). Mounts
   * `GET /api/v1/connections/:id/impact`, raises one Attention Inbox `breaking_change` incident per
   * connection whose approved tools were removed or redefined upstream, and refuses to apply a tool
   * list none of whose definitions could be read. Off by default; needs the `gateway` module. Off
   * means no route, no such incident and the refresh behaviour of earlier releases.
   */
  gatewayMonitoringEnabled: boolean;
  /**
   * `GATEWAY_RESPONSE_CACHE_ENABLED`: opt-in response caching of reviewed read-only tools (ADR 0032).
   * Mounts the cache rule, statistics and purge routes and lets `invokeTool` serve a call from a
   * sealed, owner-scoped entry when the owner reviewed a cache rule for that tool's fingerprint. Off
   * by default; needs the `gateway` module. Off means no routes (404), no cache reads or writes, and
   * every call reaches the upstream exactly as before. Audit payload recording never turns it on.
   */
  gatewayResponseCacheEnabled: boolean;
  /**
   * `GATEWAY_LIST_ALL_TOOLS`: the instance's default of the "show all tools" switch (ADR 0086). Off
   * by default: a person's agent is listed the core tools and those of the features that person has
   * set up. An owner's own choice (`tool_listing`, `PUT /api/v1/tool-listing`) wins over it.
   */
  gatewayListAllTools: boolean;
  /**
   * `GATEWAY_CODE_MODE_ENABLED`: Code Mode (ADR 0042). Serves `mcp_run_code`, which runs the caller's
   * TypeScript or JavaScript in a QuickJS WebAssembly sandbox whose only way out is a broker SDK
   * (each call its own governed `invokeTool` call), and `mcp_code_types`, the TypeScript declarations
   * of the tools the caller may call. Off by default; needs the `gateway` module. Off means neither
   * tool is listed or callable and nothing else changes.
   */
  gatewayCodeModeEnabled: boolean;
  /**
   * `GATEWAY_MEMORY_ENABLED`: remembered facts and skills saved from chat (ADR 0089): the `memory` tool,
   * the saved skills each owner's agents read, and the `/memory` management routes. On by default; set `false` only to switch it off. Served only with the `gateway` module.
   */
  memoryEnabled: boolean;
  /**
   * `GATEWAY_SANDBOX_RUNS_PER_OWNER`: Code Mode and function runs one owner may hold at once on one
   * gateway instance (1 to 16, default 1), so no owner can take the instance's sandbox capacity from
   * others. A run past it is refused as `runtime_busy` (retryable) and its call-limit charge given back.
   */
  gatewaySandboxRunsPerOwner?: number;
  /**
   * `API_VAULT_ENABLED`: REST APIs as governed gateway connections (ADR 0033). Lets
   * `POST /api/v1/connections` take `kind: "rest"`, mounts the operation and environment routes under
   * `/api/v1/connections/{id}`, and lets `invokeTool` send a REST operation's HTTP request through the
   * cloud execution adapter. Off by default; needs the `gateway` module. Off means `kind: "rest"` is
   * refused, no new routes (404), and a REST connection stored earlier is never called.
   */
  apiVaultEnabled: boolean;
  /**
   * `API_VAULT_SHARING_ENABLED`: workspace sharing of REST collections (ADR 0039). Mounts
   * `/api/v1/api-workspaces`, lets members of a workspace discover and call the collections shared
   * into it (`S_<workspace>_<share>` servers) under the workspace's roles and limits, each member with
   * their own credential, and lets workspace editors edit and approvers approve. Off by default;
   * needs `API_VAULT_ENABLED`. Off means no routes (404), no shared server is listed or callable, and
   * stored workspaces and shares are kept but read by nothing.
   */
  apiVaultSharingEnabled: boolean;
  /**
   * `API_VAULT_DEVICE_ENABLED`: the device route of REST connections (ADR 0041). Mounts the device
   * runtime routes (`/api/v1/api-vault-device`), the device management routes (`/api/v1/api-devices`)
   * and `/api/v1/connections/{id}/route`, enforces the `api-vault:device` scope (never advertised), and lets a REST
   * connection routed to an enrolled device be sent by that device under a signed, single-use HTTP
   * grant. Off by default; needs `API_VAULT_ENABLED` and `API_VAULT_DEVICE_GRANT_KEY`. Off means no
   * routes (404), and a connection routed to a device earlier sends nothing, never through the cloud.
   */
  apiVaultDeviceEnabled: boolean;
  /**
   * `API_VAULT_SYNC_ENABLED`: sync sources and suggested fixes of REST collections (ADR 0045). Mounts
   * `/api/v1/connections/{id}/sync/...`: OpenAPI URL and Git raw-file sources checked on demand (and,
   * with `GATEWAY_MONITORING_ENABLED`, by the scheduled run), sanitized HAR and network log uploads,
   * schema suggestions from call history, and reviewable proposals applied only through the import
   * apply path. Off by default; needs `API_VAULT_ENABLED`. Off means no routes (404), no tool, no
   * scheduled check and nothing written.
   */
  apiVaultSyncEnabled: boolean;
  /**
   * `API_VAULT_PROTOCOLS`: the API Vault protocol adapters this instance serves (ADR 0044), a
   * comma-separated subset of `oauth`, `login`, `cookies`, `hmac`, `graphql` and `webhooks`. Empty
   * by default; needs `API_VAULT_ENABLED`. A protocol not listed is refused where it would be used,
   * and the inbound webhook routes are mounted only with `webhooks`.
   */
  apiVaultProtocols: readonly ApiProtocol[];
  /**
   * `API_VAULT_DEVICE_GRANT_KEY`: the 32-byte Ed25519 seed (base64url) the gateway signs device
   * grants with (ADR 0041). A secret: read only to derive the signing key, never logged or returned.
   */
  apiVaultDeviceGrantKey?: string;
  /**
   * `API_VAULT_HISTORY_RETENTION_DAYS`: days the scheduled maintenance keeps REST call history rows
   * and their opt-in payloads (ADR 0036), from {@link MIN_API_HISTORY_RETENTION_DAYS} to
   * {@link MAX_API_HISTORY_RETENTION_DAYS}. Absent means the default (30).
   */
  apiVaultHistoryRetentionDays?: number;
  /**
   * `OBSERVABILITY_ENABLED`: serve the diagnostics surface (the `observability_*` tools and
   * `/api/v1/observability`) and advertise the `observability:read` scope. Off by default, so an
   * instance never advertises a scope its authorization server cannot issue; needs the `gateway`
   * module. Off means no tools, no scope in protected resource metadata or capabilities, and every
   * route answering `404 observability_disabled`.
   */
  observabilityEnabled: boolean;
  /**
   * `OBSERVABILITY_OPERATOR_SUBJECTS`: the AgentKit user ids (1 to
   * {@link MAX_OBSERVABILITY_OPERATOR_SUBJECTS}) who may read the instance operator diagnostics view
   * with a token holding `observability:operator`. Absent, the default, means no one may: the view
   * answers `404 view_disabled` and the scope is not advertised. Needs `OBSERVABILITY_ENABLED`.
   */
  observabilityOperatorSubjects?: string[];
  /**
   * `CONSOLE_ENABLED`: serve the web management console under `/console` (static shell, browser
   * session and the session-bound proxy to `/api/v1`). Off by default; needs the gateway module and
   * `DATA_ENCRYPTION_KEYS`, which seal the browser session. Off means every `/console` path is 404.
   */
  consoleEnabled: boolean;
  /**
   * `CONSOLE_OAUTH_CLIENT_ID`: the console's public client (`token_endpoint_auth_method: none`) at
   * the authorization server. Set, the console offers "Sign in with AgentKit" (authorization code
   * with PKCE, redirect URI `${resource origin}/console/callback`); unset, only a pasted token signs
   * in. Needs `CONSOLE_ENABLED`.
   */
  consoleOAuthClientId?: string;
  /** Community sign-in with GitHub or Google (ADR 0080); absent unless a provider is configured. */
  signin?: SigninConfig;
  /**
   * `UPSTREAM_MAX_RESULT_BYTES`: cap on the bytes an upstream may send for one tool call; a larger
   * result is refused with `too_large`. Positive integer up to {@link MAX_UPSTREAM_MAX_RESULT_BYTES}.
   */
  upstreamMaxResultBytes: number;
  /**
   * `ARTIFACTS_ENABLED`: serve the artifact gateway (REST `/api/v1/artifacts`, the transfer
   * endpoints and the artifact MCP tools). Off by default. It also needs a storage adapter (an R2
   * binding on Workers, `ARTIFACTS_DIR` on Node); without one the feature reports as unavailable.
   */
  artifactsEnabled: boolean;
  /**
   * `ARTIFACTS_MAX_BYTES`: largest artifact accepted, by upload or pull. Positive integer up to
   * {@link MAX_ARTIFACTS_MAX_BYTES}; bytes are buffered once to compute their digest.
   */
  artifactsMaxBytes: number;
  /**
   * `ARTIFACTS_TRANSFER_HOSTS`: hostnames an artifact may be pulled from (exact names, or
   * `*.example.com` for every name under it). Empty means pulls are refused.
   */
  artifactTransferHosts: string[];
  /**
   * `MCP_FILE_TRANSFER_ENABLED`: advertise the draft MCP File Transfer extension
   * (`io.modelcontextprotocol/files`) and serve `artifact_upload`. Off by default; needs
   * `ARTIFACTS_ENABLED`. The extension is an experimental draft whose wire shape may change.
   */
  fileTransferEnabled: boolean;
  /**
   * `MCP_APPS_ENABLED`: advertise the MCP Apps extension (`io.modelcontextprotocol/ui`) on the
   * 2026-07-28 era and serve the gateway-owned read-only `ui://` views to a client that declares it.
   * Off by default; needs the `gateway` module. Off means no advertisement, no `_meta.ui` on any tool
   * and no `ui://` resource.
   */
  mcpAppsEnabled: boolean;
  /**
   * `MCP_APPS_FEDERATION_ENABLED`: federate upstream MCP Apps views of model-visible tools (ADR 0026,
   * Option C) to qualified hosts: a 2026-07-28 request from an allowlisted OAuth client that declares
   * both `io.modelcontextprotocol/ui` and `best.agentkit/apps-federation`. Off by default; needs
   * `MCP_APPS_ENABLED`. Off means no upstream view is catalogued, linked or served.
   */
  mcpAppsFederationEnabled: boolean;
  /**
   * `MCP_APPS_FEDERATION_CLIENTS`: OAuth client ids of the hosts qualified for upstream views, comma
   * separated. Empty by default, which serves upstream views to nobody. Needs
   * `MCP_APPS_FEDERATION_ENABLED`.
   */
  mcpAppsFederationClients: string[];
  /**
   * `DECISION_RERANK_ENABLED`: let owners configure their own model provider (bring your own key)
   * to rerank Decision Layer routes. Off by default; needs the `gateway` module. Off means routing is
   * purely deterministic, no provider routes are mounted, no rerank field is advertised and no
   * provider is ever contacted.
   */
  decisionRerankEnabled: boolean;
  /**
   * `SUBSCRIPTIONS_ENABLED`: the subscription quota feature (ADR 0027). Off by default; needs the
   * `gateway` module and `CONSOLE_OAUTH_CLIENT_ID`, the pinned decider client. Its storage migrates with every other table, but while the flag is off no
   * subscription route, tool, resource or scope is served or advertised, and nothing reads or writes
   * that storage.
   */
  subscriptionsEnabled: boolean;
  /**
   * `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`: the owner may store an OpenCode Go API key, sealed
   * with `DATA_ENCRYPTION_KEYS`, and have the gateway read its quota from OpenCode's fixed usage
   * endpoint on the owner's own request (ADR 0029). Off by default; needs `SUBSCRIPTIONS_ENABLED`.
   * OpenCode's terms forbid making a key available to a third party without its written approval, so
   * turn it on only where the gateway's operator is the subscriber (a self-hosted gateway for one
   * person) or holds that approval. Off, no key is accepted or read; stored ones can still be deleted.
   */
  subscriptionsOpenCodeGoGatewayEnabled: boolean;
  /**
   * `SUBSCRIPTION_SCHEDULING_ENABLED`: advisory quota context for Hybrid Runtime and Mesh scheduling
   * (ADR 0028). Off by default; needs `SUBSCRIPTIONS_ENABLED`. While it is off the
   * `subscriptions:schedule` scope, the `subscription_schedule` tool, its REST twin and the owner's
   * scheduling policy routes are neither served nor advertised. It never enables execution.
   */
  subscriptionSchedulingEnabled: boolean;
  /**
   * `SWARM_ENABLED`: durable agent runs on a separate Swarm runtime (ADR 0049). Off by default; adds
   * the `swarm` module, and needs the `gateway` module, `CONSOLE_OAUTH_CLIENT_ID` (the only client a
   * person may approve spending from), `SWARM_RUNTIME_KEY` and a way to reach the runtime. Off, no
   * Swarm route, tool or scope is served or advertised and nothing contacts a runtime.
   */
  swarmEnabled: boolean;
  /**
   * `SWARM_GITHUB_ENABLED`: a person connects GitHub once, and coding runs name a repository that
   * person can push to. Off by default and only with `SWARM_ENABLED`. On, but without a way to reach
   * the GitHub App (the Worker's `SWARM_GITHUB` service binding), coding runs are refused.
   */
  swarmGitHubEnabled: boolean;
  /**
   * `SWARM_CI_FIX_ENABLED`: after a draft pull request opens, its failing checks go back to the agent,
   * which may push fixes to that draft (ADR 0072). Off by default: the runtime and the GitHub Worker have
   * to be deployed first. Only with `SWARM_GITHUB_ENABLED`.
   */
  swarmCiFixEnabled: boolean;
  /**
   * `SWARM_SKILLS_ENABLED`: a run can be given skills (ADR 0073). Off by default: the runtime has to be
   * deployed first. Only with `SWARM_ENABLED`.
   */
  swarmSkillsEnabled: boolean;
  /**
   * `SWARM_TOOLS_ENABLED`: research and patch-only coding runs can use read-only connected tools without web access
   * (ADRs 0074 and 0075). Off by default. Only with `SWARM_ENABLED`, on a gateway the runtime can call back.
   */
  swarmToolsEnabled: boolean;
  /** Requires both connected tools and a compatible runtime. */
  swarmToolsExtended?: boolean;
  /**
   * `SWARM_GITHUB_TRIGGERS_ENABLED`: GitHub events may start work under a rule a person made (ADR
   * 0070). Off by default: it needs a webhook set up on the GitHub App and is not proven on GitHub.
   */
  swarmGitHubTriggersEnabled: boolean;
  /** `SWARM_GITHUB_WEBHOOK_SECRET`. Not enumerable, so it never appears in a dump of the settings. */
  swarmGitHubWebhookSecret?: string;
  /**
   * `SWARM_LIVE_OUTPUT_ENABLED`: the owner may watch in the console what the commands of a coding agent
   * print. On unless set to false; always false without `SWARM_ENABLED`.
   */
  swarmLiveOutputEnabled: boolean;
  /**
   * `SWARM_TRANSCRIPT_ENABLED`: the owner may read in the console what the agents of a run said and did.
   * On unless set to false; always false without `SWARM_ENABLED`.
   */
  swarmTranscriptEnabled: boolean;
  /**
   * `SWARM_PREVIEW_DOMAIN`: the registrable domain of the preview Worker. With it, coding runs may show
   * the person a server of their workspace. Unset, there are no previews.
   */
  swarmPreviewDomain?: string;
  /**
   * How long Swarm keeps files and results (`SWARM_FILE_RETENTION_DAYS`), logs
   * (`SWARM_LOG_RETENTION_DAYS`), the content of a private run (`SWARM_PRIVATE_EXPORT_MINUTES`) and
   * records without content (`SWARM_RECORD_RETENTION_DAYS`). A run keeps what was approved with it.
   */
  swarmRetention?: RetentionSettings;
  /**
   * What the operator lets Swarm runs cost a UTC day: the runs of one owner
   * (`SWARM_MAX_USD_PER_OWNER_DAY`) and those of all owners (`SWARM_MAX_USD_PER_DAY`), in micro-dollars.
   * Without a setting there is no such limit.
   */
  swarmOperatorLimits?: OperatorLimits;
  /** `SWARM_ISSUES_PER_RUN`: how many issues or tasks one request may hold, 1 to 10. Preset 1. */
  swarmIssuesPerRun?: number;
  /** Explicit staging trial. Never inferred from a team size or a model. */
  swarmG2LimitsEnabled?: boolean;
  /**
   * `SWARM_LIMITS_CLIENT_ID`: the client of the page where a person raises or removes their Swarm
   * limits, the only one that may. The authorization server must never issue a token to an app for it.
   * Without it a limit can only be set or lowered.
   */
  swarmLimitsClientId?: string;
  /**
   * `SWARM_OPENCODE_OWNER`: the one owner whose runs use their own OpenCode Go subscription, as the
   * runtime's setting of the same name says. Personal data, so non-enumerable.
   */
  swarmOpenCodeOwner?: string;
  /** `SWARM_OWNER_ONLY`: only the person named in `SWARM_OPENCODE_OWNER` can ask for new runs. */
  swarmOwnerOnly?: boolean;
  /** `SWARM_RUNTIME_KEY`: signs the requests to the Swarm runtime. Non-enumerable. */
  swarmRuntimeKey?: string;
  /** `SWARM_RUNTIME_URL`: the runtime's https URL, where no service binding reaches it. */
  swarmRuntimeUrl?: string;
  /**
   * SkillX packages served next to the built-in skills (`SKILLX_PACKAGES`, `SKILLX_BASE_URL`).
   * Absent when no package is configured. Reads are anonymous, so only public packages are served.
   */
  skillx?: SkillxConfig;
  /**
   * `SKILL_LIBRARY_ENABLED`: each owner may install, update, roll back, enable, disable and remove
   * public SkillX releases in a personal library (management API, `mcp:manage`). Absent when off.
   * Needs the gateway module and a database.
   */
  skillLibrary?: SkillLibraryConfig;
  /**
   * `KIT_SKILLS_ENABLED`: each person's paid AgentKit kit skills are synced from the kits they own
   * and served to them only, read under per-person entitlement leases. Absent when off. Needs the
   * skill library and the gateway's token-exchange client.
   */
  kitSkills?: KitSkillsConfig;
  /**
   * `SCHEDULED_REFRESH_LIMIT`: most upstream catalogs one scheduled run refreshes. Absent means the
   * gateway default, which fits the Workers Free per-invocation budget. The scheduled run's budget
   * ({@link scheduledRunBudget}) may refresh fewer.
   */
  scheduledRefreshLimit?: number;
  /**
   * `SCHEDULED_RUN_BUDGET`: the per-invocation budget of one scheduled run, `free` (the default:
   * 45 D1 queries and 50 fetches, Workers Free) or `paid` (900 and 900, under the Workers Paid limit
   * of 1,000 queries per invocation). Absent means `free`. The same plan sizes an `api_call_batch`
   * request (ADR 0038 §8): on `free` a batch may cost at most 45 queries, three items without an
   * approval; a runtime without per-invocation limits (Node) may set `paid`.
   */
  scheduledRunBudget?: ScheduledRunBudgetPlan;
  /**
   * OpenTelemetry export (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`,
   * `OTEL_UNAUTHENTICATED_SAMPLE_RATIO`, and the per-signal `OTEL_TRACES_EXPORTER`,
   * `OTEL_METRICS_EXPORTER` and `OTEL_LOGS_EXPORTER`). Absent means telemetry is off, the default.
   */
  otlp?: OtlpConfig;
  /**
   * `AUDIT_RETENTION_DAYS`: days the scheduled purge keeps security audit records (and recorded
   * payloads), from {@link MIN_AUDIT_RETENTION_DAYS} to {@link MAX_AUDIT_RETENTION_DAYS}. Absent
   * means the gateway default (90). A `createGatewayModule` option overrides it.
   */
  auditRetentionDays?: number;
  /**
   * `DIAGNOSTIC_RETENTION_DAYS`: days the purge keeps diagnostic records, from 1 to the audit
   * retention. Absent means the gateway default (7, never more than the audit retention).
   */
  diagnosticRetentionDays?: number;
  /**
   * `LOCAL_TRACE_RETENTION_DAYS`: days a locally stored trace is kept, from 1 to
   * {@link TRACE_RETENTION_DAYS}; absent means that default. Enforced by each trace write.
   */
  localTraceRetentionDays?: number;
  /**
   * `LOCAL_TRACE_MAX_PER_OWNER`: most traces stored per owner, from 1 to
   * {@link MAX_TRACES_PER_OWNER}; absent means that default. Enforced by each trace write.
   */
  localTraceMaxPerOwner?: number;
  /**
   * `USAGE_RATE_CARD`: the operator's infrastructure rate card the usage reports estimate cost
   * from. Absent means no estimate: cost stays unknown.
   */
  usageRateCard?: UsageRateCard;
  /**
   * `PRODUCT_ANALYTICS_OPT_IN`: the explicit operator opt-in to the first-party product analytics
   * contribution. Off by default. No receiver exists yet, so nothing is sent either way.
   */
  productAnalyticsOptIn: boolean;
  /**
   * OpenTelemetry settings ignored while parsing (an unsupported `OTEL_*_EXPORTER` value, or `otlp`
   * without an endpoint), as the OpenTelemetry environment specification asks; reported by
   * {@link configWarnings}. Names settings only, never a value.
   */
  telemetryNotices?: readonly string[];
  /**
   * The gateway's confidential OAuth client (`AGENTKIT_MCP_GATEWAY_CLIENT_ID` and the
   * `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET` Worker secret) for RFC 8693 delegated token exchange: it
   * trades a caller's AgentKit MCP token for a short-lived token for a first-party API audience.
   * Absent unless both are set; first-party modules that need it are unavailable without it. The
   * secret is non-enumerable, so serializing or logging the config never shows it.
   */
  gatewayClient?: GatewayClientConfig;
  /** `BUILD_WITH_AK_API_URL`: base URL of the Build with AK REST API. Defaults to `<issuer>/api/build-with-ak`. */
  buildWithAkApiUrl: string;
  /**
   * `BUILD_WITH_AK_AUDIENCE`: the `resource` (audience) requested at token exchange for the Build
   * with AK API. No default: the `build_with_ak` module stays unavailable until the operator names
   * the audience the authorization server issues delegated tokens for.
   */
  buildWithAkAudience?: string;
  /** `ACCOUNT_API_URL`: base URL of the Account API. Defaults to `<issuer>/api/v1/account`. */
  accountApiUrl: string;
  /**
   * `ACCOUNT_API_AUDIENCE`: the `resource` (audience) requested at token exchange for the Account
   * API. No default: the `account` module stays unavailable until the operator names it.
   */
  accountApiAudience?: string;
  /** `CONTRIBUTOR_API_URL`: base URL of the Contributor API. Defaults to `<issuer>/api/v1/contributor`. */
  contributorApiUrl: string;
  /**
   * `APPROVAL_PAGE_URL`: base URL of the web page where a person decides a held call; the gateway
   * links `<base>/<approvalId>?resource=<MCP_RESOURCE_URL>`. Defaults to
   * `<issuer>/account/mcp/approvals`, the AgentKit authorization server's page.
   */
  approvalPageUrl: string;
  /**
   * `CONTRIBUTOR_API_AUDIENCE`: the `resource` (audience) requested at token exchange for the
   * Contributor API. No default: the `contributor` module stays unavailable until the operator names it.
   */
  contributorApiAudience?: string;
  /**
   * `GATEWAY_OWNER_SUBJECT`: pins a self-hosted instance to one owner. When set, the token verifier
   * refuses every token whose owner (its `sub`; a client credentials token naming only its client has
   * none) is not this subject. Absent means any subject is accepted, as on the hosted multi-tenant
   * deployment.
   */
  ownerSubject?: string;
  /**
   * `GATEWAY_VERIFICATION_TOKENS`: the `akgw_` tokens the AgentKit authorization server issued when
   * this self-hosted gateway was registered, served at {@link GATEWAY_PROOF_PATH} so it can verify
   * that the operator controls this origin. Public by design. Absent, the path answers 404.
   */
  gatewayVerificationTokens?: string[];
  /**
   * Enterprise-Managed Authorization (`EMA_ENABLED`, `EMA_ISSUER`, `EMA_ADMIN_SUBJECTS`). Absent, the
   * default, means the mode is off: no extension is advertised, no EMA route is mounted and no EMA
   * access token is accepted, so community, single-user and AgentKit SSO behavior is unchanged.
   */
  ema?: EmaConfig;
}

/** Enterprise-Managed Authorization settings; see docs/adr/0018-enterprise-managed-authorization.md. */
export interface EmaConfig {
  /**
   * Issuer identifier of the gateway's EMA authorization server: the exact `aud` an ID-JAG must
   * carry. Same origin as `MCP_RESOURCE_URL`; defaults to `<origin>/ema`.
   */
  issuer: string;
  /** AgentKit subjects allowed to manage organizations through the management API. */
  adminSubjects: string[];
}

export interface OtlpConfig {
  /**
   * OTLP/HTTP JSON traces URL: the configured endpoint plus `/v1/traces`. Absent with
   * `OTEL_TRACES_EXPORTER=none`; traces are exported by default once an endpoint is set.
   */
  tracesUrl?: string;
  /** Extra export headers, typically a collector API key. A secret: non-enumerable, never logged. */
  headers: Readonly<Record<string, string>>;
  /**
   * `OTEL_UNAUTHENTICATED_SAMPLE_RATIO`: fraction, 0 to 1, of requests that never resolved a principal
   * (anonymous, unmatched, refused with 401 or 403) whose traces are still exported. Defaults to 0, so
   * anonymous traffic never adds collector volume; authenticated requests are always exported.
   */
  unauthenticatedSampleRatio: number;
  /**
   * OTLP/HTTP JSON metrics URL (endpoint plus `/v1/metrics`) when `OTEL_METRICS_EXPORTER=otlp`;
   * absent (the default, `none`) means no metrics are sent.
   */
  metricsUrl?: string;
  /**
   * OTLP/HTTP JSON logs URL (endpoint plus `/v1/logs`) when `OTEL_LOGS_EXPORTER=otlp`: the `log/v1`
   * lines, scrubbed. Absent (the default, `none`) means no logs are sent.
   */
  logsUrl?: string;
  /**
   * `OTEL_EXPORTER_OTLP_ALLOW_PRIVATE_NETWORKS=true`: the collector may be on a private network or a
   * cluster-internal name (RFC 1918 and CGNAT addresses, `*.local`, `*.internal`, single-label service
   * names). Applies to collector exports only, never to upstream connections; link-local, metadata,
   * reserved and denied destinations stay refused.
   */
  allowPrivateNetworks?: boolean;
}

export interface GatewayClientConfig {
  clientId: string;
  /** Non-enumerable: never serialized or logged. */
  readonly clientSecret: string;
}

/** Shortest accepted `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET`; the AgentKit authorization server refuses shorter ones. */
export const MIN_GATEWAY_CLIENT_SECRET_LENGTH = 32;

/** Values of `SCHEDULED_RUN_BUDGET`. */
export const SCHEDULED_RUN_BUDGET_PLANS = ['free', 'paid'] as const;
export type ScheduledRunBudgetPlan = (typeof SCHEDULED_RUN_BUDGET_PLANS)[number];

/** Upper bound of `SCHEDULED_REFRESH_LIMIT` (and of the scheduled refresh `limit` option). */
export const MAX_SCHEDULED_REFRESH_LIMIT = 100;

export interface SkillLibraryConfig {
  /** Bare HTTPS origin of the SkillX registry releases are installed from (`SKILLX_BASE_URL`). */
  baseUrl: string;
}

/** Kit release channels synced, preferred first (`KIT_SKILLS_CHANNELS`, default `stable,beta`). */
export interface KitSkillsConfig {
  channels: ('stable' | 'beta')[];
}

/** Parse `KIT_SKILLS_CHANNELS`: a comma-separated, non-empty list of `stable` and `beta`. */
function parseKitChannels(raw: string | undefined): ('stable' | 'beta')[] {
  if (raw === undefined || raw.trim() === '') return ['stable', 'beta'];
  const channels = raw.split(',').map((c) => c.trim());
  const valid = channels.every((c) => c === 'stable' || c === 'beta');
  if (!valid || new Set(channels).size !== channels.length) {
    throw new Error('KIT_SKILLS_CHANNELS must list stable and/or beta, comma-separated, each once');
  }
  return channels as ('stable' | 'beta')[];
}

export interface SkillxConfig {
  /** Bare HTTPS origin of the SkillX registry; defaults to https://skillx.sh. */
  baseUrl: string;
  /** Exact pins, each `@publisher/slug@<version>@sha256:<releaseDigest>`. */
  packages: string[];
}

/** Default `UPSTREAM_MAX_RESULT_BYTES`: 2 MiB. */
export const DEFAULT_UPSTREAM_MAX_RESULT_BYTES = 2 * 1024 * 1024;
/** Largest accepted `UPSTREAM_MAX_RESULT_BYTES`: 32 MiB, so one call cannot hold an unbounded body. */
export const MAX_UPSTREAM_MAX_RESULT_BYTES = 32 * 1024 * 1024;
/** Default `ARTIFACTS_MAX_BYTES`: 10 MiB. */
export const DEFAULT_ARTIFACTS_MAX_BYTES = 10 * 1024 * 1024;
/**
 * Largest accepted `ARTIFACTS_MAX_BYTES`: 32 MiB. An upload or finalize holds the artifact's bytes once
 * (an upload buffer briefly 1.5 times while it doubles as bytes arrive, a pull up to twice while its
 * body is assembled); digesting and content inspection add under 1 MiB
 * of heap at any size, because text is decoded in 64 KiB chunks and JSON is checked by a streaming
 * validator (see ADR 0017, Limits). Concurrent transfers in one 128 MB Worker isolate add up, which
 * is why the ceiling stays well below it.
 */
export const MAX_ARTIFACTS_MAX_BYTES = 32 * 1024 * 1024;
/** Most entries in `ARTIFACTS_TRANSFER_HOSTS`. */
export const MAX_ARTIFACT_TRANSFER_HOSTS = 32;

const AUTH_MODES: readonly AuthMode[] = ['required', 'optional', 'disabled'];

/** Parse and validate config from a flat string map (Worker vars or the Node environment). Throws on invalid input. */
export function parseConfig(env: Record<string, string | undefined>, defaults: { version: string }): GatewayConfig {
  const resourceUrl = requireUrl(env, 'MCP_RESOURCE_URL');
  const issuer = requireUrl(env, 'OAUTH_ISSUER');
  const authMode = (env.AUTH_MODE ?? 'required') as AuthMode;
  if (!AUTH_MODES.includes(authMode)) throw new Error(`AUTH_MODE must be one of ${AUTH_MODES.join(', ')}`);
  const resourceHost = new URL(resourceUrl).hostname;
  if (authMode === 'disabled' && !isLoopback(resourceHost)) {
    throw new Error('AUTH_MODE=disabled is only allowed when MCP_RESOURCE_URL is a loopback address');
  }
  // Loopback is one machine: a server on 127.0.0.1 is also reached as localhost and [::1].
  const loopbackAliases = isLoopback(resourceHost) ? ['127.0.0.1', 'localhost', '[::1]'] : [];
  const allowedHosts = [...new Set([resourceHost, ...loopbackAliases, ...csv(env.ALLOWED_HOSTS)])];
  const config: GatewayConfig = {
    resourceUrl,
    issuer: issuer.replace(/\/$/, ''),
    authMode,
    allowedHosts,
    allowedOrigins: [
      ...new Set([...servedOrigins(resourceUrl, loopbackAliases), ...parseOrigins(env.ALLOWED_ORIGINS)]),
    ],
    enabledModules: [...new Set(csv(env.MODULES))],
    environment: env.DEPLOY_ENV ?? 'development',
    version: env.APP_VERSION ?? defaults.version,
    permissionPreset: parsePermissionPreset(env),
    upstreamAllowPrivateNetworks: parseBoolean(env, 'UPSTREAM_ALLOW_PRIVATE_NETWORKS'),
    upstreamRequireToolApproval: parseBoolean(env, 'UPSTREAM_REQUIRE_TOOL_APPROVAL'),
    mcpTasksEnabled: parseBoolean(env, 'MCP_TASKS_ENABLED'),
    mcpEventsEnabled: parseBoolean(env, 'MCP_EVENTS_ENABLED'),
    backgroundCallsEnabled: parseBoolean(env, 'GATEWAY_BACKGROUND_CALLS_ENABLED', true),
    gatewayWorkflowsEnabled: parseBoolean(env, 'GATEWAY_WORKFLOWS_ENABLED'),
    gatewayFunctionsEnabled: parseBoolean(env, 'GATEWAY_FUNCTIONS_ENABLED'),
    gatewayMonitoringEnabled: parseBoolean(env, 'GATEWAY_MONITORING_ENABLED'),
    gatewayResponseCacheEnabled: parseBoolean(env, 'GATEWAY_RESPONSE_CACHE_ENABLED'),
    gatewayCodeModeEnabled: parseBoolean(env, 'GATEWAY_CODE_MODE_ENABLED'),
    gatewayListAllTools: parseBoolean(env, 'GATEWAY_LIST_ALL_TOOLS'),
    memoryEnabled: parseBoolean(env, 'GATEWAY_MEMORY_ENABLED', true),
    gatewaySandboxRunsPerOwner: parseBoundedInteger(env, 'GATEWAY_SANDBOX_RUNS_PER_OWNER', 1, 16, 'runs'),
    apiVaultEnabled: parseBoolean(env, 'API_VAULT_ENABLED'),
    apiVaultSharingEnabled: parseBoolean(env, 'API_VAULT_SHARING_ENABLED'),
    apiVaultDeviceEnabled: parseBoolean(env, 'API_VAULT_DEVICE_ENABLED'),
    apiVaultSyncEnabled: parseBoolean(env, 'API_VAULT_SYNC_ENABLED'),
    apiVaultProtocols: parseApiProtocols(env.API_VAULT_PROTOCOLS),
    observabilityEnabled: parseBoolean(env, 'OBSERVABILITY_ENABLED'),
    consoleEnabled: parseBoolean(env, 'CONSOLE_ENABLED'),
    upstreamMaxResultBytes: parsePositiveInteger(
      env,
      'UPSTREAM_MAX_RESULT_BYTES',
      DEFAULT_UPSTREAM_MAX_RESULT_BYTES,
      MAX_UPSTREAM_MAX_RESULT_BYTES,
    ),
    artifactsEnabled: parseBoolean(env, 'ARTIFACTS_ENABLED'),
    artifactsMaxBytes: parsePositiveInteger(
      env,
      'ARTIFACTS_MAX_BYTES',
      DEFAULT_ARTIFACTS_MAX_BYTES,
      MAX_ARTIFACTS_MAX_BYTES,
    ),
    artifactTransferHosts: parseTransferHosts(env.ARTIFACTS_TRANSFER_HOSTS),
    fileTransferEnabled: parseBoolean(env, 'MCP_FILE_TRANSFER_ENABLED'),
    mcpAppsEnabled: parseBoolean(env, 'MCP_APPS_ENABLED'),
    mcpAppsFederationEnabled: parseBoolean(env, 'MCP_APPS_FEDERATION_ENABLED'),
    mcpAppsFederationClients: parseFederationClients(env.MCP_APPS_FEDERATION_CLIENTS),
    decisionRerankEnabled: parseBoolean(env, 'DECISION_RERANK_ENABLED'),
    subscriptionsEnabled: parseBoolean(env, 'SUBSCRIPTIONS_ENABLED'),
    subscriptionsOpenCodeGoGatewayEnabled: parseBoolean(env, 'SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED'),
    subscriptionSchedulingEnabled: parseBoolean(env, 'SUBSCRIPTION_SCHEDULING_ENABLED'),
    swarmEnabled: parseBoolean(env, 'SWARM_ENABLED'),
    swarmGitHubEnabled: parseBoolean(env, 'SWARM_GITHUB_ENABLED'),
    swarmGitHubTriggersEnabled: parseBoolean(env, 'SWARM_GITHUB_TRIGGERS_ENABLED'),
    swarmCiFixEnabled: parseBoolean(env, 'SWARM_CI_FIX_ENABLED'),
    swarmSkillsEnabled: parseBoolean(env, 'SWARM_SKILLS_ENABLED'),
    swarmToolsEnabled: parseBoolean(env, 'SWARM_TOOLS_ENABLED'),
    swarmToolsExtended: parseBoolean(env, 'SWARM_TOOLS_EXTENDED_ENABLED'),
    swarmLiveOutputEnabled: parseBoolean(env, 'SWARM_LIVE_OUTPUT_ENABLED', true) && parseBoolean(env, 'SWARM_ENABLED'),
    swarmTranscriptEnabled: parseBoolean(env, 'SWARM_TRANSCRIPT_ENABLED', true) && parseBoolean(env, 'SWARM_ENABLED'),
    productAnalyticsOptIn: parseBoolean(env, 'PRODUCT_ANALYTICS_OPT_IN'),
    buildWithAkApiUrl: '',
    accountApiUrl: '',
    contributorApiUrl: '',
    approvalPageUrl: '',
  };
  config.buildWithAkApiUrl = env.BUILD_WITH_AK_API_URL
    ? requireUrl(env, 'BUILD_WITH_AK_API_URL')
    : `${config.issuer}/api/build-with-ak`;
  if (env.BUILD_WITH_AK_AUDIENCE) config.buildWithAkAudience = requireUrl(env, 'BUILD_WITH_AK_AUDIENCE');
  config.accountApiUrl = env.ACCOUNT_API_URL ? requireUrl(env, 'ACCOUNT_API_URL') : `${config.issuer}/api/v1/account`;
  if (env.ACCOUNT_API_AUDIENCE) config.accountApiAudience = requireUrl(env, 'ACCOUNT_API_AUDIENCE');
  config.contributorApiUrl = env.CONTRIBUTOR_API_URL
    ? requireUrl(env, 'CONTRIBUTOR_API_URL')
    : `${config.issuer}/api/v1/contributor`;
  if (env.CONTRIBUTOR_API_AUDIENCE) config.contributorApiAudience = requireUrl(env, 'CONTRIBUTOR_API_AUDIENCE');
  config.approvalPageUrl = (
    env.APPROVAL_PAGE_URL ? requireUrl(env, 'APPROVAL_PAGE_URL') : `${config.issuer}/account/mcp/approvals`
  ).replace(/\/+$/, '');
  if (config.fileTransferEnabled && !config.artifactsEnabled) {
    throw new Error('MCP_FILE_TRANSFER_ENABLED needs ARTIFACTS_ENABLED=true');
  }
  const ownerSubject = parseOwnerSubject(env.GATEWAY_OWNER_SUBJECT);
  if (ownerSubject !== undefined) config.ownerSubject = ownerSubject;
  const verificationTokens = parseVerificationTokens(env.GATEWAY_VERIFICATION_TOKENS);
  if (verificationTokens !== undefined) config.gatewayVerificationTokens = verificationTokens;
  if (config.mcpEventsEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error('MCP_EVENTS_ENABLED needs the gateway module: add gateway to MODULES or unset MCP_EVENTS_ENABLED');
  }
  if (config.gatewayWorkflowsEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error(
      'GATEWAY_WORKFLOWS_ENABLED needs the gateway module: add gateway to MODULES or unset GATEWAY_WORKFLOWS_ENABLED',
    );
  }
  if (config.gatewayFunctionsEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error(
      'GATEWAY_FUNCTIONS_ENABLED needs the gateway module: add gateway to MODULES or unset GATEWAY_FUNCTIONS_ENABLED',
    );
  }
  if (config.gatewayMonitoringEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error(
      'GATEWAY_MONITORING_ENABLED needs the gateway module: add gateway to MODULES or unset GATEWAY_MONITORING_ENABLED',
    );
  }
  if (config.apiVaultEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error('API_VAULT_ENABLED needs the gateway module: add gateway to MODULES or unset API_VAULT_ENABLED');
  }
  if (config.apiVaultSharingEnabled && !config.apiVaultEnabled) {
    throw new Error(
      'API_VAULT_SHARING_ENABLED needs API_VAULT_ENABLED: set API_VAULT_ENABLED=true or unset API_VAULT_SHARING_ENABLED',
    );
  }
  if (config.apiVaultProtocols.length > 0 && !config.apiVaultEnabled) {
    throw new Error(
      'API_VAULT_PROTOCOLS needs API_VAULT_ENABLED: set API_VAULT_ENABLED=true or unset API_VAULT_PROTOCOLS',
    );
  }
  if (config.apiVaultDeviceEnabled && !config.apiVaultEnabled) {
    throw new Error(
      'API_VAULT_DEVICE_ENABLED needs API_VAULT_ENABLED: set API_VAULT_ENABLED=true or unset API_VAULT_DEVICE_ENABLED',
    );
  }
  if (config.apiVaultSyncEnabled && !config.apiVaultEnabled) {
    throw new Error(
      'API_VAULT_SYNC_ENABLED needs API_VAULT_ENABLED: set API_VAULT_ENABLED=true or unset API_VAULT_SYNC_ENABLED',
    );
  }
  if (config.apiVaultDeviceEnabled) {
    const seed = env.API_VAULT_DEVICE_GRANT_KEY?.trim() ?? '';
    // The message never echoes the value: it is a signing secret.
    if (!canonicalSeed(seed)) {
      throw new Error(
        'API_VAULT_DEVICE_ENABLED needs API_VAULT_DEVICE_GRANT_KEY: 32 random bytes as unpadded base64url (43 characters)',
      );
    }
    config.apiVaultDeviceGrantKey = seed;
  }
  if (config.gatewayCodeModeEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error(
      'GATEWAY_CODE_MODE_ENABLED needs the gateway module: add gateway to MODULES or unset GATEWAY_CODE_MODE_ENABLED',
    );
  }
  if (config.gatewayResponseCacheEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error(
      'GATEWAY_RESPONSE_CACHE_ENABLED needs the gateway module: add gateway to MODULES or unset GATEWAY_RESPONSE_CACHE_ENABLED',
    );
  }
  if (config.observabilityEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error(
      'OBSERVABILITY_ENABLED needs the gateway module: add gateway to MODULES or unset OBSERVABILITY_ENABLED',
    );
  }
  if (config.mcpAppsEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error('MCP_APPS_ENABLED needs the gateway module: add gateway to MODULES or unset MCP_APPS_ENABLED');
  }
  if (config.mcpAppsFederationEnabled && !config.mcpAppsEnabled) {
    throw new Error(
      'MCP_APPS_FEDERATION_ENABLED needs MCP_APPS_ENABLED=true (and the gateway module): set both or unset MCP_APPS_FEDERATION_ENABLED',
    );
  }
  if (config.mcpAppsFederationClients.length > 0 && !config.mcpAppsFederationEnabled) {
    throw new Error('MCP_APPS_FEDERATION_CLIENTS needs MCP_APPS_FEDERATION_ENABLED=true');
  }
  if (config.decisionRerankEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error(
      'DECISION_RERANK_ENABLED needs the gateway module: add gateway to MODULES or unset DECISION_RERANK_ENABLED',
    );
  }
  if (config.subscriptionsEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error(
      'SUBSCRIPTIONS_ENABLED needs the gateway module: add gateway to MODULES or unset SUBSCRIPTIONS_ENABLED',
    );
  }
  if (config.subscriptionsOpenCodeGoGatewayEnabled && !config.subscriptionsEnabled) {
    throw new Error(
      'SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED needs SUBSCRIPTIONS_ENABLED=true: set it or unset SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED',
    );
  }
  if (config.subscriptionSchedulingEnabled && !config.subscriptionsEnabled) {
    throw new Error(
      'SUBSCRIPTION_SCHEDULING_ENABLED needs SUBSCRIPTIONS_ENABLED=true: set both or unset SUBSCRIPTION_SCHEDULING_ENABLED',
    );
  }
  if (config.consoleEnabled && !config.enabledModules.includes('gateway')) {
    throw new Error('CONSOLE_ENABLED needs the gateway module: add gateway to MODULES or unset CONSOLE_ENABLED');
  }
  if (config.consoleEnabled && !env.DATA_ENCRYPTION_KEYS) {
    throw new Error('CONSOLE_ENABLED needs DATA_ENCRYPTION_KEYS, which seal the browser session');
  }
  if (env.CONSOLE_OAUTH_CLIENT_ID !== undefined && env.CONSOLE_OAUTH_CLIENT_ID !== '') {
    const clientId = env.CONSOLE_OAUTH_CLIENT_ID.trim();
    if (!/^[\x21-\x7e]{1,255}$/.test(clientId)) {
      throw new Error('CONSOLE_OAUTH_CLIENT_ID must be 1 to 255 printable characters without spaces');
    }
    if (!config.consoleEnabled) throw new Error('CONSOLE_OAUTH_CLIENT_ID needs CONSOLE_ENABLED=true');
    config.consoleOAuthClientId = clientId;
  }
  // Deciding consent and device pairings is pinned to the console's client, so a token from any
  // other client (a device's, an agent's) can never approve a subscription decision.
  if (config.subscriptionsEnabled && !config.consoleOAuthClientId) {
    throw new Error(
      'SUBSCRIPTIONS_ENABLED needs CONSOLE_OAUTH_CLIENT_ID, the only client that may decide subscription consent and device pairings: set CONSOLE_OAUTH_CLIENT_ID (with CONSOLE_ENABLED=true) or unset SUBSCRIPTIONS_ENABLED',
    );
  }
  if (parseBoolean(env, 'SWARM_G2_LIMITS_ENABLED')) {
    if (
      !config.swarmEnabled ||
      config.environment !== 'staging' ||
      config.resourceUrl !== 'https://staging.mcp.agentkit.best/mcp' ||
      config.issuer !== 'https://staging.agentkit.best'
    ) {
      throw new Error('SWARM_G2_LIMITS_ENABLED needs Swarm on the staging gateway and staging issuer');
    }
    config.swarmG2LimitsEnabled = true;
  }
  if (config.swarmEnabled) applySwarm(config, env);
  else if (config.swarmGitHubEnabled) throw new Error('SWARM_GITHUB_ENABLED needs SWARM_ENABLED=true');
  if (config.swarmSkillsEnabled && !config.swarmEnabled) {
    throw new Error('SWARM_SKILLS_ENABLED needs SWARM_ENABLED=true');
  }
  if (config.swarmToolsEnabled && !config.swarmEnabled) {
    throw new Error('SWARM_TOOLS_ENABLED needs SWARM_ENABLED=true');
  }
  if (config.swarmToolsExtended && !config.swarmToolsEnabled) {
    throw new Error('SWARM_TOOLS_EXTENDED_ENABLED needs SWARM_TOOLS_ENABLED=true');
  }
  if (config.swarmCiFixEnabled && !config.swarmGitHubEnabled) {
    throw new Error('SWARM_CI_FIX_ENABLED needs SWARM_GITHUB_ENABLED=true');
  }
  if (config.swarmGitHubTriggersEnabled && !config.swarmGitHubEnabled) {
    throw new Error('SWARM_GITHUB_TRIGGERS_ENABLED needs SWARM_GITHUB_ENABLED=true');
  }
  // An installation can lose access even when issues cannot start work.
  const webhook = env.SWARM_GITHUB_WEBHOOK_SECRET;
  if (config.swarmGitHubEnabled && (webhook || config.swarmGitHubTriggersEnabled)) {
    if (!webhook || webhook.length < 32) {
      throw new Error('SWARM_GITHUB_WEBHOOK_SECRET needs at least 32 characters and is required for GitHub triggers');
    }
    Object.defineProperty(config, 'swarmGitHubWebhookSecret', { value: webhook, enumerable: false });
  }
  if (config.upstreamAllowPrivateNetworks && !isLoopback(resourceHost)) {
    throw new Error('UPSTREAM_ALLOW_PRIVATE_NETWORKS is only allowed when MCP_RESOURCE_URL is a loopback address');
  }
  if (env.OAUTH_JWKS_URL) config.jwksUrl = requireUrl(env, 'OAUTH_JWKS_URL');
  if (env.APP_COMMIT) config.commit = env.APP_COMMIT;
  if (env.DATA_ENCRYPTION_KEYS) {
    const keyId = checkKeyring(env.DATA_ENCRYPTION_KEYS, env.DATA_ENCRYPTION_KEY_ID);
    Object.defineProperty(config, 'dataEncryptionKeys', { value: env.DATA_ENCRYPTION_KEYS, enumerable: false });
    if (keyId) config.dataEncryptionKeyId = keyId;
  } else if (env.DATA_ENCRYPTION_KEY_ID) {
    throw new Error('DATA_ENCRYPTION_KEY_ID is set but DATA_ENCRYPTION_KEYS is missing');
  }
  const skillx = parseSkillx(env);
  if (skillx) config.skillx = skillx;
  if (parseBoolean(env, 'SKILL_LIBRARY_ENABLED')) {
    if (!config.enabledModules.includes('gateway')) {
      throw new Error('SKILL_LIBRARY_ENABLED needs the gateway module: add gateway to MODULES or unset it');
    }
    config.skillLibrary = { baseUrl: skillxBaseUrl(env) };
  }
  const refreshLimit = parseScheduledRefreshLimit(env.SCHEDULED_REFRESH_LIMIT);
  if (refreshLimit !== undefined) config.scheduledRefreshLimit = refreshLimit;
  const runBudget = parseScheduledRunBudget(env.SCHEDULED_RUN_BUDGET);
  if (runBudget !== undefined) config.scheduledRunBudget = runBudget;
  parseLocalDiagnostics(env, config);
  const rateCard = parseUsageRateCard(env.USAGE_RATE_CARD);
  if (rateCard) config.usageRateCard = rateCard;
  const telemetryNotices: string[] = [];
  const otlp = parseOtlp(env, telemetryNotices);
  if (otlp) config.otlp = otlp;
  if (telemetryNotices.length > 0) config.telemetryNotices = telemetryNotices;
  const gatewayClient = parseGatewayClient(env);
  if (gatewayClient) config.gatewayClient = gatewayClient;
  if (parseBoolean(env, 'KIT_SKILLS_ENABLED')) {
    if (!config.skillLibrary) throw new Error('KIT_SKILLS_ENABLED needs SKILL_LIBRARY_ENABLED');
    if (!config.gatewayClient) {
      throw new Error(
        'KIT_SKILLS_ENABLED needs AGENTKIT_MCP_GATEWAY_CLIENT_ID and the AGENTKIT_MCP_GATEWAY_CLIENT_SECRET secret',
      );
    }
    config.kitSkills = { channels: parseKitChannels(env.KIT_SKILLS_CHANNELS) };
  }
  const ema = parseEma(env, config);
  if (ema) config.ema = ema;
  const operators = parseOperatorSubjects(env, config);
  if (operators) config.observabilityOperatorSubjects = operators;
  const previewDomain = parsePreviewDomain(env, config);
  if (previewDomain) config.swarmPreviewDomain = previewDomain;
  // Last, so every refusal below reads what was actually parsed.
  const signin = parseSignin(env, config.resourceUrl);
  if (signin) {
    applySignin(config, signin);
    // Held calls are decided on the gateway's own page: a community account has no AgentKit page.
    if (!env.APPROVAL_PAGE_URL) config.approvalPageUrl = `${signin.issuer}/approvals`;
  }
  return config;
}

/**
 * A preview shows whatever an agent wrote, so its domain must share no cookies and no origin rules with
 * anything of this gateway: not the same name, not above or below it, and not under the same last two
 * labels.
 */
function parsePreviewDomain(env: Record<string, string | undefined>, config: GatewayConfig): string | undefined {
  const domain = env.SWARM_PREVIEW_DOMAIN?.trim().toLowerCase();
  if (!domain) return undefined;
  if (!config.swarmEnabled) throw new Error('SWARM_PREVIEW_DOMAIN needs SWARM_ENABLED=true');
  if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain) || domain.length > 200) {
    throw new Error('SWARM_PREVIEW_DOMAIN must be a domain name such as previews.example, without scheme or port');
  }
  const ours = [
    config.resourceUrl,
    config.issuer,
    config.ema?.issuer,
    config.accountApiUrl,
    config.contributorApiUrl,
    config.approvalPageUrl,
  ].flatMap((url) => (url ? [new URL(url).hostname] : []));
  const site = (host: string) => host.split('.').slice(-2).join('.');
  if ([...ours, ...config.allowedHosts].some((host) => site(host.toLowerCase()) === site(domain))) {
    throw new Error(
      'SWARM_PREVIEW_DOMAIN must be a separate domain: it shares its last two labels with an address of this gateway or its sign-in server',
    );
  }
  return domain;
}

/** Most `OBSERVABILITY_OPERATOR_SUBJECTS` entries. */
export const MAX_OBSERVABILITY_OPERATOR_SUBJECTS = 20;

/**
 * The operators of the instance diagnostics view: off unless `OBSERVABILITY_OPERATOR_SUBJECTS` names
 * at least one subject, and then it needs `OBSERVABILITY_ENABLED`, so a half-configured instance
 * fails at startup. Errors name the setting and entry positions, never values.
 */
function parseOperatorSubjects(env: Record<string, string | undefined>, config: GatewayConfig): string[] | undefined {
  const subjects = [...new Set(csv(env.OBSERVABILITY_OPERATOR_SUBJECTS))];
  if (subjects.length === 0) return undefined;
  if (!config.observabilityEnabled) {
    throw new Error('OBSERVABILITY_OPERATOR_SUBJECTS is set but OBSERVABILITY_ENABLED is not true');
  }
  if (config.authMode === 'disabled') {
    throw new Error('OBSERVABILITY_OPERATOR_SUBJECTS cannot be combined with AUTH_MODE=disabled');
  }
  if (subjects.length > MAX_OBSERVABILITY_OPERATOR_SUBJECTS) {
    throw new Error(`OBSERVABILITY_OPERATOR_SUBJECTS allows at most ${MAX_OBSERVABILITY_OPERATOR_SUBJECTS} entries`);
  }
  for (const [position, subject] of subjects.entries()) {
    if (!EMA_ADMIN_SUBJECT.test(subject)) {
      throw new Error(
        `OBSERVABILITY_OPERATOR_SUBJECTS entry ${position + 1} must be one subject id without whitespace`,
      );
    }
  }
  return subjects;
}

/**
 * An AgentKit subject in `EMA_ADMIN_SUBJECTS` or `OBSERVABILITY_OPERATOR_SUBJECTS`: one id without
 * whitespace, control characters or commas.
 */
const EMA_ADMIN_SUBJECT = /^[^\s\p{Cc},]{1,128}$/u;
/** Most `EMA_ADMIN_SUBJECTS` entries. */
export const MAX_EMA_ADMIN_SUBJECTS = 20;

/**
 * Enterprise-Managed Authorization: off unless `EMA_ENABLED` is true, and then it needs the gateway
 * module (which owns storage, policy and audit), real token checks and at least one admin subject.
 * Settings given while the mode is off are refused, so a half-configured instance fails at startup.
 * Errors name settings and entry positions, never values.
 */
function parseEma(env: Record<string, string | undefined>, config: GatewayConfig): EmaConfig | undefined {
  const enabled = parseBoolean(env, 'EMA_ENABLED');
  const rawIssuer = env.EMA_ISSUER?.trim();
  const admins = [...new Set(csv(env.EMA_ADMIN_SUBJECTS))];
  if (!enabled) {
    if (rawIssuer) throw new Error('EMA_ISSUER is set but EMA_ENABLED is not true');
    if (admins.length > 0) throw new Error('EMA_ADMIN_SUBJECTS is set but EMA_ENABLED is not true');
    return undefined;
  }
  if (!config.enabledModules.includes('gateway')) {
    throw new Error('EMA_ENABLED=true needs the gateway module: add gateway to MODULES');
  }
  if (config.authMode === 'disabled') throw new Error('EMA_ENABLED=true cannot be combined with AUTH_MODE=disabled');
  if (admins.length === 0) {
    throw new Error('EMA_ENABLED=true needs EMA_ADMIN_SUBJECTS: the AgentKit user ids allowed to manage organizations');
  }
  if (admins.length > MAX_EMA_ADMIN_SUBJECTS) {
    throw new Error(`EMA_ADMIN_SUBJECTS allows at most ${MAX_EMA_ADMIN_SUBJECTS} entries`);
  }
  for (const [position, subject] of admins.entries()) {
    if (!EMA_ADMIN_SUBJECT.test(subject)) {
      throw new Error(`EMA_ADMIN_SUBJECTS entry ${position + 1} must be one subject id without whitespace`);
    }
  }
  const origin = new URL(config.resourceUrl).origin;
  const issuer = rawIssuer ? requireUrl({ EMA_ISSUER: rawIssuer }, 'EMA_ISSUER') : `${origin}/ema`;
  if (new URL(issuer).origin !== origin) {
    throw new Error('EMA_ISSUER must be on the same origin as MCP_RESOURCE_URL, which serves its token endpoint');
  }
  if (issuer === config.issuer) throw new Error('EMA_ISSUER must differ from OAUTH_ISSUER');
  return { issuer, adminSubjects: admins };
}

/**
 * SkillX settings. The SkillX entitlement token would be shared by every caller of the instance, so
 * it is refused until per-caller entitlement leases exist; without it SkillX serves only public
 * packages. Packages must be exact version and digest pins so a publisher cannot change what every
 * caller receives without an operator updating the pin. Errors never echo the token.
 */
function parseSkillx(env: Record<string, string | undefined>): SkillxConfig | undefined {
  if (env.SKILLX_TOKEN) {
    throw new Error(
      'SKILLX_TOKEN is not supported: one SkillX token would be shared by every caller, so only public SkillX packages can be served. Remove the secret.',
    );
  }
  const refs = [...new Set(csv(env.SKILLX_PACKAGES))];
  if (refs.length === 0) {
    if (env.SKILLX_BASE_URL && !parseBoolean(env, 'SKILL_LIBRARY_ENABLED')) {
      throw new Error('SKILLX_BASE_URL is set but neither SKILLX_PACKAGES nor SKILL_LIBRARY_ENABLED uses it');
    }
    return undefined;
  }
  const baseUrl = skillxBaseUrl(env);
  const identities = new Set<string>();
  for (const [position, ref] of refs.entries()) {
    // Errors name an entry by its 1-based position, never its value, so startup logs can carry them.
    const label = `SKILLX_PACKAGES entry ${position + 1}`;
    let identity: string;
    try {
      const parsed = parsePackageRef(ref);
      identity = parsed.identity;
      checkPublisher(identity, 'skillx');
      checkReservedAlias(identity);
      if (!parsed.version || !isValidVersion(parsed.version) || !parsed.digest) {
        throw new Error('needs an exact version and digest: @publisher/slug@<version>@sha256:<releaseDigest>');
      }
    } catch (error) {
      const reason = error instanceof SkillxError ? error.code : error instanceof Error ? error.message : 'unknown';
      throw new Error(`${label} is invalid: ${reason}`);
    }
    if (identities.has(identity)) throw new Error(`${label} pins a package more than once`);
    identities.add(identity);
  }
  return { baseUrl, packages: refs };
}

/**
 * Community sign-in serves self-hosted gateways. Features that exchange tokens at, or depend on, the
 * AgentKit authorization server are refused beside it, so a community token can never be forwarded
 * there. The console signs in through it with the reserved public client.
 */
function applySignin(config: GatewayConfig, signin: SigninConfig): void {
  const refuse = (reason: string) => {
    throw new Error(`Community sign-in (SIGNIN_*_CLIENT_ID) ${reason}`);
  };
  if (config.authMode === 'disabled') refuse('cannot be combined with AUTH_MODE=disabled');
  if (config.gatewayClient) refuse('cannot be combined with AGENTKIT_MCP_GATEWAY_CLIENT_ID');
  if (config.ema) refuse('cannot be combined with EMA_ENABLED');
  if (config.swarmEnabled) refuse('cannot be combined with SWARM_ENABLED');
  if (config.subscriptionsEnabled) refuse('cannot be combined with SUBSCRIPTIONS_ENABLED');
  const agentkitOnly = ['account', 'contributor', 'build_with_ak'].find((id) => config.enabledModules.includes(id));
  if (agentkitOnly) refuse(`cannot be combined with the ${agentkitOnly} module`);
  if (!config.enabledModules.includes('gateway')) refuse('needs the gateway module: add gateway to MODULES');
  if (!config.consoleEnabled || !config.dataEncryptionKeys) {
    refuse('needs CONSOLE_ENABLED=true and DATA_ENCRYPTION_KEYS, so servers can be added and managed');
  }
  if (config.consoleOAuthClientId) refuse('provides the console sign-in: unset CONSOLE_OAUTH_CLIENT_ID');
  config.signin = signin;
}

/**
 * The token-exchange client: both variables or neither. The secret must be at least
 * {@link MIN_GATEWAY_CLIENT_SECRET_LENGTH} characters without whitespace. Errors never echo a value.
 */
function parseGatewayClient(env: Record<string, string | undefined>): GatewayClientConfig | undefined {
  const clientId = env.AGENTKIT_MCP_GATEWAY_CLIENT_ID?.trim();
  const secret = env.AGENTKIT_MCP_GATEWAY_CLIENT_SECRET;
  if (!clientId && !secret) return undefined;
  if (!clientId)
    throw new Error('AGENTKIT_MCP_GATEWAY_CLIENT_SECRET is set but AGENTKIT_MCP_GATEWAY_CLIENT_ID is missing');
  if (!secret)
    throw new Error('AGENTKIT_MCP_GATEWAY_CLIENT_ID is set but AGENTKIT_MCP_GATEWAY_CLIENT_SECRET is missing');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(clientId)) {
    throw new Error('AGENTKIT_MCP_GATEWAY_CLIENT_ID must be 1 to 128 letters, digits, ".", "_", ":" or "-"');
  }
  if (secret.length < MIN_GATEWAY_CLIENT_SECRET_LENGTH || secret.length > 512 || /\s/.test(secret)) {
    throw new Error(
      `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET must be ${MIN_GATEWAY_CLIENT_SECRET_LENGTH} to 512 characters without whitespace`,
    );
  }
  const client = { clientId } as GatewayClientConfig;
  Object.defineProperty(client, 'clientSecret', { value: secret, enumerable: false });
  return client;
}

/**
 * Shape checks on the keyring JSON; key material is imported (and its length checked) by
 * `parseKeyring` when the gateway module starts. Errors never echo the value.
 */
function checkKeyring(raw: string, keyId: string | undefined): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('DATA_ENCRYPTION_KEYS must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
    throw new Error('DATA_ENCRYPTION_KEYS must be a non-empty JSON object of keyId to base64 key');
  }
  const ids = Object.keys(parsed);
  if (keyId !== undefined && !ids.includes(keyId))
    throw new Error('DATA_ENCRYPTION_KEY_ID is not in DATA_ENCRYPTION_KEYS');
  if (keyId === undefined && ids.length > 1) {
    throw new Error('DATA_ENCRYPTION_KEY_ID is required when DATA_ENCRYPTION_KEYS holds several keys');
  }
  return keyId;
}

const OTLP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const OTLP_HEADER_VALUE = /^[\t\x20-\x7e]*$/;
/** Headers the exporter or the HTTP stack owns. */
const OTLP_RESERVED_HEADERS = new Set(['host', 'content-type', 'content-length', 'connection', 'transfer-encoding']);
const MAX_OTLP_HEADERS = 16;
/** A decimal from 0 to 1 inclusive: `0`, `1`, `0.25`, `1.0`. */
const SAMPLE_RATIO = /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/;
const MAX_OTLP_HEADER_BYTES = 8192;

type SignalExporterName = 'OTEL_TRACES_EXPORTER' | 'OTEL_METRICS_EXPORTER' | 'OTEL_LOGS_EXPORTER';

/**
 * One `OTEL_*_EXPORTER` switch, read as the OpenTelemetry environment specification says: a
 * comma-separated list, `otlp` when it names `otlp`, `none` otherwise, and `fallback` when unset.
 * Exporters this gateway does not have (`console`, `prometheus`, ...) are ignored with a notice
 * rather than failing startup, since a host may set these variables for other software.
 */
function signalExporter(
  env: Record<string, string | undefined>,
  name: SignalExporterName,
  fallback: 'otlp' | 'none',
  notices: string[],
): 'otlp' | 'none' {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const entries = raw
    .toLowerCase()
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const unsupported = entries.some((entry) => entry !== 'otlp' && entry !== 'none');
  const value = entries.includes('otlp') ? 'otlp' : 'none';
  if (unsupported) {
    notices.push(
      value === 'otlp'
        ? `${name} lists exporters this gateway does not support; only otlp is used.`
        : `${name} names no exporter this gateway supports (otlp or none), so that signal is not exported.`,
    );
  }
  return value;
}

/**
 * OTLP export settings. The endpoint is the OTLP/HTTP base URL (`/v1/traces` is appended, as
 * the OpenTelemetry exporter specification says); it must use https unless it is loopback and must
 * not carry credentials, a query or a fragment, which would end up in logs. Headers use the
 * specification's `key=value,key2=value2` form with percent-encoded values. Errors name the entry
 * position, never a value.
 */
function parseOtlp(env: Record<string, string | undefined>, notices: string[]): OtlpConfig | undefined {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const rawHeaders = env.OTEL_EXPORTER_OTLP_HEADERS?.trim();
  const rawRatio = env.OTEL_UNAUTHENTICATED_SAMPLE_RATIO?.trim();
  const allowPrivateNetworks = parseBoolean(env, 'OTEL_EXPORTER_OTLP_ALLOW_PRIVATE_NETWORKS');
  // Each signal is switched on its own; only the operator's environment chooses them, and the
  // destination, so no request, tool or agent can point telemetry anywhere.
  const tracesExporter = signalExporter(env, 'OTEL_TRACES_EXPORTER', endpoint ? 'otlp' : 'none', notices);
  const metricsExporter = signalExporter(env, 'OTEL_METRICS_EXPORTER', 'none', notices);
  const logsExporter = signalExporter(env, 'OTEL_LOGS_EXPORTER', 'none', notices);
  if (!endpoint) {
    if (rawHeaders) throw new Error('OTEL_EXPORTER_OTLP_HEADERS is set but OTEL_EXPORTER_OTLP_ENDPOINT is empty');
    if (rawRatio) throw new Error('OTEL_UNAUTHENTICATED_SAMPLE_RATIO is set but OTEL_EXPORTER_OTLP_ENDPOINT is empty');
    for (const [name, value] of [
      ['OTEL_TRACES_EXPORTER', tracesExporter],
      ['OTEL_METRICS_EXPORTER', metricsExporter],
      ['OTEL_LOGS_EXPORTER', logsExporter],
    ] as const) {
      // Per-signal endpoints (`OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT`) are not read.
      if (value === 'otlp') {
        notices.push(`${name}=otlp is ignored: OTEL_EXPORTER_OTLP_ENDPOINT is empty, so nothing is exported.`);
      }
    }
    return undefined;
  }
  if (rawRatio && !SAMPLE_RATIO.test(rawRatio)) {
    throw new Error('OTEL_UNAUTHENTICATED_SAMPLE_RATIO must be a decimal from 0 to 1, for example 0.01');
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('OTEL_EXPORTER_OTLP_ENDPOINT must be an absolute URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new Error('OTEL_EXPORTER_OTLP_ENDPOINT must use https (http only on loopback)');
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error(
      'OTEL_EXPORTER_OTLP_ENDPOINT must not carry credentials, query or fragment; put keys in OTEL_EXPORTER_OTLP_HEADERS',
    );
  }
  const headers: Record<string, string> = {};
  let bytes = 0;
  for (const [position, entry] of csv(rawHeaders).entries()) {
    const label = `OTEL_EXPORTER_OTLP_HEADERS entry ${position + 1}`;
    const equals = entry.indexOf('=');
    const name = equals > 0 ? entry.slice(0, equals).trim() : '';
    let value: string;
    try {
      value = decodeURIComponent(entry.slice(equals + 1).trim());
    } catch {
      throw new Error(`${label} has an invalid percent-encoded value`);
    }
    if (!OTLP_HEADER_NAME.test(name)) throw new Error(`${label} must be name=value with a valid header name`);
    if (value === '' || !OTLP_HEADER_VALUE.test(value)) throw new Error(`${label} needs a non-empty printable value`);
    if (OTLP_RESERVED_HEADERS.has(name.toLowerCase())) throw new Error(`${label} sets a header the exporter owns`);
    if (Object.keys(headers).some((existing) => existing.toLowerCase() === name.toLowerCase())) {
      throw new Error(`${label} repeats a header`);
    }
    headers[name] = value;
    bytes += name.length + value.length;
  }
  if (Object.keys(headers).length > MAX_OTLP_HEADERS || bytes > MAX_OTLP_HEADER_BYTES) {
    throw new Error(
      `OTEL_EXPORTER_OTLP_HEADERS allows at most ${MAX_OTLP_HEADERS} headers and ${MAX_OTLP_HEADER_BYTES} bytes`,
    );
  }
  const base = url.href.replace(/\/+$/, '');
  // Every signal off: nothing is exported, as with no endpoint at all.
  if (tracesExporter === 'none' && metricsExporter === 'none' && logsExporter === 'none') return undefined;
  const otlp = {
    ...(tracesExporter === 'otlp' ? { tracesUrl: `${base}/v1/traces` } : {}),
    unauthenticatedSampleRatio: rawRatio ? Number(rawRatio) : 0,
    ...(metricsExporter === 'otlp' ? { metricsUrl: `${base}/v1/metrics` } : {}),
    ...(logsExporter === 'otlp' ? { logsUrl: `${base}/v1/logs` } : {}),
    ...(allowPrivateNetworks ? { allowPrivateNetworks: true } : {}),
  } as OtlpConfig;
  Object.defineProperty(otlp, 'headers', { value: Object.freeze(headers), enumerable: false });
  return otlp;
}

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Non-fatal configuration risks an adapter reports once at startup (stderr on Node, the Worker log
 * when the app is built). Messages name settings only, never a configured value.
 */
export function configWarnings(config: GatewayConfig): string[] {
  const warnings: string[] = [...(config.telemetryNotices ?? [])];
  const collector = config.otlp ? otlpUrl(config.otlp) : undefined;
  if (collector !== undefined && !isPermittedCollector(collector, config)) {
    warnings.push(
      'OTEL_EXPORTER_OTLP_ENDPOINT names a destination the egress guard refuses (a private, link-local or reserved ' +
        'address, or this gateway itself), so every export will be dropped. Use a public https collector or one on ' +
        'loopback; for a collector on a private network or a cluster-internal name, set ' +
        'OTEL_EXPORTER_OTLP_ALLOW_PRIVATE_NETWORKS=true (it never widens upstream access). Link-local, metadata ' +
        "and this gateway's own names stay refused.",
    );
  }
  if (config.ownerSubject === undefined) return warnings;
  if (!LOWERCASE_UUID.test(config.ownerSubject) && !(config.signin && isCommunitySubject(config.ownerSubject))) {
    warnings.push(
      'GATEWAY_OWNER_SUBJECT does not look like an AgentKit user id (a lowercase UUID); every token whose ' +
        'owner differs will be refused. Use the `sub` of your own access token (server_info shows it as principal.subject).',
    );
  }
  if (config.authMode === 'disabled') {
    warnings.push(
      'GATEWAY_OWNER_SUBJECT has no effect with AUTH_MODE=disabled; use AUTH_MODE=required to pin this instance.',
    );
  }
  return warnings;
}

/** One URL of an export configuration; every signal shares the endpoint's host. */
export function otlpUrl(otlp: OtlpConfig): string | undefined {
  return otlp.tracesUrl ?? otlp.metricsUrl ?? otlp.logsUrl;
}

/** Whether the egress guard lets exports reach `url` under this instance's collector policy. */
function isPermittedCollector(url: string, config: GatewayConfig): boolean {
  try {
    assertPublicUrl(url, collectorPolicyOf(config));
    return true;
  } catch {
    return false;
  }
}

/**
 * The egress policy for this instance's outbound requests (upstreams, the telemetry collector): the
 * default deny list plus every name this instance answers to, and private networks only with the
 * development opt-in. Callers add a DNS resolver where they check names (upstreams); collector
 * requests do not, because the destination is operator configuration and the Node adapter pins every
 * connection to an address the policy allows.
 */
export function egressPolicyOf(config: GatewayConfig): DestinationPolicy {
  const ownHosts = [new URL(config.resourceUrl).hostname, ...config.allowedHosts.filter((host) => !isLoopback(host))];
  return {
    allowPrivateNetworks: config.upstreamAllowPrivateNetworks,
    deniedHostSuffixes: [...new Set([...DEFAULT_DENIED_HOST_SUFFIXES, ...ownHosts])],
  };
}

/**
 * The egress policy OTLP exports run under: {@link egressPolicyOf}, except that private networks are
 * allowed for the collector when the operator configured it on a loopback host
 * (`http://127.0.0.1:4318`, a local agent or sidecar, which the endpoint rules already accept) or set
 * `OTEL_EXPORTER_OTLP_ALLOW_PRIVATE_NETWORKS=true` (an in-cluster collector). The endpoint is operator
 * configuration only, so this reaches that one collector and nothing a request names, and it never
 * changes the upstream policy; link-local, metadata, reserved and denied destinations stay refused.
 */
export function collectorPolicyOf(config: GatewayConfig): DestinationPolicy {
  const policy = egressPolicyOf(config);
  const { otlp } = config;
  const url = otlp ? otlpUrl(otlp) : undefined;
  if (url === undefined) return policy;
  return otlp?.allowPrivateNetworks === true || isLoopback(new URL(url).hostname)
    ? { ...policy, allowPrivateNetworks: true }
    : policy;
}

/** One subject compared exactly with a token's owner; unset or blank means no pin. */
function parseOwnerSubject(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (value === undefined || value === '') return undefined;
  if (/[\s\p{Cc}]/u.test(value)) {
    throw new Error('GATEWAY_OWNER_SUBJECT must be a single subject id without whitespace or control characters');
  }
  return value;
}

/** Where the AgentKit authorization server fetches a self-hosted gateway's verification proof. */
export const GATEWAY_PROOF_PATH = '/.well-known/agentkit-mcp-gateway';
/** The authorization server reads at most this many bytes of the proof. */
export const GATEWAY_PROOF_MAX_BYTES = 4096;
const VERIFICATION_TOKEN = /^akgw_[A-Za-z0-9_-]{16,256}$/;

/** `GATEWAY_VERIFICATION_TOKENS`: comma- or whitespace-separated `akgw_` tokens; unset or blank means none. */
function parseVerificationTokens(raw: string | undefined): string[] | undefined {
  const tokens = [...new Set((raw ?? '').split(/[\s,]+/).filter((token) => token !== ''))];
  if (tokens.length === 0) return undefined;
  if (!tokens.every((token) => VERIFICATION_TOKEN.test(token))) {
    // Never echo the value: name the expected shape instead.
    throw new Error('GATEWAY_VERIFICATION_TOKENS must list akgw_ tokens exactly as the registration API returned them');
  }
  if (new TextEncoder().encode(proofBody(tokens)).length > GATEWAY_PROOF_MAX_BYTES) {
    throw new Error(`GATEWAY_VERIFICATION_TOKENS must fit in ${GATEWAY_PROOF_MAX_BYTES} bytes, one token per line`);
  }
  return tokens;
}

/** The proof document: one token per line. */
export function proofBody(tokens: readonly string[]): string {
  return `${tokens.join('\n')}\n`;
}

const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * `ARTIFACTS_TRANSFER_HOSTS`: DNS names, each optionally prefixed with `*.` for every name under it.
 * IP literals, ports and schemes are refused, so the allowlist always names hosts the SSRF guard
 * resolves and checks. Errors name the entry position, never its value.
 */
/** Most entries in `MCP_APPS_FEDERATION_CLIENTS`. */
export const MAX_APPS_FEDERATION_CLIENTS = 32;

/** `MCP_APPS_FEDERATION_CLIENTS`: distinct OAuth client ids, each 1 to 255 printable characters. */
function parseFederationClients(raw: string | undefined): string[] {
  const clients = [...new Set(csv(raw))];
  if (clients.length > MAX_APPS_FEDERATION_CLIENTS) {
    throw new Error(`MCP_APPS_FEDERATION_CLIENTS accepts at most ${MAX_APPS_FEDERATION_CLIENTS} client ids`);
  }
  for (const client of clients) {
    if (!/^[\x21-\x7e]{1,255}$/.test(client)) {
      throw new Error('MCP_APPS_FEDERATION_CLIENTS entries must be 1 to 255 printable characters without spaces');
    }
  }
  return clients;
}

function parseTransferHosts(raw: string | undefined): string[] {
  const entries = [...new Set(csv(raw).map((entry) => entry.toLowerCase()))];
  if (entries.length > MAX_ARTIFACT_TRANSFER_HOSTS) {
    throw new Error(`ARTIFACTS_TRANSFER_HOSTS allows at most ${MAX_ARTIFACT_TRANSFER_HOSTS} entries`);
  }
  for (const [position, entry] of entries.entries()) {
    const name = entry.startsWith('*.') ? entry.slice(2) : entry;
    const labels = name.split('.');
    const valid =
      name.length <= 253 &&
      labels.length >= 2 &&
      labels.every((label) => HOST_LABEL.test(label)) &&
      !/^[0-9]+$/.test(labels.at(-1) ?? '');
    if (!valid) {
      throw new Error(
        `ARTIFACTS_TRANSFER_HOSTS entry ${position + 1} must be a DNS name like files.example.com or *.example.com`,
      );
    }
  }
  return entries;
}

/** `free` or `paid`, case-insensitive; errors never echo the value. */
function parseScheduledRunBudget(raw: string | undefined): ScheduledRunBudgetPlan | undefined {
  const value = raw?.trim().toLowerCase();
  if (value === undefined || value === '') return undefined;
  if (!(SCHEDULED_RUN_BUDGET_PLANS as readonly string[]).includes(value)) {
    throw new Error(
      `SCHEDULED_RUN_BUDGET must be one of ${SCHEDULED_RUN_BUDGET_PLANS.join(', ')}: free for Workers Free (the default), paid for Workers Paid`,
    );
  }
  return value as ScheduledRunBudgetPlan;
}

/** A whole number from 1 to {@link MAX_SCHEDULED_REFRESH_LIMIT}; errors never echo the value. */
function parseScheduledRefreshLimit(raw: string | undefined): number | undefined {
  const value = raw?.trim();
  if (value === undefined || value === '') return undefined;
  const limit = /^[0-9]{1,4}$/.test(value) ? Number(value) : Number.NaN;
  if (!(limit >= 1 && limit <= MAX_SCHEDULED_REFRESH_LIMIT)) {
    throw new Error(`SCHEDULED_REFRESH_LIMIT must be a whole number from 1 to ${MAX_SCHEDULED_REFRESH_LIMIT}`);
  }
  return limit;
}

/** A whole number of days or items from `min` to `max`, or undefined when unset. */
function parseBoundedInteger(
  env: Record<string, string | undefined>,
  key: string,
  min: number,
  max: number,
  what: string,
): number | undefined {
  const value = env[key]?.trim();
  if (value === undefined || value === '') return undefined;
  const n = /^\d{1,6}$/.test(value) ? Number(value) : Number.NaN;
  if (!(n >= min && n <= max)) throw new Error(`${key} must be a whole number of ${what} from ${min} to ${max}`);
  return n;
}

/**
 * Retention and quotas of the security audit and local diagnostics. Each bound keeps storage within
 * what the purge and the trace writes already remove: the scheduled purge deletes by the retention
 * horizons it is given (the same statements, never more), and every trace write enforces the trace
 * retention and per-owner quota. Trace settings may only shorten or shrink the defaults.
 */
function parseLocalDiagnostics(env: Record<string, string | undefined>, config: GatewayConfig): void {
  const audit = parseBoundedInteger(
    env,
    'AUDIT_RETENTION_DAYS',
    MIN_AUDIT_RETENTION_DAYS,
    MAX_AUDIT_RETENTION_DAYS,
    'days',
  );
  if (audit !== undefined) config.auditRetentionDays = audit;
  const auditDays = audit ?? DEFAULT_AUDIT_RETENTION_DAYS;
  const diagnostic = parseBoundedInteger(env, 'DIAGNOSTIC_RETENTION_DAYS', 1, MAX_AUDIT_RETENTION_DAYS, 'days');
  if (diagnostic !== undefined) {
    if (diagnostic > auditDays) {
      throw new Error(
        `DIAGNOSTIC_RETENTION_DAYS must not exceed the audit retention (AUDIT_RETENTION_DAYS, ${auditDays} days)`,
      );
    }
    config.diagnosticRetentionDays = diagnostic;
  }
  const traceDays = parseBoundedInteger(env, 'LOCAL_TRACE_RETENTION_DAYS', 1, TRACE_RETENTION_DAYS, 'days');
  if (traceDays !== undefined) config.localTraceRetentionDays = traceDays;
  const historyDays = parseBoundedInteger(
    env,
    'API_VAULT_HISTORY_RETENTION_DAYS',
    MIN_API_HISTORY_RETENTION_DAYS,
    MAX_API_HISTORY_RETENTION_DAYS,
    'days',
  );
  if (historyDays !== undefined) config.apiVaultHistoryRetentionDays = historyDays;
  const traceQuota = parseBoundedInteger(env, 'LOCAL_TRACE_MAX_PER_OWNER', 1, MAX_TRACES_PER_OWNER, 'traces');
  if (traceQuota !== undefined) config.localTraceMaxPerOwner = traceQuota;
}

function parsePositiveInteger(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  max: number,
): number {
  const value = env[key]?.trim();
  if (value === undefined || value === '') return fallback;
  const n = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new Error(`${key} must be a whole number of bytes from 1 to ${max}`);
  }
  return n;
}

/** The SkillX registry origin (`SKILLX_BASE_URL`, default https://skillx.sh), validated. */
function skillxBaseUrl(env: Record<string, string | undefined>): string {
  try {
    return normalizeBaseUrl(env.SKILLX_BASE_URL || SKILLX_DEFAULT_BASE_URL).origin;
  } catch (error) {
    throw new Error(`SKILLX_BASE_URL is invalid: ${error instanceof SkillxError ? error.message : 'not a URL'}`);
  }
}

function parsePermissionPreset(env: Record<string, string | undefined>): PermissionPreset {
  const value = env.PERMISSION_PRESET?.trim().toLowerCase() || 'automatic';
  const preset = PERMISSION_PRESETS.find((known) => known === value);
  if (!preset) throw new Error(`PERMISSION_PRESET must be one of ${PERMISSION_PRESETS.join(', ')}`);
  return preset;
}

function parseBoolean(env: Record<string, string | undefined>, key: string, fallback = false): boolean {
  const value = env[key]?.trim().toLowerCase();
  if (value === undefined || value === '') return fallback;
  if (value === 'false' || value === '0') return false;
  if (value === 'true' || value === '1') return true;
  throw new Error(`${key} must be true or false`);
}

/** The resource's own origin, plus its loopback aliases on the same scheme and port. */
function servedOrigins(resourceUrl: string, loopbackAliases: readonly string[]): string[] {
  const url = new URL(resourceUrl);
  const port = url.port ? `:${url.port}` : '';
  return [url.origin, ...loopbackAliases.map((host) => `${url.protocol}//${host}${port}`)];
}

function parseOrigins(value: string | undefined): string[] {
  return csv(value).map((entry, position) => {
    if (entry === '*') return entry;
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(`ALLOWED_ORIGINS entries must be origins like https://app.example (entry ${position + 1})`);
    }
    if (url.origin === 'null' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
      throw new Error(`ALLOWED_ORIGINS entries must be bare origins like https://app.example (entry ${position + 1})`);
    }
    return url.origin;
  });
}

function csv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function requireUrl(env: Record<string, string | undefined>, key: string): string {
  const value = env[key];
  if (!value) throw new Error(`${key} is required`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${key} must be an absolute URL`);
  }
  if (url.protocol !== 'https:' && !isLoopback(url.hostname)) throw new Error(`${key} must use https`);
  if (url.search || url.hash || url.username || url.password)
    throw new Error(`${key} must not carry credentials, query or fragment`);
  return url.pathname === '/' ? url.origin : url.href;
}

export function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

/** A 32-byte seed in canonical unpadded base64url (43 characters, zero padding bits). */
function canonicalSeed(seed: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(seed)) return false;
  try {
    return fromB64url(seed).length === 32;
  } catch {
    return false;
  }
}

/** The runtime key signs every request, so a short one is refused. */
const MIN_SWARM_KEY_BYTES = 32;

function applySwarm(config: GatewayConfig, env: Record<string, string | undefined>): void {
  if (!config.enabledModules.includes('gateway')) {
    throw new Error('SWARM_ENABLED needs the gateway module: add gateway to MODULES or unset SWARM_ENABLED');
  }
  if (!config.consoleOAuthClientId) {
    throw new Error(
      'SWARM_ENABLED needs CONSOLE_OAUTH_CLIENT_ID, the only client that may approve spending: set CONSOLE_OAUTH_CLIENT_ID (with CONSOLE_ENABLED=true) or unset SWARM_ENABLED',
    );
  }
  const key = env.SWARM_RUNTIME_KEY ?? '';
  if (new TextEncoder().encode(key).length < MIN_SWARM_KEY_BYTES) {
    throw new Error(
      `SWARM_ENABLED needs SWARM_RUNTIME_KEY, at least ${MIN_SWARM_KEY_BYTES} bytes and the same value as the Swarm runtime`,
    );
  }
  Object.defineProperty(config, 'swarmRuntimeKey', { value: key, enumerable: false });
  if (env.SWARM_RUNTIME_URL) {
    const url = requireUrl(env, 'SWARM_RUNTIME_URL');
    if (!url.startsWith('https://')) throw new Error('SWARM_RUNTIME_URL must be an https URL');
    config.swarmRuntimeUrl = url;
  }
  const openCodeOwner = env.SWARM_OPENCODE_OWNER?.trim();
  if (openCodeOwner) {
    if (!/^[\x21-\x7e]{1,512}$/.test(openCodeOwner)) {
      throw new Error('SWARM_OPENCODE_OWNER must be one owner id: printable characters without spaces');
    }
    Object.defineProperty(config, 'swarmOpenCodeOwner', { value: openCodeOwner, enumerable: false });
  }
  if (parseBoolean(env, 'SWARM_OWNER_ONLY')) {
    if (!openCodeOwner) {
      throw new Error('SWARM_OWNER_ONLY needs SWARM_OPENCODE_OWNER, the one person who may start runs');
    }
    config.swarmOwnerOnly = true;
  }
  const limitsClientId = env.SWARM_LIMITS_CLIENT_ID?.trim();
  if (limitsClientId) {
    if (!/^[\x21-\x7e]{1,255}$/.test(limitsClientId)) {
      throw new Error('SWARM_LIMITS_CLIENT_ID must be 1 to 255 printable characters without spaces');
    }
    if (limitsClientId === config.consoleOAuthClientId) {
      throw new Error(
        "SWARM_LIMITS_CLIENT_ID must not be the console's client: a script in its page could then raise a limit",
      );
    }
    config.swarmLimitsClientId = limitsClientId;
  }
  const retention = { ...DEFAULT_RETENTION };
  const days = (key: string, min: number, max: number) => parseBoundedInteger(env, key, min, max, 'days');
  const files = days('SWARM_FILE_RETENTION_DAYS', 1, 90);
  const logs = days('SWARM_LOG_RETENTION_DAYS', 1, 90);
  const records = days('SWARM_RECORD_RETENTION_DAYS', 30, 365);
  const exportMinutes = parseBoundedInteger(env, 'SWARM_PRIVATE_EXPORT_MINUTES', 5, 1440, 'minutes');
  if (files !== undefined) retention.filesMs = files * 86_400_000;
  if (logs !== undefined) retention.logsMs = logs * 86_400_000;
  if (records !== undefined) retention.recordsMs = records * 86_400_000;
  if (exportMinutes !== undefined) retention.exportMs = exportMinutes * 60_000;
  if (retention.recordsMs < retention.filesMs) {
    throw new Error('SWARM_RECORD_RETENTION_DAYS must be at least SWARM_FILE_RETENTION_DAYS');
  }
  config.swarmRetention = retention;
  const micros = (key: string) => {
    const amount = parseBoundedInteger(env, key, 1, 999_999, 'US dollars');
    return amount === undefined ? null : amount * 1_000_000;
  };
  config.swarmOperatorLimits = {
    perOwnerDayMicros: micros('SWARM_MAX_USD_PER_OWNER_DAY'),
    perDayMicros: micros('SWARM_MAX_USD_PER_DAY'),
  };
  const issues = parseBoundedInteger(env, 'SWARM_ISSUES_PER_RUN', 1, SWARM_LIMITS.team.issues, 'issues');
  if (issues !== undefined) config.swarmIssuesPerRun = issues;
  if (!config.enabledModules.includes('swarm')) config.enabledModules.push('swarm');
}
