import type * as T from '@agentkit-mcp/core/console-api';
import type { SshView } from './ssh.js';

export interface DatabaseDetails {
  allTables?: true;
  managed: boolean;
  engine?: string;
  objects?: { name: string; fields: Record<string, string>; filters: Record<string, string> }[];
  operations?: {
    name: string;
    object: string;
    version: number;
    fields: string[];
    parameters: string[];
    limit: number;
  }[];
  tenantField?: string;
  tools?: string[];
  revision?: string;
}

/** One call an agent made on a database. `statement` holds its arguments. */
export interface DatabaseCall {
  id: string;
  at: string;
  tool: string;
  client: string;
  outcome: string;
  rows: number | null;
  durationMs: number | null;
  statement: Record<string, unknown> | null;
}
export interface DatabaseSavedQuery {
  name: string;
  tool: string;
  updatedAt: string;
  statement: Record<string, unknown> | null;
}

export interface CloudflareView {
  connected: boolean;
  accountSuffix?: string;
  checkedAt?: number;
  runtime?: string;
  sandbox?: string;
  active?: boolean;
}
export type SwarmProvidersView = T.SwarmProvidersView;
export type SwarmChannelData = T.SwarmChannelData;
export type SwarmGitHubRepositories = T.SwarmGitHubRepositories;

/**
 * The console's typed client. Every route it calls is listed in {@link Endpoints} as
 * `METHOD /path` (relative to `/api/v1`, exactly as `docs/openapi.yaml` names it) with the response
 * type derived from the schema that generates that document; `test/api-contract.test.ts` fails when
 * a listed route is not documented. Requests go to `/console/api/v1`, which the gateway replays to
 * `/api/v1` with the session's token, so the browser never holds a token.
 */
