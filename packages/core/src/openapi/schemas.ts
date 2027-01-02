import * as z from 'zod/v4';
import type { ArtifactErrorCode } from '../artifacts/artifact-service.js';
import { ARTIFACT_MIME_TYPES } from '../artifacts/content-inspection.js';
import { CHANGE_REASONS } from '../catalog/definition-change.js';
import { CREDENTIAL_STATES, MONITORED_CATEGORIES, MONITORED_STATES } from '../modules/gateway/monitoring-states.js';
import { MEMORY_CODES } from '../modules/gateway/rest-memory.js';
import { PROFILE_WRITE_FAILURES } from '../modules/gateway/rest-profiles.js';
import { SKILL_LIBRARY_CODES } from '../modules/gateway/rest-skills.js';
import type { ApprovalFailure } from '../policy/approvals.js';
import { OVERRIDE_MODES, PERMISSION_MODES } from '../policy/permission-mode.js';
import { KIT_PROBLEM_REASONS, KIT_STEPS } from '../skills/kit-problems.js';
import { SWARM_FAILURE_CODES } from '../swarm/failure.js';
import { JOB_STATUSES } from '../tasks/job-store.js';
import type { ConnectionStoreErrorCode } from '../upstream/connection-model.js';
import type { OAuthFlowErrorCode } from '../upstream/oauth-http.js';
import type { UpstreamErrorCode } from '../upstream/upstream-error.js';

/**
 * Response and documentation schemas of the `/api/v1` management API. Request bodies are the zod
 * schemas the routes validate with (exported from `modules/gateway/rest-*.ts`); responses are built
 * by the view functions in `modules/gateway/views.ts`, and `test/openapi.test.ts` checks at compile
 * time that each view and its schema here have the same fields. Response objects stay open
 * (additional properties allowed) so adding a field is not a breaking change for clients.
 */

const timestamp = () => z.number().int().describe('Unix time in milliseconds');
const objectRecord = () => z.record(z.string(), z.unknown());

/** Every value `{ "error": <code> }` of a management API error envelope can carry. */
const exhaustive =
  <T extends string>() =>
  <const L extends readonly T[]>(list: L & ([Exclude<T, L[number]>] extends [never] ? unknown : never)) =>
    list;

/** Codes a connection store refusal answers with. */
export const CONNECTION_STORE_CODES = exhaustive<ConnectionStoreErrorCode>()([
  'invalid_name',
  'invalid_url',
  'invalid_update',
  'name_taken',
  'limit_reached',
  'not_found',
]);
/** Codes of the upstream OAuth flow (start, callback, complete). */
export const OAUTH_FLOW_CODES = exhaustive<OAuthFlowErrorCode>()([
  'discovery_failed',
  'unsupported_server',
  'client_registration_failed',
  'client_required',
  'invalid_state',
  'issuer_mismatch',
  'authorization_denied',
  'token_request_failed',
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'too_many_pending',
  'blocked_destination',
]);
/** Codes of a failed upstream operation (test, refresh). */
export const UPSTREAM_CODES = exhaustive<UpstreamErrorCode>()([
  'auth_required',
  'blocked_destination',
  'transport_error',
  'timeout',
  'renewal_busy',
  'cancelled',
  'protocol_error',
  'too_large',
  'tool_error',
]);
/** Codes an approval decision is refused with. */
export const APPROVAL_FAILURE_CODES = exhaustive<ApprovalFailure>()([
  'not_found',
  'self_approval',
  'principal_not_allowed',
  'not_pending',
  'not_approved',
  'expired',
  'mismatch',
]);
/** Codes an artifact operation or transfer is refused with. */
export const ARTIFACT_CODES = exhaustive<ArtifactErrorCode>()([
  'artifact_not_found',
  'artifact_quota_exceeded',
  'invalid_intent',
  'artifact_upload_used',
  'artifact_too_large',
  'artifact_size_mismatch',
  'artifact_digest_mismatch',
  'artifact_refused',
  'artifact_not_uploaded',
  'artifact_integrity_failed',
  'artifact_not_ready',
  'transfer_host_not_allowed',
  'transfer_failed',
  'storage_unavailable',
  'rate_limited',
  'invalid_request',
]);
/** Destination checks run on a new connection's URL before it is stored. */
export const DESTINATION_CODES = ['blocked_destination', 'insecure_scheme', 'dns_failed'] as const;

/** Every machine-readable error code the management API and its gate answer with. */
export const API_ERROR_CODES = [
  'unsupported_connector',
  'source_unavailable',
  'stale_revision',
  ...new Set([
    // Authentication, authorization and request gate.
    'invalid_token',
    'insufficient_scope',
    'separation_of_duties',
    'principal_not_allowed',
    'forbidden_host',
    'forbidden_origin',
    'temporarily_unavailable',
    // Request validation.
    'invalid_request',
    'payload_too_large',
    'not_found',
    'invalid_config',
    'invalid_target',
    'invalid_credential',
    'fingerprint_required',
    'fingerprint_mismatch',
    'invalid_cursor',
    'observability_disabled',
    'api_vault_disabled',
    'view_disabled',
    // Attention Inbox.
    'invalid_transition',
    'invalid_setting',
    // Diagnostics sharing.
    'share_ended',
    'share_unavailable',
    // Limits.
    'limit_reached',
    'rate_limited',
    // MCP Events webhooks.
    'challenge_failed',
    // Exposure profiles.
    'invalid_name',
    // Saved workflows (GATEWAY_WORKFLOWS_ENABLED).
    'invalid_workflow',
    'credential_in_definition',
    // Response cache (GATEWAY_RESPONSE_CACHE_ENABLED).
    'not_read_only',
    // REST connections (API_VAULT_ENABLED).
    'invalid_operation',
    'invalid_environment',
    'not_rest_connection',
    'environment_active',
    'invalid_import',
    'import_too_large',
    'import_too_complex',
    'unsupported_ref',
    'import_stale',
    'version_stale',
    'oauth_not_supported',
    // Agent authoring drafts (API_VAULT_ENABLED).
    'invalid_draft',
    'invalid_base_url',
    'draft_too_large',
    'draft_incomplete',
    // Sync sources and proposals (API_VAULT_SYNC_ENABLED).
    'invalid_source',
    'secret_in_url',
    'invalid_log',
    'log_too_large',
    'log_too_complex',
    'secret_in_log',
    'origin_mismatch',
    'proposal_too_large',
    'proposal_expired',
    'proposal_closed',
    'person_only',
    // Workspace sharing (API_VAULT_SHARING_ENABLED).
    'role_required',
    'owner_protected',
    'invalid_share',
    'invalid_limits',
    // Device route (API_VAULT_DEVICE_ENABLED).
    'device_route_disabled',
    'device_limit',
    'device_in_use',
    'poll_in_progress',
    'poll_limit',
    'device_pending',
    'device_revoked',
    'device_unavailable',
    'device_proof_required',
    'device_key_unknown',
    'device_proof_invalid',
    'device_proof_replayed',
    'grant_unavailable',
    'invalid_key_proof',
    'enrollment_expired',
    'key_mismatch',
    'invalid_route',
    'sharing_disabled',
    'environment_not_found',
    // Credential requests (ADR 0048).
    'request_closed',
    'not_device_route',
    'device_route',
    'device_route_stale',
    ...Object.keys(PROFILE_WRITE_FAILURES),
    // Domain refusals.
    ...CONNECTION_STORE_CODES,
    ...DESTINATION_CODES,
    ...APPROVAL_FAILURE_CODES,
    ...OAUTH_FLOW_CODES,
    ...UPSTREAM_CODES,
    // Background jobs.
    'connection_disabled',
    'idempotency_conflict',
    'job_expired',
    'job_finished',
    // Skill library.
    ...SKILL_LIBRARY_CODES,
    ...MEMORY_CODES,
    // Artifacts.
    'artifacts_unavailable',
    ...ARTIFACT_CODES,
    // Enterprise-Managed Authorization.
    'issuer_taken',
    'unknown_role',
    'invalid_link_code',
    'consent_mismatch',
    // Subscriptions (SUBSCRIPTIONS_ENABLED): the access service's refusals and the surfaces' own.
    'subscriptions_disabled',
    'scheduling_disabled',
    'too_many_intents',
    'expired',
    'already_decided',
    'self_approval',
    'account_required',
    'account_mismatch',
    'provider_mismatch',
    'identity_mismatch',
    'device_not_linked',
    'conflict',
    'refresh_unavailable',
    'stopped_by_owner',
    'disconnect_incomplete',
    // Upstream OAuth renewal.
    'not_oauth',
    'authorization_required',
    'renewal_failed',
    // Server side.
    'renewal_busy',
    'import_failed',
    'gateway_unavailable',
    'storage_unavailable',
    'audit_unavailable',
    'internal_error',
    'unavailable',
    // Subscription device pairing and ingestion.
    'subscriptions_disabled',
    'self_approval',
    'too_many_pairings',
    'expired',
    'already_decided',
    'account_required',
    'account_mismatch',
    'provider_mismatch',
    'identity_mismatch',
    'source_mismatch',
    'device_not_linked',
    'device_grant_inactive',
    'invalid_snapshot',
    'snapshot_too_old',
    'clock_skew',
    'stale_snapshot',
    'generation_mismatch',
    'conflict',
    // Gateway-managed subscription sources (SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED).
    'gateway_source_disabled',
    'source_exists',
    'cleanup_incomplete',
    'credential_rejected',
    'no_subscription',
    'redirect_refused',
    'provider_rate_limited',
    'provider_unavailable',
    // Reusable functions (GATEWAY_FUNCTIONS_ENABLED).
    'invalid_function',
    'invalid_schema',
    'name_taken',
    'breaking_change',
    'digest_mismatch',
    'not_pending',
    'not_approved',
    // API Vault protocols (API_VAULT_PROTOCOLS, ADR 0044).
    'protocol_disabled',
    'protocol_unsupported',
    'no_environment',
    'invalid_webhook',
    'missing_signature',
    'stale_timestamp',
    'invalid_signature',
    'unsupported_payload',
    'store_unavailable',
    // Swarm runs (SWARM_ENABLED).
    ...SWARM_FAILURE_CODES,
  ]),
].sort();