export interface Endpoints {
  'GET /databases/capabilities': { engines: string[] };
  'POST /databases/inspect': { objects: { name: string; fields: Record<string, 'string' | 'number' | 'boolean'> }[] };
  'POST /databases': { connection: { id: string } };
  'GET /databases/{id}': DatabaseDetails;
  'POST /databases/{id}/operations': { connection: { id: string } };
  'POST /databases/{id}/rotate': { connection: { id: string } };
  'POST /databases/{id}/access': { connection: { id: string } };
  'GET /databases/{id}/queries': { items: DatabaseCall[]; nextOffset: number | null };
  'GET /databases/{id}/saved': { items: DatabaseSavedQuery[] };
  'DELETE /databases/{id}/saved/{name}': null;
  'GET /ssh': SshView;
  'POST /ssh/pair': { code: string; expiresAt: number };
  'POST /ssh/runners': { ok: true };
  'POST /ssh/grants': { ok: true };
  'POST /ssh/revoke': { ok: true };
  'POST /ssh/decide': { ok: true };
  'POST /ssh/preapprovals': { ok: true };
  'GET /tools': T.ToolCatalogList;
  'DELETE /connections/{id}': null;
  'GET /skills/library': T.SkillInstallationList;
  'GET /skills/uploads': T.UploadedSkillList;
  'GET /skills/uploads/{name}': T.UploadedSkillDetail;
  'GET /skills/uploads/{name}/file': T.SkillFileContent;
  'PATCH /skills/uploads/{name}': T.UploadedSkillEnvelope;
  'DELETE /skills/uploads/{name}': null;
  'GET /skills/library/{publisher}/{slug}/files': T.LibrarySkillDetail;
  'GET /skills/library/{publisher}/{slug}/file': T.SkillFileContent;
  'GET /skills/kits': T.KitCatalog;
  'PATCH /skills/kits': T.KitCatalog;
  'POST /skills/library': T.SkillInstallationEnvelope;
  'GET /skills/library/{publisher}/{slug}': T.SkillInstallationEnvelope;
  'PATCH /skills/library/{publisher}/{slug}': T.SkillInstallationEnvelope;
  'DELETE /skills/library/{publisher}/{slug}': null;
  'POST /skills/library/{publisher}/{slug}/update': T.SkillInstallationEnvelope;
  'POST /skills/library/{publisher}/{slug}/rollback': T.SkillInstallationEnvelope;
  'GET /decisions/provider': T.DecisionProviderView;
  'PUT /decisions/provider': T.DecisionProviderView;
  'DELETE /decisions/provider': null;
  'GET /memory/facts': T.MemoryFactList;
  'DELETE /memory/facts/{factId}': null;
  'GET /memory/skills': T.SavedSkillList;
  'POST /memory/skills/{name}/approve': T.SavedSkillEnvelope;
  'DELETE /memory/skills/{name}': T.SavedSkillEnvelope | null;
  'GET /capabilities': T.Capabilities;
  'GET /connections': T.ConnectionList;
  'POST /connections': T.ConnectionSetupResult;
  'POST /connections/import/preview': T.ImportPreview;
  'POST /connections/import/apply': T.ImportApplyResult;
  'GET /connections/{id}': T.ConnectionEnvelope;
  'PATCH /connections/{id}': T.ConnectionEnvelope;
  'GET /connections/{id}/health': T.HealthEnvelope;
  'GET /connections/{id}/tools': T.ToolList;
  'PATCH /connections/{id}/tools/{name}': T.ToolEnvelope;
  'POST /connections/{id}/tools/bulk': T.ToolBulkResult;
  'POST /connections/{id}/operations/{name}/send': T.OperationSendResult;
  'POST /connections/{id}/test': T.ConnectionTestResult;
  'POST /connections/{id}/refresh': T.RefreshResult;
  'POST /connections/{id}/oauth/start': T.OAuthStartResult;
  'POST /connections/{id}/oauth/complete': T.OAuthCompleteResult;
  'POST /connections/{id}/oauth/renew': T.OAuthRenewResult;
  'POST /connections/{id}/quarantine': T.ConnectionQuarantineResult;
  'GET /resources': T.CatalogItemList;
  'POST /resources/approve': T.CatalogItemEnvelope;
  'GET /prompts': T.CatalogItemList;
  'POST /prompts/approve': T.CatalogItemEnvelope;
  'GET /approvals': T.ApprovalList;
  'GET /approvals/{id}': T.ApprovalDetailEnvelope;
  'GET /policies': T.PolicyList;
  'GET /tool-listing': T.ToolListingView;
  'PUT /tool-listing': T.ToolListingView;
  'GET /permissions': T.PermissionsView;
  'GET /setup': T.SetupView;
  'POST /permissions/tighten': T.PermissionTightenEnvelope;
  'POST /permissions/stop': T.StopEnvelope;
  'POST /permissions/resume': { stoppedAt: null };
  'GET /profiles': T.ProfileList;
  'POST /profiles': T.ProfileEnvelope;
  'PATCH /profiles/{id}': T.ProfileEnvelope;
  'GET /observability/overview': T.ObservabilityOverviewView;
  'GET /observability/runs': T.RunSummaryView;
  'GET /observability/audit': T.AuditPageView;
  'GET /observability/logs/{id}': T.LogEnvelopeView;
  'GET /observability/traces': T.TracePageView;
  'GET /observability/traces/{traceId}': T.TraceViewData;
  'GET /observability/health': T.ObservabilityHealthView;
  'GET /observability/telemetry': T.TelemetryStatusView;
  'GET /observability/health/snapshot': T.HealthSnapshotView;
  'GET /observability/incidents': T.IncidentPageView;
  'POST /observability/incidents/{id}/acknowledge': T.IncidentEnvelopeView;
  'POST /observability/incidents/{id}/resolve': T.IncidentEnvelopeView;
  'GET /observability/attention/rules': T.AttentionRulesPageView;
  'PATCH /observability/attention/rules/{rule}': T.AttentionRuleEnvelopeView;
  'POST /observability/exports': T.DiagnosticsExport | T.DiagnosticsExportJob;
  'GET /observability/shares': T.SharePage;
  'GET /observability/shares/{id}': T.ShareEnvelope;
  'POST /observability/shares': T.ShareEnvelope;
  'POST /observability/shares/{id}/revoke': T.ShareEnvelope;
  'GET /jobs/{id}': T.JobEnvelope;
  'POST /artifacts/{id}/download': T.ArtifactDownloadResult;
  'GET /subscriptions/owner/usage': T.OwnerSubscriptionUsage;
  'GET /subscriptions/owner/accounts': T.OwnerAccountList;
  'GET /subscriptions/owner/accounts/{accountId}': T.OwnerSubscriptionAccount;
  'GET /subscriptions/owner/bindings': T.OwnerBindingList;
  'GET /subscriptions/owner/grants': T.OwnerGrantList;
  'GET /subscriptions/owner/intents': T.OwnerIntentList;
  'GET /subscriptions/owner/intents/{intentId}': T.OwnerIntentReview;
  'POST /subscriptions/owner/intents/{intentId}/decision': T.OwnerIntentDecision;
  'POST /subscriptions/owner/accounts/{accountId}/refresh': T.OwnerRefreshResult;
  'POST /subscriptions/owner/accounts/{accountId}/delete': T.OwnerAccountDeleteResult;
  'POST /subscriptions/owner/bindings/{bindingId}/link': T.OwnerBindingEnvelope;
  'POST /subscriptions/owner/bindings/{bindingId}/unlink': T.OwnerBindingEnvelope;
  'POST /subscriptions/owner/grants/{grantId}/revoke': T.OwnerGrantRevokeResult;
  'POST /subscriptions/owner/clients/revoke': T.OwnerClientRevokeResult;
  'GET /subscriptions/owner/gateway-sources': T.GatewaySourceList;
  'POST /subscriptions/owner/gateway-sources': T.GatewaySourceReadResult;
  'POST /subscriptions/owner/gateway-sources/{sourceId}/rotate': T.GatewaySourceReadResult;
  'POST /subscriptions/owner/gateway-sources/{sourceId}/refresh': T.GatewaySourceReadResult;
  'POST /subscriptions/owner/gateway-sources/{sourceId}/delete': T.GatewaySourceDeleteResult;
  'GET /subscriptions/owner/history/settings': T.OwnerHistorySettings;
  'POST /subscriptions/owner/history/settings': T.OwnerHistorySettings;
  'POST /subscriptions/owner/history/delete': T.OwnerHistoryDeleteResult;
  'GET /subscriptions/owner/accounts/{accountId}/history': T.OwnerAccountHistory;
  'POST /subscriptions/owner/accounts/{accountId}/cost': T.OwnerCostResult;
  'GET /subscriptions/owner/alerts': T.OwnerAlertList;
  'GET /subscriptions/devices/pairings': T.DeviceGrantList;
  'GET /subscriptions/devices/pairings/{id}': T.DeviceGrantView;
  'POST /subscriptions/devices/pairings/{id}/decision': T.DeviceGrantView;
  'DELETE /subscriptions/devices/pairings/{id}': null;
  // API Vault (API_VAULT_ENABLED): answers are read at run time by api-vault-views.ts, since a
  // gateway without the flag answers 404 and an older one may not serve every field.
  'GET /connections/{id}/operations': unknown;
  'POST /connections/{id}/operations': unknown;
  'PUT /connections/{id}/operations/{name}': unknown;
  'DELETE /connections/{id}/operations/{name}': unknown;
  'POST /connections/{id}/environments': unknown;
  'PATCH /connections/{id}/environments/{envId}': unknown;
  'DELETE /connections/{id}/environments/{envId}': unknown;
  'POST /connections/{id}/import/preview': unknown;
  'POST /connections/{id}/import/apply': unknown;
  'POST /connections/rest-import/preview': unknown;
  'POST /connections/rest-import/apply': unknown;
  'GET /connections/{id}/environments': unknown;
  'PUT /connections/{id}/environments/{envId}/credential': unknown;
  'DELETE /connections/{id}/environments/{envId}/credential': unknown;
  'GET /connections/{id}/versions': unknown;
  'GET /connections/{id}/versions/{version}/diff': unknown;
  'POST /connections/{id}/versions/{version}/rollback': unknown;
  'GET /api-history': unknown;
  'GET /api-credential-requests/{id}': unknown;
  'POST /api-credential-requests/{id}/fulfill': unknown;
  'POST /api-credential-requests/{id}/decline': unknown;
  'GET /swarm/runs': { runs: T.SwarmRunView[] };
  'POST /swarm/channels': SwarmChannelData;
  'GET /swarm/runs/{runId}': T.SwarmRunView;
  'GET /swarm/runs/{runId}/events': T.SwarmEventsView;
  'GET /swarm/runs/{runId}/transcript': T.SwarmTranscriptView;
  'GET /swarm/runs/{runId}/assignments/{assignmentId}/output': T.SwarmOutputView;
  'GET /swarm/runs/{runId}/assignments/{assignmentId}/messages': T.SwarmMessagesView;
  'GET /swarm/runs/{runId}/result': T.SwarmResultView;
  'GET /swarm/runs/{runId}/files/{artifactId}': ArrayBuffer;
  'POST /swarm/runs/{runId}/commands': T.SwarmRunView;
  'POST /swarm/runs/{runId}/preview': T.SwarmPreviewAnswer;
  'GET /swarm/approvals': { approvals: T.SwarmApprovalView[] };
  'POST /swarm/approvals/{approvalId}/decision': T.SwarmApprovalView;
  'GET /swarm/controls': T.SwarmControlsView;
  'POST /swarm/controls/stop': { stoppedAt: number | null; runs: number };
  'POST /swarm/controls/resume': T.SwarmControlsView;
  'POST /swarm/clients/{clientId}/revoke': { runs: number };
  'POST /swarm/clients/{clientId}/allow': T.SwarmControlsView;
  'GET /swarm/limits': T.SwarmLimitsView;
  'POST /swarm/limits/lower': T.SwarmLimitsLoweredView;
  'GET /swarm/cloudflare': CloudflareView;
  'POST /swarm/cloudflare': CloudflareView;
  'GET /swarm/providers': SwarmProvidersView;
  'POST /swarm/providers': SwarmProvidersView;
  'GET /swarm/github': T.SwarmGitHubView;
  'GET /swarm/github/repositories': T.SwarmGitHubRepositories;
  'POST /swarm/github/connect': { url: string };
  'POST /swarm/github/complete': T.SwarmGitHubView;
  'POST /swarm/github/disconnect': T.SwarmGitHubView;
  'GET /swarm/triggers': { triggers: T.SwarmTriggerView[]; total: number };
  'POST /swarm/triggers': T.SwarmTriggerQuote;
  'POST /swarm/triggers/{triggerId}/pause': T.SwarmTriggerView;
  'POST /swarm/triggers/{triggerId}/resume': T.SwarmTriggerView;
  'POST /swarm/triggers/{triggerId}/revoke': T.SwarmTriggerView;
}

export type EndpointKey = keyof Endpoints;

/** Every route the client calls; the contract test checks each against the OpenAPI document. */
/** Changes whose body is a file rather than JSON, sent by their own client method. */
export const UPLOAD_ROUTES = ['POST /skills/uploads'] as const;

export const ENDPOINT_KEYS: readonly EndpointKey[] = [
  'GET /databases/capabilities',
  'POST /databases/inspect',
  'POST /databases',
  'GET /databases/{id}',
  'POST /databases/{id}/operations',
  'POST /databases/{id}/rotate',
  'POST /databases/{id}/access',
  'GET /databases/{id}/queries',
  'GET /databases/{id}/saved',
  'DELETE /databases/{id}/saved/{name}',
  'GET /tools',
  'DELETE /connections/{id}',
  'GET /skills/library',
  'GET /skills/uploads',
  'GET /skills/uploads/{name}',
  'GET /skills/uploads/{name}/file',
  'PATCH /skills/uploads/{name}',
  'DELETE /skills/uploads/{name}',
  'GET /skills/library/{publisher}/{slug}/files',
  'GET /skills/library/{publisher}/{slug}/file',
  'GET /skills/kits',
  'PATCH /skills/kits',
  'POST /skills/library',
  'GET /skills/library/{publisher}/{slug}',
  'PATCH /skills/library/{publisher}/{slug}',
  'DELETE /skills/library/{publisher}/{slug}',
  'POST /skills/library/{publisher}/{slug}/update',
  'POST /skills/library/{publisher}/{slug}/rollback',
  'GET /decisions/provider',
  'PUT /decisions/provider',
  'DELETE /decisions/provider',
  'GET /memory/facts',
  'DELETE /memory/facts/{factId}',
  'GET /memory/skills',
  'POST /memory/skills/{name}/approve',
  'DELETE /memory/skills/{name}',
  'GET /capabilities',
  'GET /ssh',
  'POST /ssh/pair',
  'POST /ssh/runners',
  'POST /ssh/grants',
  'POST /ssh/revoke',
  'POST /ssh/decide',
  'POST /ssh/preapprovals',
  'GET /connections',
  'POST /connections',
  'POST /connections/import/preview',
  'POST /connections/import/apply',
  'GET /connections/{id}',
  'PATCH /connections/{id}',
  'GET /connections/{id}/health',
  'GET /connections/{id}/tools',
  'PATCH /connections/{id}/tools/{name}',
  'POST /connections/{id}/tools/bulk',
  'POST /connections/{id}/operations/{name}/send',
  'POST /connections/{id}/test',
  'POST /connections/{id}/refresh',
  'POST /connections/{id}/oauth/start',
  'POST /connections/{id}/oauth/complete',
  'POST /connections/{id}/oauth/renew',
  'POST /connections/{id}/quarantine',
  'GET /resources',
  'POST /resources/approve',
  'GET /prompts',
  'POST /prompts/approve',
  'GET /approvals',
  'GET /approvals/{id}',
  'GET /policies',
  'GET /tool-listing',
  'PUT /tool-listing',
  'GET /permissions',
  'GET /setup',
  'POST /permissions/tighten',
  'POST /permissions/stop',
  'POST /permissions/resume',
  'GET /profiles',
  'POST /profiles',
  'PATCH /profiles/{id}',
  'GET /observability/overview',
  'GET /observability/runs',
  'GET /observability/audit',
  'GET /observability/logs/{id}',
  'GET /observability/traces',
  'GET /observability/traces/{traceId}',
  'GET /observability/health',
  'GET /observability/telemetry',
  'GET /observability/health/snapshot',
  'GET /observability/incidents',
  'POST /observability/incidents/{id}/acknowledge',
  'POST /observability/incidents/{id}/resolve',
  'GET /observability/attention/rules',
  'PATCH /observability/attention/rules/{rule}',
  'POST /observability/exports',
  'GET /observability/shares',
  'GET /observability/shares/{id}',
  'POST /observability/shares',
  'POST /observability/shares/{id}/revoke',
  'GET /jobs/{id}',
  'POST /artifacts/{id}/download',
  'GET /subscriptions/owner/usage',
  'GET /subscriptions/owner/accounts',
  'GET /subscriptions/owner/accounts/{accountId}',
  'GET /subscriptions/owner/bindings',
  'GET /subscriptions/owner/grants',
  'GET /subscriptions/owner/intents',
  'GET /subscriptions/owner/intents/{intentId}',
  'POST /subscriptions/owner/intents/{intentId}/decision',
  'POST /subscriptions/owner/accounts/{accountId}/refresh',
  'POST /subscriptions/owner/accounts/{accountId}/delete',
  'POST /subscriptions/owner/bindings/{bindingId}/link',
  'POST /subscriptions/owner/bindings/{bindingId}/unlink',
  'POST /subscriptions/owner/grants/{grantId}/revoke',
  'POST /subscriptions/owner/clients/revoke',
  'GET /subscriptions/owner/gateway-sources',
  'POST /subscriptions/owner/gateway-sources',
  'POST /subscriptions/owner/gateway-sources/{sourceId}/rotate',
  'POST /subscriptions/owner/gateway-sources/{sourceId}/refresh',
  'POST /subscriptions/owner/gateway-sources/{sourceId}/delete',
  'GET /subscriptions/owner/history/settings',
  'POST /subscriptions/owner/history/settings',
  'POST /subscriptions/owner/history/delete',
  'GET /subscriptions/owner/accounts/{accountId}/history',
  'POST /subscriptions/owner/accounts/{accountId}/cost',
  'GET /subscriptions/owner/alerts',
  'GET /subscriptions/devices/pairings',
  'GET /subscriptions/devices/pairings/{id}',
  'POST /subscriptions/devices/pairings/{id}/decision',
  'DELETE /subscriptions/devices/pairings/{id}',
  'GET /connections/{id}/operations',
  'POST /connections/{id}/operations',
  'PUT /connections/{id}/operations/{name}',
  'DELETE /connections/{id}/operations/{name}',
  'POST /connections/{id}/environments',
  'PATCH /connections/{id}/environments/{envId}',
  'DELETE /connections/{id}/environments/{envId}',
  'POST /connections/{id}/import/preview',
  'POST /connections/{id}/import/apply',
  'POST /connections/rest-import/preview',
  'POST /connections/rest-import/apply',
  'GET /connections/{id}/environments',
  'PUT /connections/{id}/environments/{envId}/credential',
  'DELETE /connections/{id}/environments/{envId}/credential',
  'GET /connections/{id}/versions',
  'GET /connections/{id}/versions/{version}/diff',
  'POST /connections/{id}/versions/{version}/rollback',
  'GET /api-history',
  'GET /api-credential-requests/{id}',
  'POST /api-credential-requests/{id}/fulfill',
  'POST /api-credential-requests/{id}/decline',
  'GET /swarm/runs',
  'POST /swarm/channels',
  'GET /swarm/runs/{runId}',
  'GET /swarm/runs/{runId}/events',
  'GET /swarm/runs/{runId}/assignments/{assignmentId}/output',
  'GET /swarm/runs/{runId}/assignments/{assignmentId}/messages',
  'GET /swarm/runs/{runId}/result',
  'GET /swarm/runs/{runId}/transcript',
  'GET /swarm/runs/{runId}/files/{artifactId}',
  'POST /swarm/runs/{runId}/commands',
  'POST /swarm/runs/{runId}/preview',
  'GET /swarm/approvals',
  'POST /swarm/approvals/{approvalId}/decision',
  'GET /swarm/controls',
  'POST /swarm/controls/stop',
  'POST /swarm/controls/resume',
  'POST /swarm/clients/{clientId}/revoke',
  'POST /swarm/clients/{clientId}/allow',
  'GET /swarm/limits',
  'POST /swarm/limits/lower',
  'GET /swarm/cloudflare',
  'POST /swarm/cloudflare',
  'GET /swarm/providers',
  'POST /swarm/providers',
  'GET /swarm/github',
  'GET /swarm/github/repositories',
  'POST /swarm/github/connect',
  'POST /swarm/github/complete',
  'POST /swarm/github/disconnect',
  'GET /swarm/triggers',
  'POST /swarm/triggers',
  'POST /swarm/triggers/{triggerId}/pause',
  'POST /swarm/triggers/{triggerId}/resume',
  'POST /swarm/triggers/{triggerId}/revoke',
];