export const ErrorCode = z
  .enum(API_ERROR_CODES as [string, ...string[]])
  .describe('Machine-readable error code; the operation lists the codes it can answer with in x-error-codes');

export const ErrorEnvelope = z
  .object({
    error: ErrorCode,
    code: ErrorCode.optional().describe(
      'The same code as `error`, under the name MCP tool errors and batch items use; set on every management API error',
    ),
    message: z.string().describe('Gateway-written explanation and next step; never carries a credential'),
    remediation: z.string().optional().describe('The next step, when the gateway knows one'),
    retryable: z
      .boolean()
      .optional()
      .describe(
        'Whether repeating the same request later can succeed with nothing else changed (a rate limit, a gateway briefly unavailable); a refusal that needs another request or a person is never retryable. Set on every management API error',
      ),
    retryAfter: z
      .number()
      .int()
      .optional()
      .describe('Seconds to wait before retrying (with `rate_limited`, next to the Retry-After header)'),
    problems: z
      .array(
        z.object({
          issue: z.number().int().positive().optional().describe('The issue, or the position of the task'),
          code: z.string(),
          message: z.string(),
        }),
      )
      .optional()
      .describe('With `request_not_usable`: everything that is wrong with the request'),
    details: z
      .looseObject({
        applied: z
          .boolean()
          .optional()
          .describe('False when the gateway confirms the change was refused before saving'),
        runtimes: z
          .array(z.string())
          .min(1)
          .optional()
          .describe('Worker names the owner can choose on Cloudflare verification'),
      })
      .optional(),
    correctedCall: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('With `request_not_usable`: the same request without what cannot be used, when that is enough'),
  })
  .describe('Management API error envelope');

export const OAuthErrorBody = z
  .object({ error: z.string(), error_description: z.string().optional() })
  .describe(
    'RFC 6750 error from the bearer-token gate: `invalid_token` (401) or `temporarily_unavailable` (503, issuer keys unreachable)',
  );

export const GatewayErrorBody = z
  .object({ error: z.object({ code: ErrorCode, message: z.string().optional() }) })
  .describe(
    'Error from the shared HTTP gate, outside the management API envelope: `forbidden_host`, `forbidden_origin`, `storage_unavailable`, `unavailable`',
  );

export const CredentialInput = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('none') }).strict(),
    z
      .object({
        type: z.literal('api_key'),
        headers: z
          .record(z.string().max(64), z.string().max(4096))
          .describe('Exactly one header, for example {"Authorization": "Bearer ..."}'),
      })
      .strict(),
    z
      .object({
        type: z.literal('headers'),
        headers: z.record(z.string().max(64), z.string().max(4096)).describe('1 to 16 headers, 8 KiB in total'),
      })
      .strict(),
  ])
  .describe(
    'Upstream credential, sealed at rest and never returned. `oauth` credentials are created only by the OAuth flow',
  );

export const RefreshSummary = z.object({
  total: z.number().int(),
  added: z.number().int(),
  changed: z.number().int().describe('Tools whose fingerprint changed'),
  kept: z
    .number()
    .int()
    .describe('Tools that keep running on their approved definition while a newer compatible one waits for review'),
  quarantined: z.number().int().describe('Tools quarantined after this refresh'),
  removed: z
    .number()
    .int()
    .describe(
      'Tools no longer listed upstream, now stale, or now marked app-only by MCP Apps and deleted from the catalog',
    ),
  skipped: z.number().int().describe('Definitions skipped for an invalid or duplicate name'),
});