export type QueryValue = string | number | boolean | undefined | null;
export type Query = Readonly<Record<string, QueryValue>>;

/** Why a request did not produce data. Each kind gets its own wording and remedy in the UI. */
export type FailureKind =
  | 'signed_out' // 401: the session ended
  | 'denied' // 403: the session lacks a scope, or the gateway refused this principal
  | 'unavailable' // the feature is off or not served on this gateway, or the gateway is temporarily down
  | 'missing' // 404 for one record
  | 'rate_limited' // 429
  | 'offline' // no answer at all
  | 'error'; // anything else

export interface Failure {
  ok: false;
  kind: FailureKind;
  status: number | null;
  code: string;
  message: string;
  details?: { runtimes?: string[]; applied?: false };
  retryAfter?: number;
  receivedAt: number;
}

export interface Success<T> {
  ok: true;
  data: T;
  status: number;
  receivedAt: number;
}

export type ApiResult<T> = Success<T> | Failure;

/** `/healthz`, which is public. */
export interface HealthzView {
  status: string;
  version: string;
  environment: string;
  commit?: string;
}

/** The session as `/console/session` reports it. */
export type SessionView = T.ConsoleSessionView;

/** The sign-in methods this gateway offers, as `/console/session/options` reports them. */
export type SignInOptions = T.ConsoleSignInOptions;

/**
 * Fill `{name}` placeholders (encoded as one path segment each) and append the query. A missing,
 * empty, `.` or `..` parameter throws.
 */
export function buildPath(template: string, params: Readonly<Record<string, string>> = {}, query: Query = {}): string {
  const path = template.replace(/\{([A-Za-z]+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined || value === '') throw new Error(`Missing path parameter ${name}`);
    // encodeURIComponent leaves dots alone, so the browser would resolve these to another path.
    if (value === '.' || value === '..') throw new Error(`Invalid path parameter ${name}`);
    return encodeURIComponent(value);
  });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `${path}?${text}` : path;
}

/** Read the error envelope of either shape the gateway answers with. */
function errorOf(body: unknown): { code: string; message: string } {
  if (typeof body === 'object' && body !== null) {
    const { error, code, message, error_description: description } = body as Record<string, unknown>;
    if (error === undefined && typeof code === 'string') {
      return { code, message: typeof message === 'string' ? message : code };
    }
    if (typeof error === 'string') {
      return { code: error, message: typeof message === 'string' ? message : String(description ?? error) };
    }
    if (typeof error === 'object' && error !== null) {
      const inner = error as Record<string, unknown>;
      if (typeof inner.code === 'string') {
        return { code: inner.code, message: typeof inner.message === 'string' ? inner.message : inner.code };
      }
    }
  }
  return { code: 'unknown', message: 'The gateway answered without an explanation' };
}