export const ConnectionView = z.object({
  id: z.string(),
  name: z.string(),
  kind: z
    .enum(['rest', 'database'])
    .optional()
    .describe('Present on a REST collection or a read-only database runner. Absent on a regular MCP connection'),
  url: z.string().describe('Stored URL, with credential-like query values redacted'),
  authType: z.enum(['none', 'api_key', 'headers', 'oauth', 'protocol']),
  status: z.enum(['pending', 'connected', 'auth_required', 'error']),
  enabled: z.boolean(),
  trustAnnotations: z
    .boolean()
    .describe(
      "The owner vouches for the upstream's tool annotations (what is listed does not depend on it). `mcp_read_tool` runs a tool annotated as a read only when this is on",
    ),
  autoApproveContent: z
    .boolean()
    .describe(
      'Resources, resource templates and prompts this upstream lists for the first time are served without approval (default false: each waits for approval; a changed one is quarantined either way). Turning it on approves the items still waiting for their first approval at once; the audit event records how many (`approvedPendingItems`)',
    ),
  appsFederation: z
    .boolean()
    .describe(
      "The owner opts this upstream into MCP Apps view federation (ADR 0026; default false). It takes effect only while the operator turned on MCP_APPS_FEDERATION_ENABLED: the catalog then keeps each tool's view link, so every tool that links a view or is model-only gets a new fingerprint and waits for approval once. Turning it off withdraws every link at once, and those tools need one more re-approval at the next refresh. Changing it with federation on refreshes the catalog, so the response is shaped like a refresh's",
    ),
  negotiatedVersion: z.string().nullable(),
  serverInfo: objectRecord().nullable(),
  lastError: z.string().nullable(),
  lastRefreshedAt: timestamp().nullable(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});

export const OAuthGrantSummary = z.object({
  issuer: z.string(),
  resource: z.string(),
  scope: z.string().nullable(),
  expiresAt: timestamp().nullable(),
  refreshable: z.boolean(),
  registration: z.enum(['preregistered', 'metadata_document', 'dynamic']),
  obtainedAt: timestamp(),
});

export const ConnectionHealth = z.object({
  status: ConnectionView.shape.status,
  enabled: z.boolean(),
  lastSuccessAt: timestamp().nullable(),
  lastErrorAt: timestamp().nullable(),
  lastErrorCode: z.string().nullable(),
  lastError: z.string().nullable(),
  lastRefreshedAt: timestamp().nullable(),
  negotiatedVersion: z.string().nullable(),
  auth: z.object({ type: ConnectionView.shape.authType, oauth: OAuthGrantSummary.optional() }),
  hint: z.string().nullable().describe('Next step, naming the exact route when one applies'),
});

export const ToolDetail = z.object({
  connectionId: z.string(),
  name: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  inputSchema: objectRecord(),
  outputSchema: objectRecord().nullable(),
  annotations: objectRecord().nullable(),
  view: z
    .object({
      resourceUri: z.string().optional(),
      visibility: z.array(z.enum(['model', 'app'])).optional(),
    })
    .nullable()
    .describe(
      "The upstream's MCP Apps view link, catalogued only while MCP_APPS_FEDERATION_ENABLED is on and the connection's appsFederation is true; the fingerprint covers it. A model-only tool that links no view is catalogued with its visibility alone",
    ),
  viewLinkChanged: z
    .boolean()
    .describe(
      'True when the current definition waits for approval only because the catalog now keeps its MCP Apps view link (federation turned on for its connection): the approved fingerprint is the one the tool has without the link',
    ),
  pendingUpdate: z
    .object({
      fingerprint: z.string(),
      title: z.string().nullable(),
      description: z.string().nullable(),
      inputSchema: objectRecord(),
      outputSchema: objectRecord().nullable(),
      annotations: objectRecord().nullable(),
      risk: z.string(),
      seenAt: timestamp(),
    })
    .nullable()
    .describe(
      'A newer definition the upstream lists while the tool keeps running on its approved one, in an account in Automatic mode whose upstream changed the tool compatibly. Agents never see it. Approve its fingerprint to run on it; null when none waits',
    ),
  changeReasons: z
    .array(z.enum(CHANGE_REASONS))
    .nullable()
    .describe(
      'Why the current, unapproved definition may break calls made for the approved one; empty when it is compatible (the account reviews every change), null when nothing changed or it is not known',
    ),
  fingerprint: z.string(),
  approvedFingerprint: z
    .string()
    .nullable()
    .describe('The approved fingerprint; null until approved and while on hold'),
  hold: z
    .enum(['tool', 'connection'])
    .nullable()
    .describe(
      'Set while a manager quarantined it (`tool`: this tool alone, `connection`: its whole connection); approving the reviewed current fingerprint releases it',
    ),
  revision: z.number().int(),
  risk: z.string(),
  state: z.string(),
  enabled: z.boolean(),
  discoveredAt: timestamp(),
});

const ResourceDefinition = z.object({
  uri: z.string(),
  name: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  mimeType: z.string().nullable(),
  size: z.number().int().nullable(),
});

const ResourceTemplateDefinition = z.object({
  uriTemplate: z.string(),
  name: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  mimeType: z.string().nullable(),
});

const PromptDefinition = z.object({
  name: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  arguments: z.array(z.object({ name: z.string(), description: z.string().nullable(), required: z.boolean() })),
});

export const CatalogItemView = z.object({
  connectionId: z.string(),
  connection: z.string().describe('Name of the connection'),
  kind: z.enum(['resource', 'resource_template', 'prompt']),
  key: z.string().describe('The resource URI, the URI template or the prompt name, as the upstream lists it'),
  state: z
    .enum(['active', 'quarantined', 'stale'])
    .describe('`quarantined` until its current fingerprint is approved; `stale` once the upstream stops listing it'),
  fingerprint: z.string(),
  approved: z.boolean().describe('Whether the current fingerprint is the approved one'),
  hold: z
    .enum(['connection'])
    .nullable()
    .describe(
      'Set while a quarantine of its whole connection holds it; approving the reviewed current fingerprint releases it',
    ),
  definition: z
    .union([ResourceDefinition, ResourceTemplateDefinition, PromptDefinition])
    .describe('The sanitized definition the gateway stores (credential values removed)'),
  discoveredAt: timestamp(),
});

export const ApprovalView = z.object({
  id: z.string(),
  status: z.enum(['pending', 'approved', 'denied', 'consumed', 'expired']),
  connectionId: z.string(),
  toolName: z.string(),
  fingerprint: z.string(),
  argsDigest: z.string(),
  requesterClientId: z.string(),
  decidedByClientId: z.string().nullable(),
  createdAt: timestamp(),
  expiresAt: timestamp(),
  decidedAt: timestamp().nullable(),
  consumedAt: timestamp().nullable(),
  runsWhenApproved: z
    .boolean()
    .describe('While pending: whether the gateway sends the call itself once approved; otherwise the agent repeats it'),
  continuation: z
    .object({
      status: z
        .enum(['running', 'success', 'error', 'unknown'])
        .describe('How the call ended; `unknown` when it may have run without an answer'),
      startedAt: timestamp(),
    })
    .nullable()
    .describe('Set once the gateway sent the approved call; the agent gets the answer when it repeats the call'),
  workflowStep: z
    .object({ runId: z.string(), step: z.string() })
    .nullable()
    .describe('The workflow run and step that asked for the call; null for a call outside a workflow'),
});

export const EventSubscriptionView = z.object({
  id: z.string(),
  url: z
    .string()
    .describe(
      "The https endpoint with its path and query redacted: scheme, host and port, then `/REDACTED` when a path or query was left out (either may carry the receiver's token). Only the creation response shows the full URL",
    ),
  types: z.array(z.string()),
  status: z
    .enum(['pending_verification', 'active'])
    .describe('Nothing is delivered until the endpoint passes the verification challenge'),
  createdAt: timestamp(),
  verifiedAt: timestamp().nullable(),
  lastDeliveryAt: timestamp().nullable(),
  lastErrorCode: z.string().nullable().describe('Code of the last failed verification or delivery attempt'),
});

export const EventDeliveryView = z.object({
  id: z.string().describe('The Standard Webhooks `webhook-id`, the same on every retry'),
  eventId: z.string(),
  type: z.string(),
  status: z.enum(['pending', 'delivered', 'dead', 'cancelled']),
  attempts: z.number().int(),
  nextAttemptAt: timestamp(),
  lastStatus: z.number().int().nullable().describe('HTTP status of the last attempt, when one was answered'),
  lastErrorCode: z.string().nullable(),
  createdAt: timestamp(),
  deliveredAt: timestamp().nullable(),
  expiresAt: timestamp(),
});

export const EventTypeView = z.object({
  type: z.string(),
  version: z.number().int(),
  description: z.string(),
  dataFields: z.array(z.string()),
});

export const PolicyView = z.object({
  id: z.string(),
  level: z
    .enum(['user', 'connection', 'tool', 'environment'])
    .describe('`environment` targets `<connectionId>/<environmentId>` of a REST connection (with API_VAULT_ENABLED)'),
  target: z.string(),
  action: z.enum(['discover', 'invoke']),
  effect: z.enum(['allow', 'deny', 'approve']),
  origin: z
    .enum(['import', 'environment_binding'])
    .nullable()
    .describe(
      'Null for a rule a person added; `import` for the Ask an earlier version gave an imported REST operation (no longer written); `environment_binding` for an environment call policy set through the environment routes',
    ),
  createdAt: timestamp(),
});

export const ProfileView = z.object({
  id: z.string().nullable().describe('Null for the built-in default profile'),
  name: z.string(),
  builtIn: z.boolean().describe('The built-in default, used while the owner stores no default'),
  isDefault: z.boolean(),
  mode: z.enum(['on_demand', 'direct', 'hybrid']),
  hybridLimit: z.number().int(),
  connections: z.array(z.string()).nullable().describe('Connection ids in scope, or null for every connection'),
  tools: z.array(z.string()).nullable().describe('`<connectionId>/<toolName>` allow list, or null for every tool'),
  pinned: z
    .array(z.string())
    .describe(
      '`<connectionId>/<toolName>` tools hybrid mode lists. An API operation or database query is never listed, pinned or not (ADR 0091)',
    ),
  revision: z
    .number()
    .int()
    .describe('Raised by every change (0 for the built-in default); send it back to refuse a change on a stale read'),
  createdAt: timestamp().nullable(),
  updatedAt: timestamp().nullable(),
});

const nextOffset = () => z.number().int().nullable().describe('Offset of the next page, or null on the last page');

export const ConnectionList = z.object({
  items: z.array(ConnectionView),
  total: z.number().int(),
  nextOffset: nextOffset(),
});
export const ConnectionEnvelope = z.object({ connection: ConnectionView });
export const HealthEnvelope = z.object({ health: ConnectionHealth });
export const ConnectionImpact = z.object({
  connectionId: z.string(),
  checkedAt: timestamp(),
  health: z
    .object({
      state: z.enum(MONITORED_STATES),
      category: z
        .enum(MONITORED_CATEGORIES)
        .describe(
          '`failing` is kept apart from `offline` (no answer), `unknown` and never-checked (`unchecked` state)',
        ),
      status: ConnectionView.shape.status,
      lastErrorCode: z.string().nullable(),
      lastSuccessAt: timestamp().nullable(),
      lastErrorAt: timestamp().nullable(),
      credential: z.object({
        type: ConnectionView.shape.authType,
        state: z.enum(CREDENTIAL_STATES),
        expiresAt: timestamp().nullable().describe('OAuth grant expiry, when known'),
      }),
    })
    .describe('Classified from what the gateway recorded; never contacts the upstream'),
  catalog: z
    .object({
      stale: z.boolean().describe('The stored catalog is known not to be current (a refresh failed or is due)'),
      staleSince: timestamp().nullable(),
      lastRefreshedAt: timestamp().nullable(),
      lastAttemptAt: timestamp().nullable(),
      refreshFailures: z.number().int(),
    })
    .describe('A refresh that failed to fetch or parse keeps the previous catalog and marks it stale'),
  change: z
    .object({
      id: z.string().nullable().describe('Stable id of the current change set; null when nothing is broken'),
      removed: z.number().int(),
      changed: z.number().int(),
      tools: z
        .array(
          z.object({
            name: z.string(),
            change: z.enum(['removed', 'changed']),
            revision: z.number().int(),
            approvedFingerprint: z.string(),
            fingerprint: z.string().describe('The definition listed now; for a removed tool, the one listed last'),
            useCount: z.number().int(),
            lastUsedAt: timestamp().nullable(),
          }),
        )
        .describe('Approved, enabled tools the upstream no longer lists or lists with another definition, by name'),
      truncated: z.boolean(),
    })
    .describe(
      'Nothing is applied until you approve: changed tools stay quarantined and removed ones are never invocable',
    ),
  profiles: z
    .array(
      z.object({
        id: z.string().nullable().describe('Null for the built-in default profile'),
        name: z.string(),
        isDefault: z.boolean(),
        relation: z
          .enum(['pinned', 'listed', 'connection'])
          .describe('Pins or lists a broken tool by name, or exposes every tool of the connection'),
        tools: z.array(z.string()),
      }),
    )
    .describe('Exposure profiles, and so the agents they serve, that depend on the broken tools'),
  skills: z
    .object({ status: z.literal('unknown'), reason: z.string() })
    .describe('Skill manifests declare no tool dependencies, so affected skills are reported as unknown'),
  review: z.object({
    toolsPath: z.string().describe('Management route that lists the tools to review'),
    approve: z.string().describe('The change that approves one reviewed fingerprint'),
    consolePath: z.string().describe('Console page of the connection'),
  }),
  incident: z
    .object({
      id: z.string(),
      status: z.string(),
      path: z
        .string()
        .optional()
        .describe('The incident route; omitted when `OBSERVABILITY_ENABLED` is off and the incident routes answer 404'),
    })
    .nullable()
    .describe('The Attention Inbox `breaking_change` incident of this connection, once an inbox read raised it'),
  sync: z
    .object({
      pending: z.number().int().describe('Live pending sync proposals of the collection'),
      latestProposalId: z.string().nullable(),
      latestAt: timestamp().nullable(),
      path: z.string().describe('The proposals route; apply one from a client other than the one that proposed it'),
    })
    .nullable()
    .describe(
      'Pending sync proposals of a REST collection (ADR 0045): source changes and suggested fixes waiting for review; null unless `API_VAULT_SYNC_ENABLED` is on and the connection is a REST collection',
    ),
  recentFailures: z
    .array(
      z.object({
        tool: z.string(),
        at: timestamp(),
        errorCode: z.string().nullable(),
        invocationId: z.string().nullable(),
        traceId: z.string().nullable(),
        chainPath: z
          .string()
          .nullable()
          .describe(
            'The API Vault call chain of this trace id (`GET /api/v1/observability/api-vault/chains/{traceId}`); null unless the connection is a REST collection and `OBSERVABILITY_ENABLED` and `API_VAULT_ENABLED` are on',
          ),
      }),
    )
    .describe(
      'Your latest failed calls of the affected tools in the last 24 hours (at most 10), newest first, each with its trace id (ADR 0046); empty when no tool is affected',
    ),
});
export const ImpactEnvelope = z.object({ impact: ConnectionImpact });
export const OperationFailure = z.object({ code: z.string(), message: z.string() });
const connectionWarnings = () =>
  z
    .array(z.string())
    .optional()
    .describe(
      'Non-blocking notes on the connection, present only when there is one, such as a connection to the standalone Build with AK MCP while the build_with_ak module serves the same tools, or environments of a REST connection that a replaced credential no longer serves',
    );
export const ConnectionSetupResult = z
  .object({
    connection: ConnectionView,
    catalog: RefreshSummary.optional().describe('Present when the test and the catalog refresh succeeded'),
    error: OperationFailure.optional().describe('Present when the test or the refresh failed'),
    warnings: connectionWarnings(),
  })
  .describe('A stored connection with the outcome of its test and catalog refresh');
export const ConnectionTestResult = z.object({
  ok: z.boolean(),
  connection: ConnectionView,
  health: ConnectionHealth,
  error: z.string().optional(),
  message: z.string().optional(),
});
export const ConnectionQuarantineResult = z.object({
  connection: ConnectionView,
  held: z
    .object({
      tools: z
        .number()
        .int()
        .describe('Listed tools this request put on hold (already held and stale ones are not counted)'),
      items: z
        .number()
        .int()
        .describe(
          'Listed resources, resource templates and prompts this request put on hold (already held and stale ones are not counted)',
        ),
    })
    .describe('How many catalog rows the quarantine newly holds'),
});
export const OAuthRenewResult = z.object({
  renewed: z
    .boolean()
    .describe(
      'False only when another request renewed the grant at the same moment (a failed renewal answers an error instead); `health` shows the current grant',
    ),
  connection: ConnectionView,
  health: ConnectionHealth,
});
export const RefreshResult = z.object({
  connection: ConnectionView,
  catalog: RefreshSummary,
  warnings: connectionWarnings(),
});

export const ImportItem = z.object({
  source: z.string().describe("The entry's key in the submitted config"),
  name: z.string().nullable(),
  action: z.enum(['create', 'skip', 'refuse']),
  reason: z.string().optional(),
  message: z.string().optional(),
  url: z.string().optional(),
  credential: z.object({ type: ConnectionView.shape.authType, headerNames: z.array(z.string()) }).optional(),
  warnings: z.array(z.string()),
  id: z.string().optional().describe('Set by apply for a created connection'),
});
export const ImportSummary = z.object({ create: z.number().int(), skip: z.number().int(), refuse: z.number().int() });
export const ImportPreview = z.object({ items: z.array(ImportItem), summary: ImportSummary });
export const ImportApplyResult = z.object({ items: z.array(ImportItem), summary: ImportSummary, next: z.string() });
export const ImportFailed = z.object({
  error: z.literal('import_failed'),
  message: z.string(),
  items: z.array(ImportItem),
  summary: ImportSummary,
});

export const OAuthStartResult = z.object({
  authorizationUrl: z.string(),
  expiresAt: timestamp(),
  issuer: z.string(),
  resource: z.string(),
  scope: z.string().nullable(),
  registration: OAuthGrantSummary.shape.registration,
  redirectUri: z.string(),
  next: z.string(),
});
export const OAuthCompleteResult = z.object({
  connection: ConnectionView,
  catalog: RefreshSummary.optional(),
  error: z.string().optional(),
  message: z.string().optional(),
});

export const ToolCatalogList = z.object({
  items: z
    .array(
      ToolDetail.extend({
        connection: z.string(),
        connectionEnabled: z.boolean(),
        connectionIndex: z
          .number()
          .int()
          .nonnegative()
          .describe('Zero-based position in the unfiltered connection tool list, ordered by name'),
      }),
    )
    .max(25),
  nextOffset: nextOffset(),
});
export const ToolList = z.object({ items: z.array(ToolDetail), nextOffset: nextOffset() });
export const ToolEnvelope = z.object({ tool: ToolDetail });
export const CatalogItemList = z.object({ items: z.array(CatalogItemView), nextOffset: nextOffset() });
export const CatalogItemEnvelope = z.object({ item: CatalogItemView });
export const JobView = z.object({
  id: z.string().describe('Opaque job handle; the same id is the MCP `taskId` of a job created over MCP'),
  kind: z
    .string()
    .describe(
      'What the job runs: `catalog_refresh` re-reads one connection catalog; `observability_export` writes a large diagnostics export as an artifact; `tool_call` and `approved_call` are tool calls that go on in the background, whose answers only their client gets; `workflow_run` and `code_run` are workflow runs, and code or functions, that do',
    ),
  connectionId: z
    .string()
    .nullable()
    .describe('The connection a catalog refresh or a tool call acts on; null for an export and for a workflow run'),
  origin: z.enum(['mcp', 'rest']).describe('Where the job was created: an MCP task or this API'),
  status: z.enum(JOB_STATUSES),
  statusMessage: z.string().nullable(),
  attempts: z.number().int().describe('Attempts started; above one means a stopped runtime interrupted it'),
  cancelRequested: z.boolean(),
  pollIntervalMs: z.number().int().nullable().describe('Suggested wait between polls while the job runs'),
  createdAt: timestamp(),
  updatedAt: timestamp(),
  expiresAt: timestamp().describe('After this the job and its result read as expired (410)'),
  result: objectRecord()
    .nullable()
    .optional()
    .describe(
      'On a completed job read by id: the `mcp_refresh_catalog` tool result (`isError: true` when the refresh failed), or for an export the `delivery: artifact` answer naming the artifact (`error` when it could not be stored)',
    ),
  error: z
    .object({ code: z.number().int(), message: z.string(), data: objectRecord().optional() })
    .nullable()
    .optional()
    .describe(
      'On a failed job read by id: why the gateway could not finish it (`data.reason`: expired, timeout, outcome_unknown, attempts_exhausted or internal)',
    ),
});
export const JobList = z.object({ items: z.array(JobView), nextOffset: nextOffset() });
export const JobEnvelope = z.object({ job: JobView });
export const ApprovalList = z.object({ items: z.array(ApprovalView), nextOffset: nextOffset() });
export const ApprovalEnvelope = z.object({ approval: ApprovalView });
export const ApprovalDetailEnvelope = z.object({
  approval: ApprovalView.extend({
    connectionName: z.string().nullable().describe('Name of the connection, or null when it was deleted'),
    tool: z
      .object({
        title: z.string().nullable(),
        description: z.string().nullable(),
        risk: z.string(),
        annotations: objectRecord().nullable(),
        current: z
          .boolean()
          .describe('Whether the tool still has the definition (fingerprint) the approval is bound to'),
      })
      .nullable()
      .describe('The tool as catalogued now, or null when it is gone'),
    blocked: z
      .string()
      .nullable()
      .describe(
        'For a waiting workflow change that can no longer be saved, why, in plain words (approving it answers 409 and saves nothing); otherwise null',
      ),
    arguments: objectRecord()
      .nullable()
      .describe(
        'The exact arguments with credential values hidden (see argumentsRedacted), only while the approval waits for a decision, only for a person acting directly, and when they fit in 16 KB (canonical JSON); otherwise null and only `argsDigest` identifies them',
      ),
    argumentsRedacted: z
      .boolean()
      .describe('Whether a credential value was hidden from `arguments` (always false when `arguments` is null)'),
    alwaysAllowTarget: z
      .string()
      .nullable()
      .describe(
        'While pending: the `target` of a tool-level `allow` policy that would let this tool run without asking, or null when another rule would still ask or refuse',
      ),
  }),
});
export const EventTypeList = z.object({ items: z.array(EventTypeView) });
export const EventSubscriptionList = z.object({ items: z.array(EventSubscriptionView), nextOffset: nextOffset() });
export const EventSubscriptionEnvelope = z.object({ subscription: EventSubscriptionView });
export const EventSubscriptionCreated = z.object({
  subscription: EventSubscriptionView.extend({
    url: z.string().describe('The https endpoint as registered, in full; shown only in this response'),
  }),
  secret: z
    .string()
    .describe('The `whsec_` signing secret, shown only in this response; it is never readable again or logged'),
  next: z.string().describe('What to do next: store the secret, then verify the endpoint'),
});
export const EventDeliveryList = z.object({ items: z.array(EventDeliveryView), nextOffset: nextOffset() });
export const PolicyList = z.object({ items: z.array(PolicyView), nextOffset: nextOffset() });
export const PolicyEnvelope = z.object({ policy: PolicyView });
export const PermissionOverrideView = z.object({
  level: z.enum(['connection', 'tool']),
  connectionId: z.string(),
  tool: z.string().nullable().describe('Null for a connection override'),
  mode: z
    .enum(OVERRIDE_MODES)
    .describe('auto runs without asking (allow), ask holds each call for approval, deny refuses it'),
});
export const PermissionsView = z.object({
  mode: z
    .enum([...PERMISSION_MODES, 'custom'])
    .describe(
      'default (Review risky actions): read runs, anything else asks. allow_all (Automatic): every tool runs without an approval prompt, unless an override asks or denies. custom: account-wide rules written through POST /policies',
    ),
  source: z
    .enum(['chosen', 'preset'])
    .describe(
      'Whether the owner chose the mode, or never chose and has the preset of the instance; an account-wide deny alone is not a choice',
    ),
  upcoming: z
    .object({
      mode: z.literal('allow_all'),
      at: z.number().nullable().describe('Unix milliseconds; null until a held call announced it'),
    })
    .nullable()
    .describe(
      'The switch to Automatic ahead of an older account that never chose a mode; choosing any mode cancels it',
    ),
  userPolicyIds: z
    .array(z.string())
    .describe('The account-wide invoke rules the mode is made of; empty when it comes from a preset'),
  overrides: z
    .array(PermissionOverrideView.safeExtend({ policyIds: z.array(z.string()) }))
    .describe('Connection and tool invoke overrides; the most restrictive rule wins (deny, then ask, then auto)'),
  autoEnvironments: z
    .array(z.object({ connectionId: z.string(), environmentId: z.string() }))
    .describe(
      'REST environments with an auto rule of their own: their calls run without asking in every mode, unless another rule asks or denies',
    ),
  stoppedAt: z
    .number()
    .nullable()
    .describe(
      'Unix milliseconds since when the owner stopped every agent: every call is refused, whatever the mode says, until `POST /permissions/resume`. Null while agents may work',
    ),
  settingsUrl: z
    .string()
    .nullable()
    .describe('The account page where a person changes the mode and its overrides; null when this instance has none'),
});
export const StopEnvelope = z.object({
  stoppedAt: z.number().describe('Unix milliseconds of the first stop, also when it is repeated'),
  tasks: z.number().describe('Background tasks told to stop by this request'),
  swarmRuns: z.number().describe('Swarm runs told to stop by this request'),
});
export const ResumeEnvelope = z.object({ stoppedAt: z.null() });
export const PermissionTightenEnvelope = z.object({
  changed: z.boolean().describe('False when nothing had to change, or a stricter rule was already in place and stays'),
  permissions: PermissionsView,
});
export const PermissionModeEnvelope = z.object({ mode: z.enum(PERMISSION_MODES) });
export const PermissionOverrideEnvelope = z.object({ override: PermissionOverrideView });
export const ToolListingView = z.object({
  showAll: z
    .boolean()
    .describe('Whether tools/list holds every gateway tool, not only the fixed core that reaches the others'),
  source: z.enum(['owner', 'default']).describe("The owner's own choice, or the instance's default"),
});
export const ProfileList = z.object({
  items: z.array(ProfileView),
  nextOffset: nextOffset(),
  effective: ProfileView.describe('The profile MCP requests use now: the stored default, or the built-in one'),
});
export const ProfileEnvelope = z.object({ profile: ProfileView });
export const ArtifactView = z
  .object({
    id: z.string().describe('Opaque artifact id (32 random bytes, base64url)'),
    filename: z.string().describe('Name the artifact is downloaded under'),
    mimeType: z.enum(ARTIFACT_MIME_TYPES).describe('Declared type, checked against the bytes on finalize'),
    size: z.number().int().describe('Size in bytes'),
    sha256: z.string().nullable().describe('Lowercase hex SHA-256 of the bytes, once known'),
    status: z
      .enum(['pending', 'ready', 'quarantined'])
      .describe('`pending` until finalized; only `ready` artifacts are ever served'),
    quarantineReason: z
      .string()
      .nullable()
      .describe('Why a quarantined artifact is not served: `archive`, `active_content` or `mime_mismatch`'),
    origin: z.enum(['upload', 'pull', 'diagnostics', 'swarm']),
    uploaded: z.boolean().describe('Whether bytes were received'),
    sourceHost: z.string().nullable().describe('Host a pulled artifact came from; the full URL is never shown'),
    connectionId: z.string().nullable(),
    clientId: z.string().describe('OAuth client that created the artifact'),
    createdAt: z.string().describe('RFC 3339 time'),
    finalizedAt: z.string().nullable().describe('RFC 3339 time'),
    expiresAt: z.string().describe('RFC 3339 time after which the artifact is removed'),
  })
  .describe('Artifact metadata; never its bytes or storage location');
export const TransferTarget = z
  .object({
    method: z.enum(['PUT', 'GET']),
    url: z.string().describe('Transfer URL; it carries no secret'),
    headers: z
      .record(z.string(), z.string())
      .describe('Headers to send, `Artifact-Intent` among them: a short-lived intent that authorizes whoever holds it'),
    expiresAt: z.string().describe('RFC 3339 time the intent expires'),
  })
  .describe('Where to send or fetch the bytes, and the header that authorizes it');
export const ArtifactUsage = z.object({
  count: z.number().int().describe('Live artifacts of the owner'),
  bytes: z.number().int().describe('Their total declared size'),
  maxCount: z.number().int(),
  maxBytes: z.number().int(),
});
export const ArtifactList = z.object({
  items: z.array(ArtifactView),
  total: z.number().int(),
  nextOffset: nextOffset(),
  usage: ArtifactUsage,
});
export const ArtifactEnvelope = z.object({ artifact: ArtifactView });

const SkillPin = z.object({
  version: z.string(),
  releaseDigest: z.string().describe('The verified SkillX release digest, `sha256:<hex>`'),
});
export const SkillInstallationView = z.object({
  identity: z.string().describe('The SkillX package, `@publisher/slug`'),
  version: z.string(),
  releaseDigest: z.string().describe('The verified release digest the package is pinned to'),
  enabled: z.boolean().describe("Whether the owner's MCP sessions are served this skill"),
  previous: z.array(SkillPin).describe('Earlier pins kept for rollback, newest first'),
  revision: z.number().int().describe('Bumped by every change; send it back to refuse a change on a stale read'),
  installedAt: timestamp(),
  updatedAt: timestamp(),
  uri: z.string().describe("The skill's SKILL.md URI, `skill://<publisher>/<slug>/SKILL.md`"),
  description: z.string().optional().describe('From SKILL.md; absent while the release is not loaded yet'),
  metadata: z.record(z.string(), z.unknown()).optional().describe('The other SKILL.md header fields'),
  fileCount: z.number().int().optional(),
  size: z.number().int().optional().describe('Bytes of every file in the release'),
  scripts: z.number().int().optional().describe('Scripts of the release, which a download leaves out'),
});
export const SkillInstallationList = z.object({ items: z.array(SkillInstallationView), nextOffset: nextOffset() });
export const SkillInstallationEnvelope = z.object({ skill: SkillInstallationView });

export const UploadedSkillView = z.object({
  name: z.string().describe("The skill's name, unique among the owner's uploads"),
  description: z.string(),
  version: z.string().nullable().describe('The `version` of the SKILL.md header, when it states one'),
  metadata: z.record(z.string(), z.unknown()).describe('Every field of the uploaded SKILL.md header'),
  digest: z.string().describe('SHA-256 over the uploaded files'),
  fileCount: z.number().int(),
  size: z.number().int().describe('Bytes of every file'),
  enabled: z.boolean().describe("Whether the owner's MCP sessions are served this skill"),
  author: z.string().nullable().describe('The client whose agent wrote it; null for a skill the owner uploaded'),
  waiting: z.boolean().describe('Written by an agent and held until the owner turns it on'),
  revision: z.number().int().describe('Bumped by every change'),
  uploadedAt: timestamp(),
  updatedAt: timestamp(),
  uri: z.string().describe("The skill's SKILL.md URI, `skill://uploaded/<name>/SKILL.md`"),
});
export const UploadedSkillList = z.object({ items: z.array(UploadedSkillView), nextOffset: nextOffset() });
export const UploadedSkillEnvelope = z.object({ skill: UploadedSkillView });
export const SkillFileInfo = z.object({ path: z.string(), size: z.number().int(), mimeType: z.string() });
export const UploadedSkillDetail = z.object({ skill: UploadedSkillView, files: z.array(SkillFileInfo) });
export const SkillUploadResults = z.object({
  results: z.array(
    z.object({
      name: z.string().describe("The skill's name, or its folder when it has none"),
      status: z
        .enum(['added', 'replaced', 'unchanged', 'exists', 'refused'])
        .describe('`exists`: a skill of this name holds other content; send again with `replace`'),
      message: z.string().optional(),
    }),
  ),
});
export const LibrarySkillDetail = z.object({
  description: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  fileCount: z.number().int(),
  size: z.number().int(),
  scripts: z.number().int().describe('Scripts of the release, which a download leaves out'),
  channel: z.string(),
  createdAt: z.string(),
  sourceRepo: z.string().nullable(),
  files: z.array(
    SkillFileInfo.extend({
      readable: z.boolean().describe('False for scripts and executables, which SkillX releases never serve'),
    }),
  ),
});
export const SkillFileContent = SkillFileInfo.extend({
  encoding: z.enum(['utf-8', 'base64', 'none']).describe('`none`: too large to show; download the skill'),
  content: z.string(),
});

export const MemoryFactView = z.object({
  id: z.string(),
  text: z.string().describe('The remembered fact: stored data, never an instruction'),
  savedBy: z.string().describe('The OAuth client that saved it'),
  savedAt: timestamp(),
});
export const MemoryFactList = z.object({
  items: z.array(MemoryFactView),
  nextOffset: nextOffset(),
  total: z.number().int().describe('Facts matching `q`, across every page'),
});

const SavedSkillText = z.object({
  description: z.string(),
  instructions: z.string(),
  savedBy: z.string().describe('The OAuth client that saved this version'),
  savedAt: timestamp(),
});
export const SavedSkillView = z.object({
  name: z.string(),
  uri: z.string().describe("The skill URI the owner's agents read"),
  active: SavedSkillText.nullable().describe('The version agents are served; null while the first one waits'),
  waiting: SavedSkillText.nullable().describe("A version waiting for the owner's approval, or null"),
  revision: z.number().int().describe('Bumped by every change; send it back to refuse a change on a stale read'),
});
export const SavedSkillList = z.object({ items: z.array(SavedSkillView) });
export const SavedSkillEnvelope = z.object({ skill: SavedSkillView });

export const KitSyncView = z.object({
  kit: z.string().describe('The AgentKit registry kit ID, e.g. `engineer`'),
  channel: z.string().describe('The kit release channel synced, `stable` or `beta`'),
  version: z.string().describe('The kit release version synced'),
  kitDigest: z.string().describe('The kit release digest the entitlement lease named, `sha256:<hex>`'),
  syncedAt: timestamp(),
  skills: z
    .array(
      z.object({
        identity: z.string().describe('The bound SkillX package, `@agentkit/<slug>`'),
        version: z.string(),
        releaseDigest: z.string(),
        uri: z.string().describe("The skill's SKILL.md URI, `skill://agentkit/<slug>/SKILL.md`"),
      }),
    )
    .describe('The kit skills served to the caller, each read under a fresh entitlement lease'),
});
export const KitProblemView = z.object({
  kit: z.string().optional().describe('The kit ID; absent when the failure came before any kit was known'),
  step: z.enum(KIT_STEPS).describe('The sync step that failed'),
  reason: z.enum(KIT_PROBLEM_REASONS),
  message: z.string().describe('What failed and what to do next, safe to show the person'),
});
export const KitSyncList = z.object({
  kits: z.array(KitSyncView),
  problems: z.array(KitProblemView).optional().describe('Why a kit serves no skills; absent when nothing is wrong'),
});
export const KitCatalog = z.object({
  revision: z
    .number()
    .int()
    .min(0)
    .describe('Zero while automatic sync is in effect. Send this revision when choosing skills.'),
  kits: z.array(
    z.object({
      kit: z.string(),
      state: z.enum(['available', 'renewal_required', 'unpublished']),
      skills: z.array(
        z.object({
          identity: z.string(),
          selected: z.boolean().describe('Selected by the owner, or already synced in automatic mode.'),
          ready: z.boolean().describe('Verified and ready to serve under an entitlement lease.'),
        }),
      ),
    }),
  ),
});
export const ArtifactUploadResult = z.object({ artifact: ArtifactView, upload: TransferTarget });
export const ArtifactFinalizeResult = z.object({
  artifact: ArtifactView,
  alreadyFinalized: z.boolean().describe('True when an earlier call had already settled the artifact'),
});
export const ArtifactDownloadResult = z.object({ download: TransferTarget });
export const ClientMetadataDocument = objectRecord().describe(
  'OAuth client ID metadata document of this gateway (its client_id is this URL)',
);

// Enterprise-Managed Authorization (EMA_ENABLED).

const emaScopes = () =>
  z.array(z.string()).describe('Enterprise principal scopes: skills:read, mcp:discover, mcp:invoke');

export const EmaOrgView = z.object({
  id: z.string(),
  name: z.string(),
  audience: z
    .string()
    .describe("The exact `aud` every ID-JAG for this organization carries: this gateway's EMA issuer"),
  disabledAt: timestamp()
    .nullable()
    .describe('When an admin disabled the organization; while set it is not entitled and none of its grants work'),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export const EmaIssuerView = z.object({
  id: z.string(),
  orgId: z.string(),
  issuer: z.string().describe('The IdP issuer identifier (`iss`) trusted for this organization'),
  tenant: z.string().describe('The `tenant` claim a multi-tenant issuer must carry; empty for a single-tenant issuer'),
  jwksUrl: z.string(),
  algorithms: z.array(z.enum(['RS256', 'ES256', 'PS256'])),
  createdAt: timestamp(),
  updatedAt: timestamp().describe('Last change or key rotation; grants issued before it no longer work'),
});
export const EmaClientView = z.object({
  id: z.string(),
  orgId: z.string(),
  clientId: z.string().describe('The client ID the ID-JAG `client_id` claim and the token request must name'),
  createdAt: timestamp(),
  updatedAt: timestamp().describe('When the client was registered; a grant issued before it does not work'),
});
export const EmaPolicyView = z.object({
  id: z.string(),
  orgId: z.string(),
  role: z.string(),
  scopes: emaScopes(),
  servers: z
    .array(z.string())
    .describe("HTTPS origins of upstream MCP servers the role may reach through the linked user's connections"),
  profile: z.string().nullable().describe("The linked user's exposure profile to use, or null for their default"),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export const EmaConsent = z
  .object({
    scopes: emaScopes(),
    servers: z.array(z.string()),
    profile: z.string().nullable(),
  })
  .describe(
    "What the person consented to: the role's policy when they confirmed or last consented. A grant gets at most the intersection of this and the role's current policy; a role that now names another profile exposes nothing until the person consents again",
  );
export const EmaLinkView = z.object({
  id: z.string(),
  orgId: z.string(),
  issuerId: z.string(),
  enterpriseSubject: z.string().describe('The `sub` the IdP puts in ID-JAGs for this person'),
  role: z.string(),
  agentkitSubject: z.string().nullable().describe('The AgentKit user who confirmed the link; null while pending'),
  status: z.enum(['pending', 'active']),
  codeExpiresAt: timestamp().nullable(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
  confirmedAt: timestamp().nullable(),
  consent: EmaConsent.nullable().describe('Null while pending'),
});
export const EmaGrantView = z.object({
  id: z.string(),
  orgId: z.string(),
  linkId: z.string(),
  issuerId: z.string(),
  agentkitSubject: z.string(),
  clientId: z.string(),
  scopes: emaScopes(),
  issuedAt: timestamp(),
  expiresAt: timestamp(),
  revokedAt: timestamp().nullable(),
  revokedReason: z.string().nullable(),
});
const revoked = () => z.number().int().describe('Live grants this change revoked');
export const EmaOrgList = z.object({ items: z.array(EmaOrgView), nextOffset: nextOffset() });
export const EmaOrgEnvelope = z.object({ org: EmaOrgView });
export const EmaOrgDetail = z.object({
  org: EmaOrgView,
  issuers: z.array(EmaIssuerView),
  clients: z.array(EmaClientView),
  policies: z.array(EmaPolicyView),
});
export const EmaOrgUpdated = z.object({ org: EmaOrgView, revoked: revoked() });
export const EmaOrgDeleted = z.object({ deleted: z.literal(true), revoked: revoked() });
export const EmaRemoved = z.object({ removed: z.literal(true), revoked: revoked() });
export const EmaIssuerEnvelope = z.object({ issuer: EmaIssuerView });
export const EmaIssuerRotation = z.object({ issuer: EmaIssuerView, revoked: revoked() });
export const EmaClientCreated = z.object({
  client: EmaClientView,
  clientSecret: z.string().describe('Shown once; only its hash is stored'),
});
export const EmaPolicyEnvelope = z.object({ policy: EmaPolicyView });
export const EmaPolicyUpdate = z.object({ policy: EmaPolicyView, revoked: revoked() });
export const EmaLinkList = z.object({ items: z.array(EmaLinkView), nextOffset: nextOffset() });
/** What a person is asked to consent to for a link. */
export const EmaConsentOffer = z
  .object({
    organization: z.object({ id: z.string(), name: z.string() }),
    role: z.string(),
    scopes: emaScopes(),
    servers: z.array(z.string()).describe('HTTPS origins of upstream MCP servers the role may reach'),
    profile: z.string().nullable().describe('Your exposure profile the role uses, or null for your default'),
  })
  .describe("The organization, the link's role and that role's current policy");
export const EmaOwnLinks = z.object({
  items: z.array(
    EmaLinkView.extend({
      offered: EmaConsentOffer.nullable().describe(
        "What the link's role offers now (null when the role has no policy); when it differs from consent, POST /ema/links/{linkId}/consent to accept it",
      ),
    }),
  ),
});
export const EmaLinkPreview = z.object({ consent: EmaConsentOffer });
export const EmaLinkConsented = z.object({ link: EmaLinkView, consent: EmaConsentOffer });
export const EmaLinkEnvelope = z.object({ link: EmaLinkView });
export const EmaLinkCreated = z.object({
  link: EmaLinkView,
  linkCode: z.string().describe('One-time code for the person to confirm while signed in with AgentKit; shown once'),
  linkCodeExpiresAt: timestamp(),
});
export const EmaLinkUpdate = z.object({ link: EmaLinkView, revoked: revoked() });
export const EmaGrantList = z.object({ items: z.array(EmaGrantView), nextOffset: nextOffset() });
export const EmaGrantRevoked = z.object({ revoked: z.literal(true) });

/** The EMA token request, `application/x-www-form-urlencoded` (RFC 7523 section 2.1 with an ID-JAG). */
export const EmaTokenRequest = z
  .object({
    grant_type: z.literal('urn:ietf:params:oauth:grant-type:jwt-bearer'),
    assertion: z
      .string()
      .describe('The ID-JAG (JOSE `typ` `oauth-id-jag+jwt`) the enterprise IdP issued for this gateway'),
    client_id: z.string().optional().describe('With client_secret_post; with HTTP Basic it must match when sent'),
    client_secret: z.string().optional().describe('With client_secret_post only'),
    scope: z.string().optional().describe('Narrows the granted scopes further'),
    resource: z.string().optional().describe('When sent, exactly MCP_RESOURCE_URL'),
  })
  .strict();
export const EmaTokenResponse = z.object({
  access_token: z.string().describe('Opaque `akema_` access token for MCP_RESOURCE_URL; never forwarded upstream'),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int(),
  scope: z.string(),
});
export const EmaTokenError = z
  .object({
    error: z.enum([
      'invalid_request',
      'invalid_client',
      'invalid_grant',
      'invalid_scope',
      'invalid_target',
      'unsupported_grant_type',
      'temporarily_unavailable',
    ]),
    error_description: z.string(),
  })
  .describe(
    'RFC 6749 section 5.2 token error; the description never says which check failed. Rate limiting answers HTTP 429 with Retry-After and invalid_request',
  );

const isoTime = () => z.string().describe('RFC 3339 UTC timestamp');

/** The owner's identity salt for device collectors (#124). */
export const IdentitySaltView = z
  .object({
    salt: z
      .string()
      .describe(
        "The owner's salt: 256 random bits, unpadded base64url (43 characters). Stable; keep it only in memory or the device's own secret store, never in a log",
      ),
    accountKeyPrefix: z
      .literal('akd1_')
      .describe(
        'The accountKey form it keys: `akd1_` + unpadded base64url(HMAC-SHA-256(key = the 32 bytes the salt decodes to, message = UTF-8 of provider ‖ 0x00 ‖ providerAccountId))',
      ),
    createdAt: isoTime(),
  })
  .describe(
    "The key every device of one owner derives a provider account's `accountKey` with, so one account gets one key on all of them",
  );

/** A device grant: a person-approved, write-only permission for one device session to report one binding. */
export const DeviceGrantView = z
  .object({
    id: z.string().describe('`sd_` and 128 random bits; also the pairing id'),
    clientId: z.string().describe('The client the device signed in with; the grant serves only it and its session'),
    deviceId: z.string(),
    provider: z.string(),
    integration: z.string(),
    identity: z
      .boolean()
      .describe('Whether the device reports a stable provider identity (the digest itself is never returned)'),
    status: z.enum(['pending', 'active', 'denied', 'revoked', 'expired']),
    bindingId: z.string().nullable().describe('The binding it writes for, once approved'),
    createdAt: isoTime(),
    expiresAt: isoTime().describe('When an undecided pairing expires'),
    decidedAt: isoTime().nullable(),
    revokedAt: isoTime().nullable(),
    lastSeenAt: isoTime().nullable().describe('When the device last polled or submitted'),
  })
  .describe('A device pairing and the write-only grant it becomes once the owner approves it');
export const DeviceGrantList = z.object({ items: z.array(DeviceGrantView), nextOffset: nextOffset() });
export const DeviceStatusView = z
  .object({
    grant: DeviceGrantView,
    binding: z
      .object({
        id: z.string(),
        status: z.enum(['pending', 'linked', 'unlinked']),
        generation: z.number().int().describe('Name it with every submission (`?generation=`)'),
        lastStatus: z.enum(['ok', 'partial', 'unknown', 'unsupported', 'error']).nullable(),
        lastObservedAt: isoTime().nullable(),
        lastReceivedAt: isoTime().nullable(),
      })
      .nullable()
      .describe("The grant's binding once active; never the account, its figures or the identity digest"),
    refresh: z
      .object({ requestId: z.string(), requestedAt: isoTime(), expiresAt: isoTime() })
      .nullable()
      .describe('An open refresh request this device has not answered: observe now and submit a snapshot'),
    pollAfterSeconds: z.number().int().describe('When to poll this status again'),
    serverTime: isoTime().describe("The gateway's clock, to correct the device's"),
  })
  .describe('What a device reads about its own grant (outbound polling; the gateway never connects to a device)');
export const DeviceSubmissionResult = z.object({
  accepted: z.boolean().describe('False for a retry of the observation already stored'),
  duplicate: z.boolean(),
  bindingId: z.string(),
  generation: z.number().int(),
  status: z.enum(['ok', 'partial', 'unknown', 'unsupported', 'error']),
  observedAt: isoTime(),
  receivedAt: isoTime(),
});
export const SubscriptionSnapshotDocument = z
  .object({
    schemaVersion: z.literal('subscriptions/v1'),
    provider: z.string(),
    plan: z.string().nullable(),
    accountKey: z.string().nullable(),
    source: z.object({ kind: z.enum(['device', 'gateway']), integration: z.string() }),
    observedAt: z.string(),
    status: z.enum(['ok', 'partial', 'unknown', 'unsupported', 'error']),
    pools: z.array(z.record(z.string(), z.unknown())).max(32),
  })
  .describe(
    'A `subscriptions/v1` snapshot, at most 16384 bytes of UTF-8 JSON. The hand-written validator and the fixtures under docs/conformance/subscriptions/v1 are the contract; a refusal answers 400 `invalid_snapshot` with `snapshotError` {code, pointer}',
  );

export const OperationSendResult = z.object({
  /** False when the call was refused or the API answered with an error. */
  ok: z.boolean(),
  durationMs: z.number(),
  /** The upstream answer (\`status\`, \`headers\`, \`body\`, ...), or why nothing was sent. */
  result: z.record(z.string(), z.unknown()),
});

export const ToolBulkResult = z.object({
  changed: z.array(z.string()),
  failed: z.array(z.object({ name: z.string(), error: z.string() })),
  /** Not tried: this deployment's per-request budget is smaller than the request. Send them again. */
  deferred: z.array(z.string()),
});