/** Map an HTTP failure to what the console shows. */
export function classifyFailure(
  status: number,
  body: unknown,
  receivedAt: number,
  retryAfterHeader: string | null = null,
): Failure {
  const { code, message } = errorOf(body);
  const base = { ok: false as const, status, code, message, receivedAt };
  if (status === 401) return { ...base, kind: 'signed_out' };
  if (status === 403) return { ...base, kind: 'denied' };
  if (status === 404) {
    const routeMissing = code === 'observability_disabled' || message === 'No such route';
    return { ...base, kind: routeMissing ? 'unavailable' : 'missing' };
  }
  if (status === 429) {
    const header = Number(retryAfterHeader);
    const fromBody = (body as { retryAfter?: unknown } | null)?.retryAfter;
    const retryAfter = Number.isFinite(header) && header > 0 ? header : typeof fromBody === 'number' ? fromBody : 60;
    return { ...base, kind: 'rate_limited', retryAfter };
  }
  if (status === 503) return { ...base, kind: 'unavailable' };
  return { ...base, kind: 'error' };
}

/** Keep only the Cloudflare form's recovery fields, never arbitrary provider data. */
function cloudflareFailure(failure: Failure, body: unknown): Failure {
  const details = (body as { details?: { runtimes?: unknown; applied?: unknown } } | null)?.details;
  if (failure.status === 502 && failure.code === 'provider_unavailable' && details?.applied === false)
    return { ...failure, details: { applied: false } };
  const runtimes = details?.runtimes;
  if (
    failure.status === 400 &&
    failure.code === 'invalid_request' &&
    Array.isArray(runtimes) &&
    runtimes.length > 0 &&
    runtimes.every((name) => typeof name === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name))
  )
    return { ...failure, details: { runtimes } };
  return failure;
}

/** Gateway 5xx codes that mean the change was refused before anything was applied. */
const NOTHING_APPLIED = new Set(['audit_unavailable', 'gateway_unavailable']);

/**
 * Whether a failed change may still have been applied: no answer reached the page, or any 5xx other
 * than one that says nothing was applied. A change that commits in several steps (adding a
 * connection, applying an import, a refresh) can fail with `internal_error` after some of them. The
 * console never retries such a change; it says the outcome is unknown and offers a reload.
 */
export function outcomeUnknown(failure: Failure): boolean {
  if (failure.kind === 'offline') return true;
  if (failure.details?.applied === false) return false;
  return failure.status !== null && failure.status >= 500 && !NOTHING_APPLIED.has(failure.code);
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  fetch?: FetchLike;
  now?: () => number;
  /** The session's CSRF token, sent on every change; kept in memory only. */
  csrf?: () => string | undefined;
  /** Web Locks (`navigator.locks` by default); tests inject a fake one. */
  locks?: Pick<LockManager, 'request'> | null;
}

/** The Web Lock every tab of this origin takes to renew the shared session cookie. */
export const REFRESH_LOCK = 'akmcp-console-refresh';
/** The 401 code of a request whose session must be renewed first. */
const REFRESH_REQUIRED = 'session_refresh_required';

export const API_BASE = '/console/api/v1';

export function createClient(options: ClientOptions = {}) {
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());

  const locks = options.locks !== undefined ? options.locks : typeof navigator !== 'undefined' ? navigator.locks : null;
  let renewing: Promise<Failure | null> | undefined;

  /**
   * Renews the session once per browser. The authorization server rotates refresh tokens and
   * revokes the whole grant when an old one comes back, so every tab renews under one Web Lock, and
   * inside it first re-reads the session: another tab may already have renewed the shared cookie.
   * Without Web Locks, renewals of this tab are still joined. Null on success.
   */
  function renew(): Promise<Failure | null> {
    const run = async (): Promise<Failure | null> => {
      const current = await send<{ session: SessionView }>('GET', '/console/session');
      if (!current.ok) return current;
      if (!current.data.session.refreshRequired) return null;
      const renewed = await send<{ session: SessionView }>('POST', '/console/session/refresh', {
        headers: { 'x-console-csrf': current.data.session.csrf },
      });
      return renewed.ok ? null : renewed;
    };
    if (renewing) return renewing;
    const locked = locks
      ? new Promise<Failure | null>((resolve, reject) => {
          locks.request(REFRESH_LOCK, () => run().then(resolve, reject)).catch(reject);
        })
      : run();
    renewing = locked.finally(() => {
      renewing = undefined;
    });
    return renewing;
  }

  /** A request; one answering `session_refresh_required` is retried once after renewing the session. */
  async function request<T>(
    method: string,
    url: string,
    init: RequestInit = {},
    as: 'json' | 'bytes' = 'json',
  ): Promise<ApiResult<T>> {
    const answer = await send<T>(method, url, init, as);
    if (answer.ok || answer.code !== REFRESH_REQUIRED) return answer;
    const failed = await renew();
    return failed ?? send<T>(method, url, init, as);
  }

  async function send<T>(
    method: string,
    url: string,
    init: RequestInit = {},
    as: 'json' | 'bytes' = 'json',
  ): Promise<ApiResult<T>> {
    let response: Response;
    let text = '';
    let bytes: ArrayBuffer | undefined;
    try {
      response = await doFetch(url, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        ...init,
        headers: { accept: 'application/json', ...(init.headers as Record<string, string> | undefined) },
      });
      // A success whose body was cut off brought no data; a refusal still says enough by its status.
      if (response.ok && as === 'bytes') bytes = await response.arrayBuffer();
      else {
        text = await response.text().catch((error) => {
          if (response.ok) throw error;
          return '';
        });
      }
    } catch {
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      return {
        ok: false,
        kind: 'offline',
        status: null,
        code: offline ? 'browser_offline' : 'no_answer',
        message: offline ? 'This browser is offline' : 'The gateway did not answer; it may be down or unreachable',
        receivedAt: now(),
      };
    }
    const receivedAt = now();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (response.ok) return { ok: true, data: (bytes ?? body) as T, status: response.status, receivedAt };
    const failure = classifyFailure(response.status, body, receivedAt, response.headers.get('retry-after'));
    return method === 'POST' && url === `${API_BASE}/swarm/cloudflare` ? cloudflareFailure(failure, body) : failure;
  }

  const changeHeaders = (): Record<string, string> => {
    const csrf = options.csrf?.();
    return { 'content-type': 'application/json', ...(csrf ? { 'x-console-csrf': csrf } : {}) };
  };

  return {
    /** A documented read. */
    get<K extends EndpointKey & `GET ${string}`>(
      key: K,
      params: Readonly<Record<string, string>> = {},
      query: Query = {},
      signal?: AbortSignal,
    ): Promise<ApiResult<Endpoints[K]>> {
      return request('GET', `${API_BASE}${buildPath(key.slice(4), params, query)}`, signal ? { signal } : {});
    },
    /** The bytes of one file of a run. */
    file(runId: string, artifactId: string): Promise<ApiResult<ArrayBuffer>> {
      const path = buildPath('/swarm/runs/{runId}/files/{artifactId}', { runId, artifactId });
      return request('GET', `${API_BASE}${path}`, { headers: { accept: '*/*' } }, 'bytes');
    },
    /** The zip of an uploaded skill (`uploads/{name}`) or of an installed package (`library/{publisher}/{slug}`). */
    skillArchive(source: { name: string } | { publisher: string; slug: string }): Promise<ApiResult<ArrayBuffer>> {
      const path =
        'name' in source
          ? buildPath('/skills/uploads/{name}/archive', source)
          : buildPath('/skills/library/{publisher}/{slug}/archive', source);
      return request('GET', `${API_BASE}${path}`, { headers: { accept: '*/*' } }, 'bytes');
    },
    /** Add the skills of one zip; `replace` names the existing skills it may overwrite. */
    uploadSkills(
      zip: Blob,
      fileName: string,
      replace: readonly string[] = [],
    ): Promise<ApiResult<T.SkillUploadResults>> {
      const search = new URLSearchParams({ file: fileName });
      for (const name of replace) search.append('replace', name);
      return request('POST', `${API_BASE}/skills/uploads?${search}`, {
        headers: { ...changeHeaders(), 'content-type': 'application/zip' },
        body: zip,
      });
    },
    /** A documented change. Never retried automatically: the outcome of a lost answer is unknown. */
    post<K extends EndpointKey & `POST ${string}`>(
      key: K,
      params: Readonly<Record<string, string>> = {},
      body: unknown = {},
      query: Query = {},
    ): Promise<ApiResult<Endpoints[K]>> {
      return request('POST', `${API_BASE}${buildPath(key.slice(5), params, query)}`, {
        headers: changeHeaders(),
        body: JSON.stringify(body),
      });
    },
    /** A documented replacement; never retried automatically either. */
    put<K extends EndpointKey & `PUT ${string}`>(
      key: K,
      params: Readonly<Record<string, string>>,
      body: unknown,
      query: Query = {},
    ): Promise<ApiResult<Endpoints[K]>> {
      return request('PUT', `${API_BASE}${buildPath(key.slice(4), params, query)}`, {
        headers: changeHeaders(),
        body: JSON.stringify(body),
      });
    },
    /** A documented partial update; never retried automatically either. */
    patch<K extends EndpointKey & `PATCH ${string}`>(
      key: K,
      params: Readonly<Record<string, string>>,
      body: unknown,
      query: Query = {},
    ): Promise<ApiResult<Endpoints[K]>> {
      return request('PATCH', `${API_BASE}${buildPath(key.slice(6), params, query)}`, {
        headers: changeHeaders(),
        body: JSON.stringify(body),
      });
    },
    /** A documented removal; never retried automatically either. */
    del<K extends EndpointKey & `DELETE ${string}`>(
      key: K,
      params: Readonly<Record<string, string>>,
      query: Query = {},
    ): Promise<ApiResult<Endpoints[K]>> {
      return request('DELETE', `${API_BASE}${buildPath(key.slice(7), params, query)}`, { headers: changeHeaders() });
    },
    serverCatalog: (query: Query = {}) =>
      request<T.ServerCatalog>('GET', buildPath('/console/server-catalog', {}, query)),
    skillCatalog: (query: Query = {}) => request<T.SkillCatalog>('GET', buildPath('/console/skill-catalog', {}, query)),
    healthz: () => request<HealthzView>('GET', '/healthz'),
    session: () => request<{ session: SessionView }>('GET', '/console/session'),
    signInOptions: () => request<SignInOptions>('GET', '/console/session/options'),
    signIn: (token: string) =>
      request<{ session: SessionView }>('POST', '/console/session', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      }),
    signOut: () => request<null>('DELETE', '/console/session', { headers: changeHeaders() }),
  };
}

export type ConsoleClient = ReturnType<typeof createClient>;
