import * as z from 'zod/v4';
import { DRAFT_TTL_MS, MAX_DRAFTS_PER_OWNER } from '../apivault/authoring/draft-store.js';
import { IMPORT_LIMITS } from '../apivault/import/types.js';
import { API_VAULT_LIMITS, EnvironmentPatch, OperationInput } from '../apivault/model.js';
import { MemberInput, MemberPatch, SHARING_LIMITS, WorkspaceInput, WorkspacePatch } from '../apivault/sharing-model.js';
import { MAX_VERSIONS } from '../apivault/versions.js';
import { DOWNLOAD_INTENT_TTL_MS, INTENT_HEADER, UPLOAD_INTENT_TTL_MS } from '../artifacts/artifact-intents.js';
import {
  DEFAULT_ARTIFACT_TTL_S,
  MAX_ARTIFACT_BYTES_PER_OWNER,
  MAX_ARTIFACT_TTL_S,
  MAX_ARTIFACTS_PER_OWNER,
  MIN_ARTIFACT_TTL_S,
} from '../artifacts/artifact-service.js';
import { SCOPES } from '../auth/scopes.js';
import { CapabilitiesDocument } from '../capabilities.js';
import { MAX_CATALOG_ITEMS_PER_LIST } from '../catalog/catalog-items.js';
import { CAPABILITY_KINDS, DecisionConfig, MAX_RECOMMENDATIONS } from '../decisions/decision-config.js';
import { MAX_TASK_CHARS, RouteResultView, SearchResultView } from '../decisions/decision-engine.js';
import { MAX_RERANK_PROVIDERS } from '../decisions/rerank-provider.js';
import {
  DEFAULT_DELIVERIES_PER_RUN,
  DELIVERY_STATUSES,
  MAX_DELIVERY_ATTEMPTS,
  MAX_SUBSCRIPTIONS_PER_OWNER,
} from '../events/index.js';
import { DraftList, DraftProposal, DraftView } from '../modules/gateway/api-draft-schemas.js';
import {
  CollectionModeBody,
  CollectionPolicy,
  HistoryComparison,
  HistoryEntry,
  HistoryEntryEnvelope,
  HistoryPage,
  HistorySettings,
  HistorySettingsBody,
} from '../modules/gateway/api-history-schemas.js';
import {
  ShareEnvelope as ApiShareEnvelope,
  ShareList as ApiShareList,
  ShareView as ApiShareView,
  DelegationEnvelope,
  DelegationInput,
  DelegationList,
  DelegationView,
  MemberCredentialBody,
  MemberCredentialsView,
  MemberView,
  OperationApproveBody,
  ShareInput,
  SharePatch,
  WorkspaceApprovalDetailEnvelope,
  WorkspaceApprovalEnvelope,
  WorkspaceApprovalList,
  WorkspaceApprovalView,
  WorkspaceEnvelope,
  WorkspaceList,
  WorkspaceMemberEnvelope,
  WorkspaceMemberList,
  WorkspaceView,
} from '../modules/gateway/api-sharing-schemas.js';
import {
  CollectionDiffView,
  CollectionDocument,
  CollectionImportPreview,
  CollectionImportResult,
  DryRunResult,
  EnvironmentChangeResult,
  EnvironmentEnvelope,
  EnvironmentList,
  EnvironmentView,
  Omission,
  OpenApiCollectionDocument,
  OperationEnvelope,
  OperationList,
  OperationReplaceResult,
  OperationsAddResult,
  OperationView,
  RollbackResult,
  VersionDiffResult,
  VersionEnvelope,
  VersionList,
  VersionSummary,
} from '../modules/gateway/api-vault-schemas.js';
import { MAX_CONTENT_PAGES } from '../modules/gateway/capability-candidates.js';
import { JOB_TTL_MS, MAX_ACTIVE_JOBS_PER_OWNER } from '../modules/gateway/catalog-refresh-jobs.js';
import { DecisionProviderView } from '../modules/gateway/decision-provider-store.js';
import { DecisionTestInput, DecisionTestResultView, MAX_SEARCH_RESULTS } from '../modules/gateway/decision-service.js';
import { DecisionConfigView } from '../modules/gateway/decision-store.js';
import {
  DECISION_QUERIES_PER_DAY,
  DECISION_QUERIES_PER_MINUTE,
  MAX_CONNECTIONS_PER_OWNER,
  MAX_PENDING_APPROVALS_PER_OWNER,
  MAX_POLICIES_PER_OWNER,
  OBSERVABILITY_QUERIES_PER_DAY,
  OBSERVABILITY_QUERIES_PER_MINUTE,
} from '../modules/gateway/limits.js';
import { MAX_PROFILES_PER_OWNER } from '../modules/gateway/profile-store.js';
import { DraftCreateBody, DraftProposalBody, DraftSaveBody } from '../modules/gateway/rest-api-drafts.js';
import {
  EnvironmentCredentialBody,
  NewEnvironmentBody,
  NewOperationsBody,
  NewRestConnectionBody,
  OperationReplaceBody,
} from '../modules/gateway/rest-api-vault.js';
import { ImportApplyBody, ImportCreateBody, ImportPreviewBody } from '../modules/gateway/rest-api-vault-import.js';
import { RollbackBody } from '../modules/gateway/rest-api-vault-versions.js';
import { APPROVAL_STATUSES, DECISION_FAILURES, DecisionBody, PolicyBody } from '../modules/gateway/rest-approvals.js';
import { NewArtifactBody, PullArtifactBody } from '../modules/gateway/rest-artifacts.js';
import {
  CATALOG_ITEM_FAILURES,
  PromptApprovalBody,
  ResourceApprovalBody,
} from '../modules/gateway/rest-catalog-items.js';
import { ConnectionPatch, NewConnectionBody } from '../modules/gateway/rest-connections.js';
import { DecisionConfigUpdateBody, DecisionProviderUpdateBody } from '../modules/gateway/rest-decisions.js';
import {
  ConfirmEmaLinkBody,
  ConsentEmaLinkBody,
  EmaLinkPatch,
  EmaOrgPatch,
  EmaPolicyPatch,
  NewEmaClientBody,
  NewEmaIssuerBody,
  NewEmaLinkBody,
  NewEmaOrgBody,
  NewEmaPolicyBody,
  PreviewEmaLinkBody,
  RotateEmaIssuerBody,
} from '../modules/gateway/rest-ema.js';
import { EVENT_ROUTE_FAILURES, NewSubscriptionBody } from '../modules/gateway/rest-events.js';
import { MAX_BODY_BYTES } from '../modules/gateway/rest-helpers.js';
import { ImportBody } from '../modules/gateway/rest-import.js';
import { NewJobBody } from '../modules/gateway/rest-jobs.js';
import { CompleteBody, FLOW_STATUS, StartBody } from '../modules/gateway/rest-oauth.js';
import { NewProfileBody, PROFILE_WRITE_FAILURES, ProfilePatch } from '../modules/gateway/rest-profiles.js';
import {
  CACHE_RULE_FAILURES,
  CacheRuleBody,
  CacheRuleEnvelope,
  CacheRuleView,
  ResponseCachePurgeResult,
  ResponseCacheStats,
  ResponseCacheView,
} from '../modules/gateway/rest-response-cache.js';
import {
  InstallSkillBody,
  SkillPatchBody,
  SkillRollbackBody,
  SkillUpdateBody,
} from '../modules/gateway/rest-skills.js';
import {
  DevicePairingDecisionBody,
  DeviceRegistrationBody,
  PairDeviceBody,
} from '../modules/gateway/rest-subscription-devices.js';
import {
  GatewaySourceCreateBody,
  GatewaySourceDeleteResult,
  GatewaySourceEmptyBody,
  GatewaySourceList,
  GatewaySourceReadResult,
  GatewaySourceRotateBody,
} from '../modules/gateway/rest-subscription-gateway-source.js';
import {
  OwnerAccountHistoryView,
  OwnerAlertList,
  OwnerCostBody,
  OwnerCostResult,
  OwnerHistoryDeleteBody,
  OwnerHistoryDeleteResult,
  HistorySettingsView as OwnerHistorySettings,
  OwnerHistorySettingsBody,
} from '../modules/gateway/rest-subscription-history.js';
import {
  OwnerAccountDeleteResult,
  OwnerAccountList,
  OwnerBindingEnvelope,
  OwnerBindingList,
  OwnerClientRevokeBody,
  OwnerClientRevokeResult,
  OwnerEmptyBody,
  OwnerGrantList,
  OwnerGrantRevokeResult,
  OwnerIntentDecision,
  OwnerIntentDecisionBody,
  OwnerIntentList,
  OwnerIntentReview,
  OwnerLinkBody,
  OwnerRefreshResult,
  OwnerSubscriptionAccount,
  OwnerSubscriptionUsage,
  OwnerUnlinkBody,
} from '../modules/gateway/rest-subscription-owner.js';
import { ToolPatch, UPDATE_FAILURES } from '../modules/gateway/rest-tools.js';
import {
  WORKFLOW_WRITE_FAILURES,
  WorkflowEnvelope,
  WorkflowList,
  WorkflowRunDetail,
  WorkflowRunList,
  WorkflowRunStepView,
  WorkflowRunView,
  WorkflowSkillExport,
  WorkflowView,
} from '../modules/gateway/rest-workflows.js';
import {
  SchedulingPolicyBody,
  SchedulingPolicyView,
  SubscriptionSchedule,
} from '../modules/gateway/subscription-schedule.js';
import {
  CONFIRMATION_PATH,
  DisconnectBody,
  MAX_ACCOUNTS_PER_CALL,
  MAX_GROUP_FILTERS,
  NewSubscriptionIntentBody,
  SubscriptionDiagnosis,
  SubscriptionIntentResult,
  SubscriptionList,
  SubscriptionRefreshInput,
  SubscriptionRefreshResult,
  SubscriptionUsage,
} from '../modules/gateway/subscription-surface.js';
import {
  MAX_PARALLEL_STEPS,
  MAX_WORKFLOW_DEFINITION_BYTES,
  MAX_WORKFLOW_STEPS,
  MAX_WORKFLOWS_PER_OWNER,
  WORKFLOW_RUN_RETENTION_DAYS,
} from '../modules/gateway/workflow-limits.js';
import { WorkflowBody, WorkflowReplaceBody } from '../modules/gateway/workflow-model.js';
import {
  APPROVAL_CARD_STATUSES,
  ApprovalCard,
  ApprovalCardEnvelope,
  ApprovalCardPage,
  DEFAULT_APPROVAL_CARDS,
  MAX_APPROVAL_CARDS,
} from '../observability/approval-views.js';
import {
  APPROVAL_WAIT_ALERT_MS,
  AttentionRuleEnvelope,
  AttentionRuleSettings,
  AttentionRulesPage,
  AttentionRuleUpdate,
  HealthSignal,
  HealthSnapshot,
  INCIDENT_FILTER_STATUSES,
  INCIDENT_RULES,
  INCIDENT_SEVERITIES,
  Incident,
  IncidentEnvelope,
  IncidentPage,
  InstanceSignal,
  MAX_ACTIVE_INCIDENTS,
  MAX_ALERT_NOTIFICATIONS_PER_HOUR,
  MAX_RESOLVED_INCIDENTS,
  OwnerSignal,
  RESOLVED_INCIDENT_RETENTION_DAYS,
} from '../observability/attention-views.js';
import { AUDIT_OUTCOMES, DIAGNOSTIC_SEVERITIES, DiagnosticRecordSchema } from '../observability/envelope.js';
import { OperatorHealth, OperatorOverview, TenantOverview } from '../observability/scoped-views.js';
import {
  DEFAULT_SHARE_PAGE_SIZE,
  DEFAULT_SHARE_TTL_S,
  DiagnosticsExport,
  DiagnosticsExportArtifact,
  DiagnosticsExportJob,
  DiagnosticsExportRequest,
  DiagnosticsShareRequest,
  DiagnosticsSnapshot,
  ENDED_SHARE_RETENTION_DAYS,
  EXPORT_ARTIFACT_TTL_S,
  EXPORT_INLINE_MAX_RECORDS,
  EXPORT_MAX_RECORDS,
  EXPORT_UNITS_PER_DAY,
  MAX_ACTIVE_SHARES_PER_OWNER,
  MAX_SHARE_PAGE_SIZE,
  MAX_SHARE_RECIPIENTS,
  MAX_SHARE_TTL_S,
  MIN_SHARE_TTL_S,
  SHARE_MAX_RECORDS,
  ShareEnvelope,
  SharePage,
  ShareView,
} from '../observability/sharing-views.js';
import {
  MAX_DURATION_FILTER_MS,
  MAX_TRACES_PER_OWNER,
  SLOW_TRACE_MS,
  SUCCESS_TRACE_SAMPLE_RATIO,
  TRACE_RETENTION_DAYS,
  TracePage,
  TraceView,
} from '../observability/trace-views.js';
import {
  DEFAULT_USAGE_WINDOW_DAYS,
  MAX_USAGE_DRILLDOWN_TOOLS,
  MAX_USAGE_WINDOW_DAYS,
  TelemetryControls,
  USAGE_EXPORT_FORMATS,
  USAGE_REPORT_UNITS_PER_WEEK,
  USAGE_VIA,
  UsageDictionaryView,
  UsageExport,
  UsageReport,
  UsageToolPage,
} from '../observability/usage-views.js';
import {
  ACTION_FILTER_PATTERN,
  AUDIT_POLL_BACKLOG_SECONDS,
  AUDIT_POLL_INTERVAL_SECONDS,
  AUDIT_POLL_SETTLE_MS,
  AuditPage,
  ConnectionHealthItem,
  DEFAULT_ERROR_GROUPS,
  DEFAULT_PAGE_SIZE,
  DEFAULT_WINDOW_HOURS,
  ErrorGroup,
  ErrorGroupList,
  InvocationView,
  LogEnvelope,
  LogPage,
  MAX_ERROR_GROUPS,
  MAX_PAGE_SIZE,
  MAX_WINDOW_DAYS,
  ObservabilityHealth,
  ObservabilityOverview,
  TelemetryStatus,
} from '../observability/views.js';
import { LIBRARY_RETAINED_VERSIONS, MAX_LIBRARY_PACKAGES } from '../skills/library-store.js';
import {
  MAX_PENDING_PAIRINGS,
  MAX_PENDING_PAIRINGS_PER_CLIENT,
  MAX_SNAPSHOT_AGE_SECONDS,
  MIN_SUBMIT_INTERVAL_SECONDS,
  PAIRING_TTL_SECONDS,
} from '../subscriptions/device-grants.js';
import { GATEWAY_REFRESH_INTERVAL_SECONDS, MAX_GATEWAY_SOURCES_PER_OWNER } from '../subscriptions/gateway-source.js';
import { MAX_RETENTION_DAYS } from '../subscriptions/history-store.js';
import { OPENCODE_GO_USAGE_URL } from '../subscriptions/opencode-go.js';
import { MAX_OWNER_USAGE_PAGE } from '../subscriptions/owner-view.js';
import { ALERT_FILTERS } from '../subscriptions/quota-alerts.js';
import { DEVICE_POLL_SECONDS } from '../subscriptions/refresh.js';
import { MAX_SCHEDULING_ACCOUNTS } from '../subscriptions/scheduling-store.js';
import { MAX_CLOCK_SKEW_SECONDS, MAX_SNAPSHOT_BYTES } from '../subscriptions/snapshot.js';
import { DECIDER_FORBIDDEN_SCOPES, MAX_AGE_SECONDS_LIMIT } from '../subscriptions/subscription-access.js';
import {
  INTENT_TTL_SECONDS,
  MAX_PENDING_INTENTS,
  MAX_PENDING_INTENTS_PER_CLIENT,
} from '../subscriptions/subscription-intents.js';
import * as S from './schemas.js';

/**
 * The OpenAPI 3.1 contract of `/api/v1`, generated from the zod schemas the routes validate with
 * and the response schemas in `schemas.ts`. `pnpm openapi` writes it to `docs/openapi.yaml`, and
 * `test/openapi.test.ts` fails when the committed file is stale or a route is undocumented.
 */

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
/**
 * `manage`: mcp:manage gate; `observability`: observability:read gate; `public`; `intent`: transfer
 * intent; `subscriptions`: a bearer token for the subscription routes (`scopes` names the scopes it
 * must hold, `forbidden` those it must not); the subscription access service checks the principal
 * kind and grants per call. A `manage` operation under `/observability` sits behind the observability
 * flag too.
 */
type Access = 'manage' | 'observability' | 'public' | 'intent' | 'subscriptions';

interface Operation {
  method: Method;
  /** OpenAPI path relative to `/api/v1`, with `{param}` placeholders. */
  path: string;
  operationId: string;
  tag: string;
  summary: string;
  description?: string;
  access: Access;
  query?: readonly string[];
  /** Name of the request body component, or `binary` for raw bytes. */
  body?: string;
  /** Name of an `application/x-www-form-urlencoded` request body component (OAuth endpoints). */
  formBody?: string;
  /** Success responses: status to component name, `null` for no body, `html` for a page, `binary` for raw bytes. */
  ok: Record<number, string | null | 'html' | 'binary'>;
  /** Operation-specific error codes by status, on top of the shared gate errors. */
  errors?: Record<number, readonly string[]>;
  /** Rate limit buckets the operation is charged against, besides `api_mutation` for changes. */
  buckets?: readonly string[];
  /** Scopes the token must hold, when more than the access gate's one. */
  scopes?: readonly string[];
  /** `subscriptions` access: scopes the token must not hold (the trusted decision surface). */
  forbidden?: readonly string[];
  /** Takes `?fields=` (a top-level field selection of the answered item or items). */
  fields?: boolean;
  /** Takes `?dryRun=true`: every check, then a 200 `DryRunResult` instead of the change. */
  dryRun?: boolean;
}

const COMPONENT_PREFIX = '#/components/schemas/';
const ref = (name: string) => ({ $ref: `${COMPONENT_PREFIX}${name}` });

/** Request bodies: the route validators themselves, with documentation-only refinements. */
const REQUEST_SCHEMAS: Record<string, z.ZodType> = {
  CredentialInput: S.CredentialInput,
  NewConnectionRequest: NewConnectionBody.safeExtend({ credential: S.CredentialInput.optional() }),
  ConnectionPatchRequest: ConnectionPatch.safeExtend({ credential: S.CredentialInput.optional() }),
  ImportRequest: ImportBody.safeExtend({
    config: z
      .union([z.record(z.string(), z.unknown()), z.string()])
      .describe('MCP client config: {"mcpServers": {...}} or VS Code {"servers": {...}}, as an object or JSON text'),
  }),
  OAuthStartRequest: StartBody,
  OAuthCompleteRequest: CompleteBody,
  ToolPatchRequest: ToolPatch,
  ResourceApprovalRequest: ResourceApprovalBody,
  PromptApprovalRequest: PromptApprovalBody,
  ApprovalDecisionRequest: DecisionBody,
  PolicyRequest: PolicyBody,
  HistorySettingsRequest: HistorySettingsBody,
  CollectionModeRequest: CollectionModeBody,
  NewEventSubscriptionRequest: NewSubscriptionBody,
  PairDeviceRequest: PairDeviceBody,
  DevicePairingDecisionRequest: DevicePairingDecisionBody,
  DeviceRegistrationRequest: DeviceRegistrationBody,
  SubscriptionSnapshotDocument: S.SubscriptionSnapshotDocument,
  NewProfileRequest: NewProfileBody,
  ProfilePatchRequest: ProfilePatch,
  NewJobRequest: NewJobBody,
  InstallSkillRequest: InstallSkillBody,
  SkillPatchRequest: SkillPatchBody,
  SkillUpdateRequest: SkillUpdateBody,
  SkillRollbackRequest: SkillRollbackBody,
  NewEmaOrgRequest: NewEmaOrgBody,
  EmaOrgPatchRequest: EmaOrgPatch,
  NewEmaIssuerRequest: NewEmaIssuerBody,
  RotateEmaIssuerRequest: RotateEmaIssuerBody,
  NewEmaClientRequest: NewEmaClientBody,
  NewEmaPolicyRequest: NewEmaPolicyBody,
  EmaPolicyPatchRequest: EmaPolicyPatch,
  NewEmaLinkRequest: NewEmaLinkBody,
  EmaLinkPatchRequest: EmaLinkPatch,
  PreviewEmaLinkRequest: PreviewEmaLinkBody,
  ConfirmEmaLinkRequest: ConfirmEmaLinkBody,
  ConsentEmaLinkRequest: ConsentEmaLinkBody,
  EmaTokenRequest: S.EmaTokenRequest,
  NewArtifactRequest: NewArtifactBody.safeExtend({
    ttlSeconds: NewArtifactBody.shape.ttlSeconds.unwrap().min(MIN_ARTIFACT_TTL_S).max(MAX_ARTIFACT_TTL_S).optional(),
  }),
  PullArtifactRequest: PullArtifactBody.safeExtend({
    ttlSeconds: PullArtifactBody.shape.ttlSeconds.unwrap().min(MIN_ARTIFACT_TTL_S).max(MAX_ARTIFACT_TTL_S).optional(),
  }),
  AttentionRuleUpdate,
  DiagnosticsExportRequest,
  DiagnosticsShareRequest,
  DecisionConfigUpdateRequest: DecisionConfigUpdateBody,
  DecisionTestRequest: DecisionTestInput,
  DecisionProviderUpdateRequest: DecisionProviderUpdateBody,
  NewSubscriptionIntentRequest: NewSubscriptionIntentBody,
  SubscriptionRefreshRequest: SubscriptionRefreshInput,
  SubscriptionDisconnectRequest: DisconnectBody,
  OwnerIntentDecisionRequest: OwnerIntentDecisionBody,
  OwnerLinkRequest: OwnerLinkBody,
  OwnerUnlinkRequest: OwnerUnlinkBody,
  OwnerClientRevokeRequest: OwnerClientRevokeBody,
  OwnerEmptyRequest: OwnerEmptyBody,
  GatewaySourceCreateRequest: GatewaySourceCreateBody,
  GatewaySourceRotateRequest: GatewaySourceRotateBody,
  GatewaySourceEmptyRequest: GatewaySourceEmptyBody,
  SchedulingPolicyRequest: SchedulingPolicyBody,
  OwnerHistorySettingsRequest: OwnerHistorySettingsBody,
  OwnerHistoryDeleteRequest: OwnerHistoryDeleteBody,
  OwnerCostRequest: OwnerCostBody,
  WorkflowRequest: WorkflowBody,
  WorkflowReplaceRequest: WorkflowReplaceBody,
  CacheRuleRequest: CacheRuleBody,
  NewRestConnectionRequest: NewRestConnectionBody,
  OperationRequest: z.union([OperationInput, NewOperationsBody]),
  OperationReplaceRequest: OperationReplaceBody,
  EnvironmentRequest: NewEnvironmentBody,
  EnvironmentPatchRequest: EnvironmentPatch,
  EnvironmentCredentialRequest: EnvironmentCredentialBody,
  ImportPreviewRequest: ImportPreviewBody,
  ImportApplyRequest: ImportApplyBody,
  ImportCreateRequest: ImportCreateBody,
  RollbackRequest: RollbackBody,
  DraftCreateRequest: DraftCreateBody,
  DraftProposalRequest: DraftProposalBody,
  DraftSaveRequest: DraftSaveBody,
  NewWorkspaceRequest: WorkspaceInput,
  WorkspacePatchRequest: WorkspacePatch,
  NewWorkspaceMemberRequest: MemberInput,
  WorkspaceMemberPatchRequest: MemberPatch,
  NewShareRequest: ShareInput,
  SharePatchRequest: SharePatch,
  MemberCredentialRequest: MemberCredentialBody.safeExtend({ credential: S.CredentialInput }),
  NewDelegationRequest: DelegationInput,
  ShareOperationApproveRequest: OperationApproveBody,
};

const RESPONSE_SCHEMAS: Record<string, z.ZodType> = {
  ErrorCode: S.ErrorCode,
  ErrorEnvelope: S.ErrorEnvelope,
  DryRunResult: DryRunResult,
  OAuthErrorBody: S.OAuthErrorBody,
  GatewayErrorBody: S.GatewayErrorBody,
  RefreshSummary: S.RefreshSummary,
  OperationFailure: S.OperationFailure,
  ConnectionView: S.ConnectionView,
  OAuthGrantSummary: S.OAuthGrantSummary,
  ConnectionHealth: S.ConnectionHealth,
  ToolDetail: S.ToolDetail,
  ApprovalView: S.ApprovalView,
  PolicyView: S.PolicyView,
  ConnectionList: S.ConnectionList,
  ConnectionEnvelope: S.ConnectionEnvelope,
  HealthEnvelope: S.HealthEnvelope,
  ConnectionImpact: S.ConnectionImpact,
  ImpactEnvelope: S.ImpactEnvelope,
  ConnectionSetupResult: S.ConnectionSetupResult,
  ConnectionTestResult: S.ConnectionTestResult,
  ConnectionQuarantineResult: S.ConnectionQuarantineResult,
  OAuthRenewResult: S.OAuthRenewResult,
  RefreshResult: S.RefreshResult,
  ImportItem: S.ImportItem,
  ImportSummary: S.ImportSummary,
  ImportPreview: S.ImportPreview,
  ImportApplyResult: S.ImportApplyResult,
  ImportFailed: S.ImportFailed,
  OAuthStartResult: S.OAuthStartResult,
  OAuthCompleteResult: S.OAuthCompleteResult,
  ToolCatalogList: S.ToolCatalogList,
  ToolList: S.ToolList,
  ToolEnvelope: S.ToolEnvelope,
  CatalogItemView: S.CatalogItemView,
  CatalogItemList: S.CatalogItemList,
  CatalogItemEnvelope: S.CatalogItemEnvelope,
  ApprovalList: S.ApprovalList,
  ApprovalEnvelope: S.ApprovalEnvelope,
  ApprovalDetailEnvelope: S.ApprovalDetailEnvelope,
  EventTypeView: S.EventTypeView,
  EventTypeList: S.EventTypeList,
  EventSubscriptionView: S.EventSubscriptionView,
  EventSubscriptionList: S.EventSubscriptionList,
  EventSubscriptionEnvelope: S.EventSubscriptionEnvelope,
  EventSubscriptionCreated: S.EventSubscriptionCreated,
  DeviceGrantView: S.DeviceGrantView,
  IdentitySaltView: S.IdentitySaltView,
  DeviceGrantList: S.DeviceGrantList,
  DeviceStatusView: S.DeviceStatusView,
  DeviceSubmissionResult: S.DeviceSubmissionResult,
  EventDeliveryView: S.EventDeliveryView,
  EventDeliveryList: S.EventDeliveryList,
  PolicyList: S.PolicyList,
  PolicyEnvelope: S.PolicyEnvelope,
  ProfileView: S.ProfileView,
  ProfileList: S.ProfileList,
  ProfileEnvelope: S.ProfileEnvelope,
  JobView: S.JobView,
  JobList: S.JobList,
  JobEnvelope: S.JobEnvelope,
  SkillInstallationView: S.SkillInstallationView,
  SkillInstallationList: S.SkillInstallationList,
  SkillInstallationEnvelope: S.SkillInstallationEnvelope,
  KitSyncList: S.KitSyncList,
  ArtifactView: S.ArtifactView,
  TransferTarget: S.TransferTarget,
  ArtifactUsage: S.ArtifactUsage,
  ArtifactList: S.ArtifactList,
  ArtifactEnvelope: S.ArtifactEnvelope,
  ArtifactUploadResult: S.ArtifactUploadResult,
  ArtifactFinalizeResult: S.ArtifactFinalizeResult,
  ArtifactDownloadResult: S.ArtifactDownloadResult,
  ClientMetadataDocument: S.ClientMetadataDocument,
  CapabilitiesDocument,
  EmaOrgView: S.EmaOrgView,
  EmaIssuerView: S.EmaIssuerView,
  EmaClientView: S.EmaClientView,
  EmaPolicyView: S.EmaPolicyView,
  EmaLinkView: S.EmaLinkView,
  EmaConsent: S.EmaConsent,
  EmaConsentOffer: S.EmaConsentOffer,
  EmaLinkPreview: S.EmaLinkPreview,
  EmaLinkConsented: S.EmaLinkConsented,
  EmaGrantView: S.EmaGrantView,
  EmaOrgList: S.EmaOrgList,
  EmaOrgEnvelope: S.EmaOrgEnvelope,
  EmaOrgDetail: S.EmaOrgDetail,
  EmaOrgUpdated: S.EmaOrgUpdated,
  EmaOrgDeleted: S.EmaOrgDeleted,
  EmaRemoved: S.EmaRemoved,
  EmaIssuerEnvelope: S.EmaIssuerEnvelope,
  EmaIssuerRotation: S.EmaIssuerRotation,
  EmaClientCreated: S.EmaClientCreated,
  EmaPolicyEnvelope: S.EmaPolicyEnvelope,
  EmaPolicyUpdate: S.EmaPolicyUpdate,
  EmaLinkList: S.EmaLinkList,
  EmaOwnLinks: S.EmaOwnLinks,
  EmaLinkEnvelope: S.EmaLinkEnvelope,
  EmaLinkCreated: S.EmaLinkCreated,
  EmaLinkUpdate: S.EmaLinkUpdate,
  EmaGrantList: S.EmaGrantList,
  EmaGrantRevoked: S.EmaGrantRevoked,
  EmaTokenResponse: S.EmaTokenResponse,
  EmaTokenError: S.EmaTokenError,
  DiagnosticRecord: DiagnosticRecordSchema,
  ObservabilityConnectionHealth: ConnectionHealthItem,
  TelemetryStatus,
  ObservabilityOverview,
  TenantOverview,
  OperatorOverview,
  OperatorHealth,
  ErrorGroup,
  ErrorGroupList,
  LogPage,
  AuditPage,
  LogEnvelope,
  InvocationView,
  ObservabilityHealth,
  TracePage,
  TraceView,
  UsageReport,
  UsageToolPage,
  UsageExport,
  UsageDictionaryView,
  TelemetryControls,
  HealthSignal,
  InstanceHealthSignal: InstanceSignal,
  OwnerHealthSignal: OwnerSignal,
  HealthSnapshot,
  Incident,
  IncidentPage,
  IncidentEnvelope,
  AttentionRuleSettings,
  AttentionRulesPage,
  AttentionRuleEnvelope,
  DiagnosticsExport,
  DiagnosticsExportJob,
  DiagnosticsExportArtifact,
  DiagnosticsSnapshot,
  ShareView,
  ShareEnvelope,
  SharePage,
  ApprovalCard,
  ApprovalCardPage,
  ApprovalCardEnvelope,
  DecisionConfig,
  DecisionConfigView,
  DecisionProviderView,
  CapabilitySearchResult: SearchResultView,
  DecisionRouteResult: RouteResultView,
  DecisionTestResult: DecisionTestResultView,
  SubscriptionList,
  SubscriptionUsage,
  SubscriptionRefreshResult,
  SubscriptionDiagnosis,
  SubscriptionIntentResult,
  OwnerSubscriptionUsage,
  OwnerSubscriptionAccount,
  OwnerAccountList,
  OwnerBindingList,
  OwnerGrantList,
  OwnerIntentList,
  OwnerIntentReview,
  OwnerIntentDecision,
  OwnerBindingEnvelope,
  OwnerRefreshResult,
  OwnerGrantRevokeResult,
  OwnerClientRevokeResult,
  OwnerAccountDeleteResult,
  GatewaySourceList,
  GatewaySourceReadResult,
  GatewaySourceDeleteResult,
  SubscriptionSchedule,
  SchedulingPolicyView,
  OwnerHistorySettings,
  OwnerAccountHistory: OwnerAccountHistoryView,
  OwnerHistoryDeleteResult,
  OwnerCostResult,
  OwnerAlertList,
  WorkflowView,
  WorkflowList,
  WorkflowEnvelope,
  WorkflowSkillExport,
  WorkflowRunView,
  WorkflowRunStepView,
  WorkflowRunList,
  WorkflowRunDetail,
  CacheRuleView,
  CacheRuleEnvelope,
  ResponseCacheStats,
  ResponseCacheView,
  ResponseCachePurgeResult,
  OperationView,
  OperationList,
  OperationEnvelope,
  OperationsAddResult,
  OperationReplaceResult,
  EnvironmentView,
  EnvironmentList,
  EnvironmentEnvelope,
  EnvironmentChangeResult,
  CollectionDocument,
  Omission,
  CollectionDiffView,
  CollectionImportPreview,
  CollectionImportResult,
  VersionSummary,
  VersionList,
  VersionEnvelope,
  VersionDiffResult,
  RollbackResult,
  OpenApiCollectionDocument,
  CollectionExport: z.union([CollectionDocument, OpenApiCollectionDocument]),
  HistoryEntry,
  HistoryPage,
  HistoryEntryEnvelope,
  HistoryComparison,
  HistorySettings,
  CollectionPolicy,
  DraftView,
  DraftList,
  DraftProposal,
  WorkspaceView,
  WorkspaceList,
  WorkspaceEnvelope,
  WorkspaceMemberView: MemberView,
  WorkspaceMemberList,
  WorkspaceMemberEnvelope,
  ApiShareView,
  ApiShareList,
  ApiShareEnvelope,
  MemberCredentials: MemberCredentialsView,
  DelegationView,
  DelegationList,
  DelegationEnvelope,
  WorkspaceApprovalView,
  WorkspaceApprovalList,
  WorkspaceApprovalEnvelope,
  WorkspaceApprovalDetailEnvelope,
};

/** Error codes grouped by HTTP status, from a `{code: status}` table such as FLOW_STATUS. */
function byStatus(table: Record<string, number>, only?: readonly string[]): Record<number, string[]> {
  const out: Record<number, string[]> = {};
  for (const [code, status] of Object.entries(table)) {
    if (only && !only.includes(code)) continue;
    out[status] ??= [];
    out[status].push(code);
  }
  return out;
}

const fromFailures = (table: Record<string, readonly [number, string]>) =>
  byStatus(Object.fromEntries(Object.entries(table).map(([code, [status]]) => [code, status])));

function merge(...tables: Record<number, readonly string[]>[]): Record<number, string[]> {
  const out: Record<number, string[]> = {};
  for (const table of tables) {
    for (const [status, codes] of Object.entries(table)) {
      const key = Number(status);
      out[key] = [...new Set([...(out[key] ?? []), ...codes])];
    }
  }
  return out;
}

/** Profile store refusals by status, restricted to the ones an operation can meet. */
const profileFailures = (only: readonly (keyof typeof PROFILE_WRITE_FAILURES)[]) =>
  byStatus(Object.fromEntries(Object.entries(PROFILE_WRITE_FAILURES).map(([code, [status]]) => [code, status])), only);

const UPSTREAM_502 = S.UPSTREAM_CODES.filter((code) => code !== 'renewal_busy');

/** The durable-audit answer of a change that commits only with its audit record. */
const DURABLE_AUDIT =
  'The change commits in one transaction with its audit record. When that transaction fails for any reason (the audit record or the change itself), nothing is applied and the call answers 503 `audit_unavailable` (a plain database failure here answered 500 `internal_error` before).';
const AUDIT_503 = { 503: ['audit_unavailable'] } as const;
const EVENTS_ONLY = 'Mounted only when the instance sets `MCP_EVENTS_ENABLED=true`; otherwise answered with 404.';

const OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/capabilities',
    operationId: 'getCapabilities',
    tag: 'capabilities',
    summary:
      'What this instance serves: protocol versions, extensions, tools, resources, prompts and completions, OAuth and telemetry',
    description:
      'Public and read-only; answered on every instance, whatever modules are enabled. Holds no secret and no per-caller data.',
    access: 'public',
    ok: { 200: 'CapabilitiesDocument' },
  },
  {
    method: 'get',
    path: '/connections',
    operationId: 'listConnections',
    tag: 'connections',
    summary: "List the caller's upstream connections",
    fields: true,
    access: 'manage',
    query: ['connectionKind', 'limit', 'offset'],
    ok: { 200: 'ConnectionList' },
  },
  {
    method: 'post',
    path: '/connections',
    operationId: 'createConnection',
    tag: 'connections',
    summary: 'Add an upstream MCP server, then test it and read its tool catalog',
    description: `At most ${MAX_CONNECTIONS_PER_OWNER} connections per owner. The URL must be a public HTTPS destination. The credential is sealed and never returned. With \`API_VAULT_ENABLED=true\` a body with \`kind: "rest"\` adds a REST connection instead (the \`NewRestConnectionRequest\` schema: an environment, a \`none\`, \`bearer\`, \`basic\` or \`api_key\` credential and up to ${API_VAULT_LIMITS.maxOperationsPerRequest} operations), whose catalog is built from its stored operations and which never contacts the upstream on creation; with the flag off such a body is refused with \`invalid_request\`. ${DURABLE_AUDIT}`,
    dryRun: true,
    access: 'manage',
    body: 'NewConnectionRequest',
    ok: { 201: 'ConnectionSetupResult' },
    errors: {
      400: [
        'invalid_credential',
        'invalid_name',
        'invalid_url',
        'invalid_operation',
        'invalid_environment',
        ...S.DESTINATION_CODES,
      ],
      409: ['limit_reached', 'name_taken'],
      ...AUDIT_503,
    },
  },
  {
    method: 'get',
    path: '/connections/{id}',
    operationId: 'getConnection',
    tag: 'connections',
    summary: 'Read one connection',
    fields: true,
    access: 'manage',
    ok: { 200: 'ConnectionEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'patch',
    path: '/connections/{id}',
    operationId: 'updateConnection',
    tag: 'connections',
    summary:
      "Enable or disable a connection, trust its upstream's tool annotations, opt it into MCP Apps view federation, or replace its credential (which re-tests it)",
    description: `Without a credential the response is \`{connection}\`; with one, or with a changed \`appsFederation\` while \`MCP_APPS_FEDERATION_ENABLED\` is on and the connection is enabled, it adds the test and refresh outcome (\`catalog\` or \`error\`). Only a person may turn \`appsFederation\` on. ${DURABLE_AUDIT} A replaced credential revokes the old OAuth grant first, best effort, which a failed transaction does not restore; repeat the request. A REST connection's credential replacement is refused with \`version_stale\` when its active environment, or the secret that environment sends, changed while the replacement decided which approvals to forget; repeat the request.`,
    dryRun: true,
    access: 'manage',
    body: 'ConnectionPatchRequest',
    ok: { 200: 'ConnectionSetupResult' },
    errors: {
      400: ['invalid_credential'],
      403: ['principal_not_allowed'],
      404: ['not_found'],
      409: ['version_stale'],
      ...AUDIT_503,
    },
  },
  {
    method: 'delete',
    path: '/connections/{id}',
    operationId: 'deleteConnection',
    tag: 'connections',
    summary: 'Delete a connection with its credential, catalog, policies and approvals',
    description: `An OAuth grant is revoked at its authorization server first, best effort (RFC 7009). ${DURABLE_AUDIT}`,
    dryRun: true,
    access: 'manage',
    ok: { 204: null },
    errors: { 404: ['not_found'], ...AUDIT_503 },
  },
  {
    method: 'get',
    path: '/connections/{id}/health',
    operationId: 'getConnectionHealth',
    tag: 'connections',
    summary: 'Secret-free health of one connection; never contacts the upstream',
    access: 'manage',
    ok: { 200: 'HealthEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/connections/{id}/impact',
    operationId: 'getConnectionImpact',
    tag: 'connections',
    summary:
      'Monitored health, catalog freshness and the approved tools the upstream removed or changed, with the profiles and skills that depend on them',
    description:
      'Mounted only when the instance sets `GATEWAY_MONITORING_ENABLED=true`; otherwise answered with 404. Read-only and secret-free: never contacts the upstream, calls a tool, applies a schema or changes anything. Approve a reviewed fingerprint with `PATCH /connections/{id}/tools/{name}`, or disable a tool you no longer need; the `breaking_change` incident then recovers.',
    access: 'manage',
    ok: { 200: 'ImpactEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'post',
    path: '/connections/{id}/test',
    operationId: 'testConnection',
    tag: 'connections',
    summary: 'Health check: initialize plus one tools/list page; never calls a tool or changes the catalog',
    description: 'An upstream failure answers 200 with `ok: false` and its code in `error`.',
    access: 'manage',
    ok: { 200: 'ConnectionTestResult' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'post',
    path: '/connections/{id}/refresh',
    operationId: 'refreshConnection',
    tag: 'connections',
    summary:
      "Re-read the upstream's tool catalog and the first page of its resources, resource templates and prompts; changed items are quarantined",
    access: 'manage',
    ok: { 200: 'RefreshResult' },
    errors: { 404: ['not_found'], 502: [...UPSTREAM_502, 'internal_error'], 503: ['renewal_busy'] },
  },
  {
    method: 'post',
    path: '/connections/{id}/quarantine',
    operationId: 'quarantineConnection',
    tag: 'connections',
    summary:
      'Quarantine every tool, resource and prompt of a connection until each reviewed definition is approved again',
    description: `Each approval is replaced by a hold (\`hold: connection\`), and \`autoApproveContent\` is turned off, so agents can neither discover nor call anything of the connection; tools it lists for the first time are held too while any of its tools stays held. Release an item by approving its reviewed current fingerprint (\`PATCH /connections/{id}/tools/{name}\` with \`approve\`, \`POST /resources/approve\`, \`POST /prompts/approve\`); the gateway never releases a definition nobody reviewed. Nothing is deleted and the connection stays enabled; disable it to stop its health checks and refreshes too. A connection with no catalogued tool has none to hold, so tools it lists later follow the instance's approval rule. ${DURABLE_AUDIT}`,
    access: 'manage',
    ok: { 200: 'ConnectionQuarantineResult' },
    errors: { 404: ['not_found'], ...AUDIT_503 },
  },
  {
    method: 'post',
    path: '/connections/import/preview',
    operationId: 'previewImport',
    tag: 'import',
    summary: 'Plan an import of an MCP client config without changing anything',
    access: 'manage',
    body: 'ImportRequest',
    ok: { 200: 'ImportPreview' },
    errors: { 400: ['invalid_config'] },
  },
  {
    method: 'post',
    path: '/connections/import/apply',
    operationId: 'applyImport',
    tag: 'import',
    summary: 'Re-plan the import on the server and create the planned connections',
    description: 'A failed write answers 503 with the `ImportFailed` body, whose items say which connections exist.',
    access: 'manage',
    body: 'ImportRequest',
    ok: { 200: 'ImportApplyResult' },
    errors: { 400: ['invalid_config'], 503: ['import_failed'] },
  },
  {
    method: 'post',
    path: '/connections/{id}/oauth/start',
    operationId: 'startConnectionOAuth',
    tag: 'oauth',
    summary: "Discover the upstream's authorization server and return the URL to open in a browser",
    access: 'manage',
    body: 'OAuthStartRequest',
    ok: { 200: 'OAuthStartResult' },
    errors: merge(
      byStatus(FLOW_STATUS, [
        'blocked_destination',
        'client_required',
        'unsupported_server',
        'too_many_pending',
        'invalid_client',
        'unauthorized_client',
        'discovery_failed',
        'client_registration_failed',
        'issuer_mismatch',
      ]),
      { 404: ['not_found'], 409: ['oauth_not_supported'], 429: ['rate_limited'] },
    ),
    buckets: ['oauth_start'],
  },
  {
    method: 'post',
    path: '/connections/{id}/oauth/renew',
    operationId: 'renewConnectionOAuth',
    tag: 'oauth',
    summary: "Renew the connection's OAuth grant now with its refresh token",
    description:
      "A grant that cannot be renewed (none stored, no refresh token, or refused for good by its authorization server, which drops the refresh token) answers 409 `authorization_required`: reconnect with `POST /connections/{id}/oauth/start`. A renewal the authorization server fails answers 502 `renewal_failed` and sets the connection's `lastError`, also when the current access token is still usable (it stays in use until it expires). A stored renewal is recorded as `gateway.connection.renew` with security retention, best effort like every renewal, since the authorization server has already issued the new token; a refusal or failure is recorded durably as `gateway.connection.oauth.renew`, and answers 503 `audit_unavailable` when that record cannot be stored.",
    access: 'manage',
    ok: { 200: 'OAuthRenewResult' },
    errors: {
      404: ['not_found'],
      409: ['not_oauth', 'authorization_required'],
      502: ['renewal_failed'],
      503: ['renewal_busy', 'audit_unavailable'],
    },
  },
  {
    method: 'post',
    path: '/connections/{id}/oauth/complete',
    operationId: 'completeConnectionOAuth',
    tag: 'oauth',
    summary: 'Redeem the confirmation code from the callback page, store the grant and test the connection',
    access: 'manage',
    body: 'OAuthCompleteRequest',
    ok: { 200: 'OAuthCompleteResult' },
    errors: merge(
      byStatus(FLOW_STATUS, [
        'invalid_state',
        'authorization_denied',
        'token_request_failed',
        'invalid_grant',
        'invalid_client',
        'unauthorized_client',
        'issuer_mismatch',
      ]),
      { 404: ['not_found'] },
    ),
  },
  {
    method: 'get',
    path: '/tools',
    operationId: 'listManagedTools',
    tag: 'tools',
    summary: "Search the caller's cached tool definitions across connections",
    description:
      'Includes held, disabled and stale tools. Matches a literal substring in connection name, tool name, title, description or input/output schema (ASCII case insensitive). An unknown connection returns an empty page. No upstream requests.',
    access: 'manage',
    query: ['toolSearch', 'connectionId', 'toolRisk', 'toolState', 'toolLimit', 'offset'],
    ok: { 200: 'ToolCatalogList' },
  },
  {
    method: 'get',
    path: '/connections/{id}/tools',
    operationId: 'listConnectionTools',
    tag: 'tools',
    summary: "List a connection's catalogued tools",
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'ToolList' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'patch',
    path: '/connections/{id}/tools/{name}',
    operationId: 'updateConnectionTool',
    tag: 'tools',
    summary: 'Enable or disable a tool, approve the fingerprint you reviewed, or quarantine it',
    description: `\`quarantine: true\` replaces the tool's approval with a hold (\`hold: tool\`): agents can neither discover nor call it, through every refresh (also while the upstream stops listing it or lists it app-only), until a person approves its reviewed current fingerprint again (a service principal may quarantine but never approve). \`approve\` and \`quarantine\` cannot be combined. A REST operation cannot be approved through the client that last changed what it sends (the operation, its environments or its credential): \`separation_of_duties\`. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'ToolPatchRequest',
    ok: { 200: 'ToolEnvelope' },
    errors: {
      ...fromFailures(UPDATE_FAILURES),
      403: ['principal_not_allowed', 'separation_of_duties'],
      ...AUDIT_503,
    },
  },
  {
    method: 'get',
    path: '/resources',
    operationId: 'listCatalogResources',
    tag: 'resources',
    summary: "List the stored resources and resource templates of the caller's connections, in every state",
    description: `\`connectionId\` limits the list to one of the caller's connections (404 when it is not one). A refresh stores at most ${MAX_CATALOG_ITEMS_PER_LIST} items per connection and kind.`,
    access: 'manage',
    query: ['connectionId', 'limit', 'offset'],
    ok: { 200: 'CatalogItemList' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'post',
    path: '/resources/approve',
    operationId: 'approveCatalogResource',
    tag: 'resources',
    summary: 'Approve the fingerprint you reviewed for one resource or resource template, clearing its quarantine',
    description: DURABLE_AUDIT,
    access: 'manage',
    body: 'ResourceApprovalRequest',
    ok: { 200: 'CatalogItemEnvelope' },
    errors: { ...fromFailures(CATALOG_ITEM_FAILURES), 403: ['principal_not_allowed'], ...AUDIT_503 },
  },
  {
    method: 'get',
    path: '/prompts',
    operationId: 'listCatalogPrompts',
    tag: 'prompts',
    summary: "List the stored prompts of the caller's connections, in every state",
    description: `\`connectionId\` limits the list to one of the caller's connections (404 when it is not one). A refresh stores at most ${MAX_CATALOG_ITEMS_PER_LIST} prompts per connection.`,
    access: 'manage',
    query: ['connectionId', 'limit', 'offset'],
    ok: { 200: 'CatalogItemList' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'post',
    path: '/prompts/approve',
    operationId: 'approveCatalogPrompt',
    tag: 'prompts',
    summary: 'Approve the fingerprint you reviewed for one prompt, clearing its quarantine',
    description: DURABLE_AUDIT,
    access: 'manage',
    body: 'PromptApprovalRequest',
    ok: { 200: 'CatalogItemEnvelope' },
    errors: { ...fromFailures(CATALOG_ITEM_FAILURES), 403: ['principal_not_allowed'], ...AUDIT_503 },
  },
  {
    method: 'get',
    path: '/approvals',
    operationId: 'listApprovals',
    tag: 'approvals',
    summary: "List the caller's approval requests",
    description: `At most ${MAX_PENDING_APPROVALS_PER_OWNER} approvals wait for a decision per owner.`,
    access: 'manage',
    query: ['status', 'limit', 'offset'],
    ok: { 200: 'ApprovalList' },
  },
  {
    method: 'get',
    path: '/approvals/{id}',
    operationId: 'getApproval',
    tag: 'approvals',
    summary: 'Read one approval with what it decides: the connection, the tool and, while pending, the arguments',
    description:
      'The approval page reads this before a person decides. Arguments are kept sealed with the deployment data key, with credential-like values redacted, and cleared once the approval is decided or consumed. Only a person acting directly sees them, and each such read is audited.',
    access: 'manage',
    ok: { 200: 'ApprovalDetailEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'post',
    path: '/approvals/{id}/decision',
    operationId: 'decideApproval',
    tag: 'approvals',
    summary: 'Approve or deny one exact tool call, from a client other than the one that asked',
    access: 'manage',
    description: DURABLE_AUDIT,
    body: 'ApprovalDecisionRequest',
    ok: { 200: 'ApprovalEnvelope' },
    errors: merge(fromFailures(DECISION_FAILURES), AUDIT_503),
  },
  {
    method: 'get',
    path: '/policies',
    operationId: 'listPolicies',
    tag: 'policies',
    summary: "List the caller's policy rules",
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'PolicyList' },
  },
  {
    method: 'post',
    path: '/policies',
    operationId: 'createPolicy',
    tag: 'policies',
    summary: 'Add a user, connection or tool level allow, deny or approve rule',
    description: `At most ${MAX_POLICIES_PER_OWNER} policies per owner. A service principal may add deny and approve rules but not allow rules. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'PolicyRequest',
    ok: { 201: 'PolicyEnvelope' },
    errors: {
      400: ['invalid_target'],
      403: ['principal_not_allowed'],
      409: ['limit_reached'],
      503: ['audit_unavailable'],
    },
  },
  {
    method: 'delete',
    path: '/policies/{id}',
    operationId: 'deletePolicy',
    tag: 'policies',
    summary: 'Delete a policy rule',
    description: DURABLE_AUDIT,
    access: 'manage',
    ok: { 204: null },
    errors: { 404: ['not_found'], ...AUDIT_503 },
  },
  {
    method: 'get',
    path: '/jobs',
    operationId: 'listJobs',
    tag: 'jobs',
    summary: "List the caller's unexpired background jobs, newest first",
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'JobList' },
  },
  {
    method: 'post',
    path: '/jobs',
    operationId: 'createJob',
    tag: 'jobs',
    summary: 'Start a background job; reuse an idempotency key to retry the creation safely',
    description: `Answers 202 with a new job, or 200 with the job an earlier request with the same \`idempotencyKey\` created for this token's subject, client and grant. At most ${MAX_ACTIVE_JOBS_PER_OWNER} jobs run per owner; a job and its result are kept ${JOB_TTL_MS / 60_000} minutes. Poll \`GET /jobs/{id}\`.`,
    access: 'manage',
    body: 'NewJobRequest',
    ok: { 200: 'JobEnvelope', 202: 'JobEnvelope' },
    errors: { 404: ['not_found'], 409: ['connection_disabled', 'limit_reached', 'idempotency_conflict'] },
  },
  {
    method: 'get',
    path: '/jobs/{id}',
    operationId: 'getJob',
    tag: 'jobs',
    summary: 'Read one job with its result or error',
    description: 'A job whose connection was deleted reads as not found.',
    access: 'manage',
    ok: { 200: 'JobEnvelope' },
    errors: { 404: ['not_found'], 410: ['job_expired'] },
  },
  {
    method: 'post',
    path: '/jobs/{id}/cancel',
    operationId: 'cancelJob',
    tag: 'jobs',
    summary: 'Request cancellation of a running job',
    description:
      'Cancellation is cooperative: a job no runtime holds is cancelled at once, a running one stops its attempt and may still end completed when its work had already finished. Nothing an attempt already changed is undone.',
    access: 'manage',
    ok: { 200: 'JobEnvelope' },
    errors: { 404: ['not_found'], 409: ['job_finished'], 410: ['job_expired'] },
  },
  {
    method: 'get',
    path: '/skills/library',
    operationId: 'listLibrarySkills',
    tag: 'skill-library',
    summary: "List the SkillX packages in the caller's skill library",
    description:
      "Installed packages are served to the token subject's own MCP sessions next to the instance's skills, which win any URI collision. Every library operation answers 404 `skill_library_unavailable` while SKILL_LIBRARY_ENABLED is off.",
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'SkillInstallationList' },
    errors: { 404: ['skill_library_unavailable'] },
  },
  {
    method: 'get',
    path: '/skills/library/kits',
    operationId: 'listKitSkills',
    tag: 'skill-library',
    summary: "List the caller's synced paid AgentKit kit skills",
    description:
      'Kits the caller owns are synced from agentkit.best entitlement leases and served to the caller only. Answers 404 `kit_skills_unavailable` while KIT_SKILLS_ENABLED is off.',
    access: 'manage',
    ok: { 200: 'KitSyncList' },
    errors: { 404: ['kit_skills_unavailable'] },
  },
  {
    method: 'post',
    path: '/skills/library/kits',
    operationId: 'syncKitSkills',
    tag: 'skill-library',
    summary: "Sync the caller's paid AgentKit kit skills now",
    description:
      'Asks agentkit.best again which kit releases the caller may lease, leases the newest bound release of each owned kit and syncs its skills. A kit no longer owned loses its skills. Kit skills also sync on their own when a listing finds the last sync older than 15 minutes.',
    access: 'manage',
    ok: { 200: 'KitSyncList' },
    errors: {
      403: ['entitlement_required'],
      404: ['kit_skills_unavailable'],
      429: ['rate_limited'],
      503: ['kit_skills_unavailable'],
    },
  },
  {
    method: 'post',
    path: '/skills/library',
    operationId: 'installLibrarySkill',
    tag: 'skill-library',
    summary: 'Install a verified SkillX release, or move an installed package to it',
    description: `Answers 201 when the library changed and 200 when already pinned to that release. Set \`createOnly\` to refuse an existing installation, even on concurrent requests. Pass \`expectedDigest\` to bind the change to the reviewed release. Either failed precondition returns 409. At most ${MAX_LIBRARY_PACKAGES} packages per owner. Paid AgentKit kit releases are refused with 403 \`entitlement_required\`.`,
    access: 'manage',
    body: 'InstallSkillRequest',
    ok: { 200: 'SkillInstallationEnvelope', 201: 'SkillInstallationEnvelope' },
    errors: {
      400: ['invalid_request'],
      403: ['entitlement_required'],
      404: ['not_found', 'skill_library_unavailable'],
      409: ['conflict', 'limit_reached'],
      422: ['release_unusable'],
      503: ['registry_unavailable'],
    },
  },
  {
    method: 'get',
    path: '/skills/library/{publisher}/{slug}',
    operationId: 'getLibrarySkill',
    tag: 'skill-library',
    summary: 'Read one installed package',
    access: 'manage',
    ok: { 200: 'SkillInstallationEnvelope' },
    errors: {
      400: ['invalid_request'],
      403: ['entitlement_required'],
      404: ['not_found', 'skill_library_unavailable'],
    },
  },
  {
    method: 'patch',
    path: '/skills/library/{publisher}/{slug}',
    operationId: 'patchLibrarySkill',
    tag: 'skill-library',
    summary: "Enable or disable an installed package for the caller's MCP sessions",
    access: 'manage',
    body: 'SkillPatchRequest',
    ok: { 200: 'SkillInstallationEnvelope' },
    errors: {
      400: ['invalid_request'],
      403: ['entitlement_required'],
      404: ['not_found', 'skill_library_unavailable'],
      409: ['conflict'],
    },
  },
  {
    method: 'post',
    path: '/skills/library/{publisher}/{slug}/update',
    operationId: 'updateLibrarySkill',
    tag: 'skill-library',
    summary: 'Move an installed package to another verified release, by default the latest stable one',
    description: `Pass \`expectedDigest\` to refuse a different release digest with 409. The release it leaves is kept for rollback; the ${LIBRARY_RETAINED_VERSIONS} most recent earlier pins are kept.`,
    access: 'manage',
    body: 'SkillUpdateRequest',
    ok: { 200: 'SkillInstallationEnvelope' },
    errors: {
      400: ['invalid_request'],
      403: ['entitlement_required'],
      404: ['not_found', 'skill_library_unavailable'],
      409: ['conflict'],
      422: ['release_unusable'],
      503: ['registry_unavailable'],
    },
  },
  {
    method: 'post',
    path: '/skills/library/{publisher}/{slug}/rollback',
    operationId: 'rollbackLibrarySkill',
    tag: 'skill-library',
    summary: 'Pin an installed package back to its most recent earlier release',
    access: 'manage',
    body: 'SkillRollbackRequest',
    ok: { 200: 'SkillInstallationEnvelope' },
    errors: {
      400: ['invalid_request'],
      403: ['entitlement_required'],
      404: ['not_found', 'skill_library_unavailable'],
      409: ['conflict'],
      422: ['release_unusable'],
      503: ['registry_unavailable'],
    },
  },
  {
    method: 'delete',
    path: '/skills/library/{publisher}/{slug}',
    operationId: 'uninstallLibrarySkill',
    tag: 'skill-library',
    summary: 'Remove a package from the library',
    description: 'Pass `revision` to refuse the removal when the package changed since it was read.',
    access: 'manage',
    query: ['revision'],
    ok: { 204: null },
    errors: {
      400: ['invalid_request'],
      403: ['entitlement_required'],
      404: ['not_found', 'skill_library_unavailable'],
      409: ['conflict'],
    },
  },
  {
    method: 'get',
    path: '/artifacts',
    operationId: 'listArtifacts',
    tag: 'artifacts',
    summary: "List the caller's live artifacts, newest first, with quota usage",
    description:
      'Every artifact of the token subject, whichever client created it. Every artifact operation answers 404 `artifacts_unavailable` while ARTIFACTS_ENABLED is off or no storage is bound.',
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'ArtifactList' },
    errors: { 404: ['artifacts_unavailable'] },
  },
  {
    method: 'post',
    path: '/artifacts',
    operationId: 'createArtifactUpload',
    tag: 'artifacts',
    summary: 'Reserve an artifact and get its upload target',
    description: `PUT the exact bytes to the target within ${UPLOAD_INTENT_TTL_MS / 60_000} minutes, then finalize; an upload never finalized expires. At most ${MAX_ARTIFACTS_PER_OWNER} artifacts and ${MAX_ARTIFACT_BYTES_PER_OWNER / (1024 * 1024)} MiB per owner; the size limit is ARTIFACTS_MAX_BYTES. Retention after finalize defaults to ${DEFAULT_ARTIFACT_TTL_S / 3600} hours.`,
    access: 'manage',
    body: 'NewArtifactRequest',
    ok: { 201: 'ArtifactUploadResult' },
    errors: { 404: ['artifacts_unavailable'], 409: ['artifact_quota_exceeded'], 413: ['artifact_too_large'] },
  },
  {
    method: 'post',
    path: '/artifacts/pull',
    operationId: 'pullArtifact',
    tag: 'artifacts',
    summary: 'Fetch an https URL on an allowed transfer host into a new artifact',
    description:
      'Only hosts in ARTIFACTS_TRANSFER_HOSTS, on public addresses, without credentials or redirects, up to ARTIFACTS_MAX_BYTES. Only the source host is kept in the metadata.',
    access: 'manage',
    body: 'PullArtifactRequest',
    ok: { 201: 'ArtifactEnvelope' },
    errors: {
      403: ['transfer_host_not_allowed'],
      404: ['artifacts_unavailable'],
      409: ['artifact_quota_exceeded'],
      413: ['artifact_too_large'],
      422: ['artifact_refused'],
      502: ['transfer_failed'],
    },
  },
  {
    method: 'get',
    path: '/artifacts/{id}',
    operationId: 'getArtifact',
    tag: 'artifacts',
    summary: "Read one artifact's metadata",
    access: 'manage',
    ok: { 200: 'ArtifactEnvelope' },
    errors: { 404: ['artifacts_unavailable', 'not_found'] },
  },
  {
    method: 'delete',
    path: '/artifacts/{id}',
    operationId: 'deleteArtifact',
    tag: 'artifacts',
    summary: 'Delete an artifact; it stops serving at once and its bytes are removed',
    access: 'manage',
    ok: { 204: null },
    errors: { 404: ['artifacts_unavailable', 'not_found', 'artifact_not_found'] },
  },
  {
    method: 'post',
    path: '/artifacts/{id}/finalize',
    operationId: 'finalizeArtifact',
    tag: 'artifacts',
    summary: 'Verify an uploaded artifact (size, SHA-256, content) and settle it as ready or quarantined',
    description:
      'Idempotent: a repeated call answers the settled artifact with `alreadyFinalized: true`. Executables are refused and removed; archives, active markup and type mismatches are quarantined and never served.',
    access: 'manage',
    ok: { 200: 'ArtifactFinalizeResult' },
    errors: {
      404: ['artifacts_unavailable', 'not_found', 'artifact_not_found'],
      409: ['artifact_not_uploaded'],
      422: ['artifact_integrity_failed', 'artifact_refused'],
    },
  },
  {
    method: 'post',
    path: '/artifacts/{id}/download',
    operationId: 'createArtifactDownload',
    tag: 'artifacts',
    summary: 'Issue a short-lived download target for a ready artifact',
    description: `The target is valid for ${DOWNLOAD_INTENT_TTL_MS / 60_000} minutes and authorizes whoever holds it; the artifact is re-checked on every download.`,
    access: 'manage',
    ok: { 200: 'ArtifactDownloadResult' },
    errors: { 404: ['artifacts_unavailable', 'not_found'], 409: ['artifact_not_ready'] },
  },
  {
    method: 'put',
    path: '/artifact-transfers/{id}',
    operationId: 'uploadArtifactBytes',
    tag: 'artifact-transfers',
    summary: 'Upload the bytes of a pending artifact (authorized by its upload intent)',
    description: `No bearer token: the \`${INTENT_HEADER}\` header from the upload target authorizes this one artifact. The body must have exactly the declared size and digest; executables are refused. A failed upload may be retried with the same intent; a successful one uses it up. Transfer requests count against a per-owner limit (429 with Retry-After).`,
    access: 'intent',
    body: 'binary',
    ok: { 200: 'ArtifactEnvelope' },
    errors: {
      401: ['invalid_intent'],
      404: ['artifacts_unavailable', 'artifact_not_found'],
      409: ['artifact_upload_used'],
      413: ['artifact_too_large'],
      422: ['artifact_size_mismatch', 'artifact_digest_mismatch', 'artifact_refused'],
      429: ['rate_limited'],
      503: ['storage_unavailable', 'gateway_unavailable'],
    },
  },
  {
    method: 'get',
    path: '/artifact-transfers/{id}',
    operationId: 'downloadArtifactBytes',
    tag: 'artifact-transfers',
    summary: 'Download the bytes of a ready artifact (authorized by its download intent)',
    description: `No bearer token: the \`${INTENT_HEADER}\` header from the download target authorizes this one artifact until it expires. Served as an attachment with \`Content-Security-Policy: default-src 'none'; sandbox\`, \`X-Content-Type-Options: nosniff\` and, when known, \`ETag\` and \`Repr-Digest\`. Each GET counts against a per-owner limit (429 with Retry-After); the first successful GET of an intent is audited.`,
    access: 'intent',
    ok: { 200: 'binary' },
    errors: {
      401: ['invalid_intent'],
      404: ['artifacts_unavailable', 'artifact_not_found'],
      409: ['artifact_not_ready'],
      429: ['rate_limited'],
      503: ['storage_unavailable', 'gateway_unavailable'],
    },
  },
  {
    method: 'get',
    path: '/profiles',
    operationId: 'listProfiles',
    tag: 'profiles',
    summary: "List the caller's exposure profiles and the one MCP requests use now",
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'ProfileList' },
  },
  {
    method: 'post',
    path: '/profiles',
    operationId: 'createProfile',
    tag: 'profiles',
    summary: 'Add an exposure profile; `isDefault: true` makes it the one default',
    description: `At most ${MAX_PROFILES_PER_OWNER} profiles per owner. A refused create never moves the default.`,
    access: 'manage',
    body: 'NewProfileRequest',
    ok: { 201: 'ProfileEnvelope' },
    errors: merge({ 400: ['invalid_name', 'invalid_target'] }, profileFailures(['name_taken', 'limit_reached'])),
  },
  {
    method: 'get',
    path: '/profiles/{id}',
    operationId: 'getProfile',
    tag: 'profiles',
    summary: 'Read one exposure profile',
    access: 'manage',
    ok: { 200: 'ProfileEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'patch',
    path: '/profiles/{id}',
    operationId: 'updateProfile',
    tag: 'profiles',
    summary: 'Change an exposure profile; only the lists being written are checked against your connections',
    description:
      'Demoting the default returns the owner to the built-in hybrid default, which reaches every connection. With `revision` (the value last read) the change applies only while the profile still has it, else 409 `conflict` and nothing changed.',
    access: 'manage',
    body: 'ProfilePatchRequest',
    ok: { 200: 'ProfileEnvelope' },
    errors: merge(
      { 400: ['invalid_name', 'invalid_target'] },
      profileFailures(['not_found', 'name_taken', 'conflict']),
    ),
  },
  {
    method: 'delete',
    path: '/profiles/{id}',
    operationId: 'deleteProfile',
    tag: 'profiles',
    summary: 'Delete an exposure profile',
    description:
      'Deleting the default returns the owner to the built-in hybrid default, which reaches every connection.',
    access: 'manage',
    ok: { 204: null },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/events/types',
    operationId: 'listEventTypes',
    tag: 'events',
    summary: 'The MCP Events catalog: each event type, its version and payload fields',
    description: EVENTS_ONLY,
    access: 'manage',
    ok: { 200: 'EventTypeList' },
  },
  {
    method: 'get',
    path: '/events/subscriptions',
    operationId: 'listEventSubscriptions',
    tag: 'events',
    summary: "List the caller's webhook subscriptions, URLs redacted to scheme, host and port (never their secrets)",
    description: EVENTS_ONLY,
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'EventSubscriptionList' },
  },
  {
    method: 'post',
    path: '/events/subscriptions',
    operationId: 'createEventSubscription',
    tag: 'events',
    summary: 'Register a webhook; answers its signing secret and full URL once. It delivers nothing until verified',
    description: `${EVENTS_ONLY} Needs a person's own token: a service principal or a delegated actor gets principal_not_allowed. The URL must be https, carry no credentials or fragment, and resolve only to public addresses that are not this gateway. At most ${MAX_SUBSCRIPTIONS_PER_OWNER} subscriptions per owner.`,
    access: 'manage',
    body: 'NewEventSubscriptionRequest',
    ok: { 201: 'EventSubscriptionCreated' },
    errors: merge(
      { 400: ['invalid_url', ...S.DESTINATION_CODES] },
      byStatus(EVENT_ROUTE_FAILURES, ['principal_not_allowed', 'limit_reached']),
    ),
  },
  {
    method: 'get',
    path: '/events/subscriptions/{id}',
    operationId: 'getEventSubscription',
    tag: 'events',
    summary: 'One webhook subscription, its URL redacted to scheme, host and port',
    description: EVENTS_ONLY,
    access: 'manage',
    ok: { 200: 'EventSubscriptionEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'post',
    path: '/events/subscriptions/{id}/verify',
    operationId: 'verifyEventSubscription',
    tag: 'events',
    summary: 'Send the signed verification challenge; the endpoint must echo it to activate the subscription',
    description: `${EVENTS_ONLY} Needs a person's own token: a service principal or a delegated actor gets principal_not_allowed. POSTs \`{"type":"verification","challenge":"<nonce>"}\` signed like a delivery, without following redirects, and expects a 2xx JSON answer \`{"challenge":"<nonce>"}\`. An active subscription is answered as it is.`,
    access: 'manage',
    ok: { 200: 'EventSubscriptionEnvelope' },
    errors: merge(
      { 404: ['not_found'] },
      byStatus(EVENT_ROUTE_FAILURES, ['principal_not_allowed', 'challenge_failed']),
    ),
  },
  {
    method: 'delete',
    path: '/events/subscriptions/{id}',
    operationId: 'deleteEventSubscription',
    tag: 'events',
    summary: 'Delete a webhook subscription; its waiting deliveries are cancelled',
    description: `${EVENTS_ONLY} Needs a person's own token: a service principal or a delegated actor gets principal_not_allowed.`,
    access: 'manage',
    ok: { 204: null },
    errors: merge({ 404: ['not_found'] }, byStatus(EVENT_ROUTE_FAILURES, ['principal_not_allowed'])),
  },
  {
    method: 'get',
    path: '/events/subscriptions/{id}/deliveries',
    operationId: 'listEventDeliveries',
    tag: 'events',
    summary: 'Redacted delivery diagnostics: states, attempts, HTTP statuses and error codes, never payloads',
    description: `${EVENTS_ONLY} Deliveries run from the scheduled job (${DEFAULT_DELIVERIES_PER_RUN} per run by default), at most ${MAX_DELIVERY_ATTEMPTS} attempts each with exponential backoff, and are kept 7 days after they finish.`,
    access: 'manage',
    query: ['deliveryStatus', 'limit', 'offset'],
    ok: { 200: 'EventDeliveryList' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/oauth/client-metadata.json',
    operationId: 'getOAuthClientMetadata',
    tag: 'oauth-public',
    summary: "The gateway's OAuth client ID metadata document",
    description: 'Served only on a public HTTPS origin; otherwise 404.',
    access: 'public',
    ok: { 200: 'ClientMetadataDocument' },
    errors: { 404: ['not_found'] },
  },
  ...(['/oauth/callback', '/oauth/callback/{issuerKey}'] as const).flatMap((path): Operation[] => {
    const keyed = path.endsWith('}');
    const suffix = keyed ? 'ForIssuer' : '';
    return [
      {
        method: 'get',
        path,
        operationId: `oauthCallback${suffix}`,
        tag: 'oauth-public',
        summary: 'Authorization server redirect target (browser only): parks the code and renders a confirmation page',
        description:
          'Authorized by the single-use state alone; never stores tokens. Answers HTML pages: 400 for an unknown, expired or used state, 429 past the per-network limit.',
        access: 'public',
        ok: { 200: 'html' },
      },
      {
        method: 'post',
        path,
        operationId: `oauthConfirm${suffix}`,
        tag: 'oauth-public',
        summary: 'Confirmation form of the callback page (browser only): renders the one-time confirmation code',
        access: 'public',
        ok: { 200: 'html' },
      },
    ];
  }),
];

/** EMA admin operations: organization routes need an admin of EMA_ADMIN_SUBJECTS signed in as themselves. */
const EMA_ADMIN =
  'Only with EMA_ENABLED. Needs a user principal named in EMA_ADMIN_SUBJECTS (else `principal_not_allowed`), and acts only on organizations that admin created.';
const EMA_ORG_404 = { 404: ['not_found'] } as const;
const EMA_ADMIN_403 = { 403: ['principal_not_allowed'] } as const;
const emaAdmin = (
  op: Omit<Operation, 'tag' | 'access'> & { errors?: Record<number, readonly string[]> },
): Operation => ({
  ...op,
  tag: 'enterprise',
  access: 'manage',
  description: op.description ? `${EMA_ADMIN} ${op.description}` : EMA_ADMIN,
  errors: merge(EMA_ADMIN_403, EMA_ORG_404, op.errors ?? {}),
});

const EMA_OPERATIONS: readonly Operation[] = [
  {
    method: 'post',
    path: '/ema/token',
    operationId: 'emaToken',
    tag: 'ema-public',
    summary: 'Exchange an ID-JAG for an access token (RFC 7523 JWT bearer grant, Enterprise-Managed Authorization)',
    description:
      "Only with EMA_ENABLED. A confidential client an organization registered authenticates with `client_secret_basic` or `client_secret_post` and presents an ID-JAG its enterprise IdP issued for this gateway; the client is authenticated before the assertion is read, so a caller with bad credentials always gets `invalid_client`, and the assertion's issuer must be one the client's organization trusts. Answers an opaque access token for the linked AgentKit user, valid 300 s, with no refresh token, carrying at most the role's current policy narrowed to what the person consented to. Errors use only RFC 6749 section 5.2 codes, with a fixed description per code; an identity that is not linked, not entitled or under a disabled organization gets `invalid_grant`. Rate limited per client network (`ema_token`): HTTP 429 with `Retry-After` and `invalid_request`.",
    access: 'public',
    formBody: 'EmaTokenRequest',
    ok: { 200: 'EmaTokenResponse' },
    errors: {
      400: ['invalid_request', 'invalid_grant', 'invalid_scope', 'invalid_target', 'unsupported_grant_type'],
      401: ['invalid_client'],
      429: ['invalid_request'],
      503: ['temporarily_unavailable'],
    },
  },
  emaAdmin({
    method: 'get',
    path: '/ema/orgs',
    operationId: 'listEmaOrgs',
    summary: "List the admin's organizations",
    query: ['limit', 'offset'],
    ok: { 200: 'EmaOrgList' },
  }),
  emaAdmin({
    method: 'post',
    path: '/ema/orgs',
    operationId: 'createEmaOrg',
    summary: 'Create an organization',
    description: "`audience`, when sent, must be this gateway's EMA issuer, which is also the default.",
    body: 'NewEmaOrgRequest',
    ok: { 201: 'EmaOrgEnvelope' },
    errors: { 409: ['name_taken', 'limit_reached'] },
  }),
  emaAdmin({
    method: 'get',
    path: '/ema/orgs/{orgId}',
    operationId: 'getEmaOrg',
    summary: 'An organization with its issuers, clients and policies',
    ok: { 200: 'EmaOrgDetail' },
  }),
  emaAdmin({
    method: 'patch',
    path: '/ema/orgs/{orgId}',
    operationId: 'updateEmaOrg',
    summary: 'Disable or re-enable an organization',
    description:
      'A disabled organization is not entitled: the token endpoint refuses its ID-JAGs and every live grant is revoked. Re-enabling does not bring back a revoked grant; clients present a new ID-JAG.',
    body: 'EmaOrgPatchRequest',
    ok: { 200: 'EmaOrgUpdated' },
  }),
  emaAdmin({
    method: 'delete',
    path: '/ema/orgs/{orgId}',
    operationId: 'deleteEmaOrg',
    summary: 'Delete an organization, revoking every grant it issued',
    ok: { 200: 'EmaOrgDeleted' },
  }),
  emaAdmin({
    method: 'post',
    path: '/ema/orgs/{orgId}/issuers',
    operationId: 'addEmaIssuer',
    summary: 'Trust an enterprise IdP issuer (and tenant) for the organization',
    description: 'An issuer and tenant pair is trusted by at most one organization on the instance.',
    body: 'NewEmaIssuerRequest',
    ok: { 201: 'EmaIssuerEnvelope' },
    errors: { 409: ['issuer_taken', 'limit_reached'] },
  }),
  emaAdmin({
    method: 'delete',
    path: '/ema/orgs/{orgId}/issuers/{issuerId}',
    operationId: 'removeEmaIssuer',
    summary: 'Stop trusting an issuer, removing its links and revoking their grants',
    ok: { 200: 'EmaRemoved' },
  }),
  emaAdmin({
    method: 'post',
    path: '/ema/orgs/{orgId}/issuers/{issuerId}/rotate',
    operationId: 'rotateEmaIssuer',
    summary: "Key rotation: refetch the issuer's keys (optionally from a new JWKS URL) and revoke its live grants",
    body: 'RotateEmaIssuerRequest',
    ok: { 200: 'EmaIssuerRotation' },
  }),
  emaAdmin({
    method: 'post',
    path: '/ema/orgs/{orgId}/clients',
    operationId: 'addEmaClient',
    summary: 'Register a confidential client; its secret is shown once',
    body: 'NewEmaClientRequest',
    ok: { 201: 'EmaClientCreated' },
    errors: { 409: ['name_taken', 'limit_reached'] },
  }),
  emaAdmin({
    method: 'delete',
    path: '/ema/orgs/{orgId}/clients/{clientId}',
    operationId: 'removeEmaClient',
    summary: 'Remove a registered client, revoking the grants issued to it',
    ok: { 200: 'EmaRemoved' },
  }),
  emaAdmin({
    method: 'post',
    path: '/ema/orgs/{orgId}/policies',
    operationId: 'createEmaPolicy',
    summary: "Define a role's scopes, approved upstream servers and exposure profile",
    description: DURABLE_AUDIT,
    body: 'NewEmaPolicyRequest',
    ok: { 201: 'EmaPolicyEnvelope' },
    errors: { 409: ['name_taken', 'limit_reached'], ...AUDIT_503 },
  }),
  emaAdmin({
    method: 'patch',
    path: '/ema/orgs/{orgId}/policies/{policyId}',
    operationId: 'updateEmaPolicy',
    summary: "Change a role's policy, revoking that role's live grants",
    description: `${DURABLE_AUDIT} The live grants are revoked first and stay revoked when the transaction fails; repeat the request.`,
    body: 'EmaPolicyPatchRequest',
    ok: { 200: 'EmaPolicyUpdate' },
    errors: AUDIT_503,
  }),
  emaAdmin({
    method: 'delete',
    path: '/ema/orgs/{orgId}/policies/{policyId}',
    operationId: 'deleteEmaPolicy',
    summary: "Delete a role's policy; its links grant nothing until a policy exists again",
    description: `${DURABLE_AUDIT} The role's live grants are revoked first and stay revoked when the transaction fails; repeat the request.`,
    ok: { 200: 'EmaRemoved' },
    errors: AUDIT_503,
  }),
  emaAdmin({
    method: 'get',
    path: '/ema/orgs/{orgId}/links',
    operationId: 'listEmaLinks',
    summary: "The organization's links",
    query: ['limit', 'offset'],
    ok: { 200: 'EmaLinkList' },
  }),
  emaAdmin({
    method: 'post',
    path: '/ema/orgs/{orgId}/links',
    operationId: 'createEmaLink',
    summary: 'Declare a pending link of an enterprise subject; answers its one-time confirmation code',
    description: 'The link grants nothing until the AgentKit user confirms the code while signed in as themselves.',
    body: 'NewEmaLinkRequest',
    ok: { 201: 'EmaLinkCreated' },
    errors: { 409: ['name_taken', 'limit_reached', 'unknown_role'] },
  }),
  emaAdmin({
    method: 'patch',
    path: '/ema/orgs/{orgId}/links/{linkId}',
    operationId: 'updateEmaLink',
    summary: 'Membership change: move a link to another role, revoking its live grants',
    body: 'EmaLinkPatchRequest',
    ok: { 200: 'EmaLinkUpdate' },
    errors: { 409: ['unknown_role'] },
  }),
  emaAdmin({
    method: 'delete',
    path: '/ema/orgs/{orgId}/links/{linkId}',
    operationId: 'deleteEmaLink',
    summary: 'Remove a link, revoking its live grants',
    ok: { 200: 'EmaRemoved' },
  }),
  emaAdmin({
    method: 'get',
    path: '/ema/orgs/{orgId}/grants',
    operationId: 'listEmaGrants',
    summary: 'Grants the organization issued, newest first (kept 24 h past expiry)',
    query: ['limit', 'offset'],
    ok: { 200: 'EmaGrantList' },
  }),
  emaAdmin({
    method: 'post',
    path: '/ema/orgs/{orgId}/grants/{grantId}/revoke',
    operationId: 'revokeEmaGrant',
    summary: 'Revoke one grant now; its access token stops working at its next request',
    ok: { 200: 'EmaGrantRevoked' },
  }),
  {
    method: 'post',
    path: '/ema/links/preview',
    operationId: 'previewEmaLink',
    tag: 'enterprise',
    summary: 'Show what confirming a one-time link code would consent to, without confirming it',
    description:
      'Only with EMA_ENABLED. Needs a user principal (signed in with AgentKit as themselves). Read-only; a POST so the code never appears in a URL. Answers the organization, the role and its current scopes, servers and profile.',
    access: 'manage',
    body: 'PreviewEmaLinkRequest',
    ok: { 200: 'EmaLinkPreview' },
    errors: { 400: ['invalid_link_code'], 403: ['principal_not_allowed'] },
  },
  {
    method: 'post',
    path: '/ema/links/confirm',
    operationId: 'confirmEmaLink',
    tag: 'enterprise',
    summary:
      'Confirm a link with its one-time code, binding the enterprise identity to the caller and recording consent',
    description:
      "Only with EMA_ENABLED. Needs a user principal (signed in with AgentKit as themselves). Records the role's current policy as what the person consented to; a grant never gets more than that, even after the organization widens the role. Requires `consent` exactly as the preview showed it, so it confirms only that policy (`consent_mismatch` when it changed meanwhile).",
    access: 'manage',
    body: 'ConfirmEmaLinkRequest',
    ok: { 200: 'EmaLinkConsented' },
    errors: { 400: ['invalid_link_code'], 403: ['principal_not_allowed'], 409: ['consent_mismatch'] },
  },
  {
    method: 'post',
    path: '/ema/links/{linkId}/consent',
    operationId: 'consentEmaLink',
    tag: 'enterprise',
    summary: "Consent again to what a link's role offers now",
    description:
      "Only with EMA_ENABLED. Needs a user principal bound to the link (an enterprise principal is refused). Records the role's current policy (the link list's `offered`) as consented, so a widening the organization made applies to the next grant. Narrowing needs no consent. Requires `consent` exactly as `offered` showed it, so it accepts only that policy (`consent_mismatch` when it changed meanwhile).",
    access: 'manage',
    body: 'ConsentEmaLinkRequest',
    ok: { 200: 'EmaLinkConsented' },
    errors: { 403: ['principal_not_allowed'], 404: ['not_found'], 409: ['consent_mismatch'] },
  },
  {
    method: 'get',
    path: '/ema/links',
    operationId: 'listOwnEmaLinks',
    tag: 'enterprise',
    summary: 'The enterprise links bound to the caller, each with what its role offers now',
    description: 'Only with EMA_ENABLED. Needs a user principal.',
    access: 'manage',
    ok: { 200: 'EmaOwnLinks' },
    errors: { 403: ['principal_not_allowed'] },
  },
  {
    method: 'delete',
    path: '/ema/links/{linkId}',
    operationId: 'unlinkEmaLink',
    tag: 'enterprise',
    summary: 'Unlink: remove a link bound to the caller, revoking its live grants',
    description: 'Only with EMA_ENABLED. Needs a user principal.',
    access: 'manage',
    ok: { 200: 'EmaRemoved' },
    errors: { 403: ['principal_not_allowed'], 404: ['not_found'] },
  },
];

const OBSERVABILITY_RATE = `Every route counts against the owner's \`observability_query\` limit (${OBSERVABILITY_QUERIES_PER_MINUTE} a minute, ${OBSERVABILITY_QUERIES_PER_DAY} a day).`;
const OBSERVABILITY_ONLY =
  'Mounted only when the instance sets `OBSERVABILITY_ENABLED=true`; otherwise every route answers 404 `observability_disabled`.';
const OBSERVABILITY_WINDOW = `\`since\` and \`until\` are RFC 3339 date-times (any offset; answers are UTC). \`until\` defaults to now and never passes it, \`since\` to ${DEFAULT_WINDOW_HOURS} hours before \`until\`, and one window spans at most ${MAX_WINDOW_DAYS} days.`;

const TRACE_STORAGE = `Traces are stored locally, sampled and capped: requests a verified token made only, a failure first, then a refusal or a request of at least ${SLOW_TRACE_MS} ms, then ${SUCCESS_TRACE_SAMPLE_RATIO * 100}% of the rest, at most ${MAX_TRACES_PER_OWNER} per owner, kept ${TRACE_RETENTION_DAYS} days; no trace is guaranteed to be stored.`;

const USAGE_CHARGE = `A report costs ${USAGE_REPORT_UNITS_PER_WEEK} \`observability_query\` units per started 7 days of its window, plus one per started 7 days of the comparison window (\`compare=previous\`); 429 \`rate_limited\` with \`Retry-After\` when the limit has no room for them.`;
const USAGE_WINDOW = `\`since\` and \`until\` are RFC 3339 date-times (any offset; answers are UTC). \`until\` defaults to now and never passes it, \`since\` to ${DEFAULT_USAGE_WINDOW_DAYS} days before \`until\`, and one usage window spans at most ${MAX_USAGE_WINDOW_DAYS} days.`;
const USAGE_FIGURES =
  "Computed on read from the caller's own operational records only (never instance-wide counts or other owners); every figure carries its unit, provenance, freshness and coverage, a figure the gateway does not record is null (never 0). Cost is an estimate from the operator infrastructure rate card (`USAGE_RATE_CARD`) when one is configured, never a bill, else unknown; provider token cost is always unknown.";

/** The read-only diagnostics API (`observability:read`); every answer is the token subject's own. */
const OBSERVABILITY_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/observability/overview',
    operationId: 'getObservabilityOverview',
    tag: 'observability',
    summary: "Summarize the caller's activity, connection health, approvals, jobs and latest errors over a window",
    description: `${OBSERVABILITY_WINDOW} ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_overview\`.`,
    access: 'observability',
    query: ['since', 'until'],
    ok: { 200: 'ObservabilityOverview' },
  },
  {
    method: 'get',
    path: '/observability/errors',
    operationId: 'listObservabilityErrors',
    tag: 'observability',
    summary: "Group the caller's failed and refused operations by action and error code, most frequent first",
    description: `${OBSERVABILITY_WINDOW} ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_list_errors\`.`,
    access: 'observability',
    query: ['since', 'until', 'action', 'errorOutcome', 'errorLimit'],
    ok: { 200: 'ErrorGroupList' },
  },
  {
    method: 'get',
    path: '/observability/logs',
    operationId: 'searchObservabilityLogs',
    tag: 'observability',
    summary: "Search the caller's audit records, newest first, as diagnostics/v1 records",
    description: `${OBSERVABILITY_WINDOW} Page with \`nextCursor\`: it is sealed, bound to the caller and to the first page's window and filters, which a later page may repeat but not change (\`invalid_cursor\`). Records never carry arguments, results, payloads or credentials. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_search_logs\`.`,
    access: 'observability',
    query: ['since', 'until', 'action', 'auditOutcome', 'target', 'connectionId', 'pageLimit', 'cursor'],
    ok: { 200: 'LogPage' },
    errors: { 400: ['invalid_cursor'] },
  },
  {
    method: 'get',
    path: '/observability/audit',
    operationId: 'searchObservabilityAudit',
    tag: 'observability',
    summary: "Audit Explorer: search the caller's audit records by allowlisted filters, or poll for newer ones",
    description: `${OBSERVABILITY_WINDOW} Without \`after\`, records come newest first; page with \`nextCursor\` (sealed, bound to the caller, the window and the filters, which a later page may repeat but not change). Every answer carries a \`pollCursor\`: pass it as \`after\` (without \`cursor\`, \`since\` or \`until\`) to receive only newer records, oldest first, at most \`limit\` per poll, and wait \`pollIntervalSeconds\` (${AUDIT_POLL_INTERVAL_SECONDS}, or ${AUDIT_POLL_BACKLOG_SECONDS} while \`more\` is true) before the next poll. A poll reads up to ${AUDIT_POLL_SETTLE_MS / 1000} seconds behind now and may repeat records of those seconds; deduplicate by id. Delivery is at least once only for records committed within ${AUDIT_POLL_SETTLE_MS / 1000} seconds of their timestamp: a record whose write took longer (a slow batch) or whose timestamp came from a clock more than ${AUDIT_POLL_SETTLE_MS / 1000} seconds behind can be missed by polling; a windowed search still finds it. A poll cursor older than ${MAX_WINDOW_DAYS} days is \`invalid_cursor\`. Records never carry arguments, results, payloads or credentials. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_search_audit\`.`,
    access: 'observability',
    query: [
      'since',
      'until',
      'action',
      'auditOutcome',
      'severity',
      'errorCode',
      'clientId',
      'actor',
      'connectionId',
      'tool',
      'pageLimit',
      'cursor',
      'after',
    ],
    ok: { 200: 'AuditPage' },
    errors: { 400: ['invalid_cursor'] },
  },
  {
    method: 'get',
    path: '/observability/logs/{id}',
    operationId: 'getObservabilityLog',
    tag: 'observability',
    summary: "Read one of the caller's audit records with its correlation ids",
    description: `Another owner's record answers 404 like a missing one. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_log\`.`,
    access: 'observability',
    ok: { 200: 'LogEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/observability/invocations/{id}',
    operationId: 'getObservabilityInvocation',
    tag: 'observability',
    summary: 'Read every record of one tool invocation and the records linked to it through an approval',
    description: `The id is the \`correlation.invocationId\` of a record. Another owner's invocation answers 404 like a missing one. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_invocation\`.`,
    access: 'observability',
    ok: { 200: 'InvocationView' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/observability/health',
    operationId: 'getObservabilityHealth',
    tag: 'observability',
    summary: "Report the gateway's liveness and the health of each of the caller's connections",
    description: `Never contacts an upstream. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP: the overview's \`connections\` summary, \`server_health\` and \`mcp_diagnose\` for one connection.`,
    access: 'observability',
    ok: { 200: 'ObservabilityHealth' },
  },
  {
    method: 'get',
    path: '/observability/telemetry',
    operationId: 'getObservabilityTelemetry',
    tag: 'observability',
    summary: 'Report whether traces and metrics are exported to an OTLP collector, and how they are sampled',
    description: `Names the collector host only, never its headers or path. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_telemetry_status\`.`,
    access: 'observability',
    ok: { 200: 'TelemetryStatus' },
  },
  {
    method: 'get',
    path: '/observability/traces',
    operationId: 'searchObservabilityTraces',
    tag: 'observability',
    summary: "Trace Explorer: list the caller's stored request traces, newest first",
    description: `${OBSERVABILITY_WINDOW} ${TRACE_STORAGE} Page with \`nextCursor\` (sealed, bound to the caller, the window and the filters, which a later page may repeat but not change). ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_search_traces\`.`,
    access: 'observability',
    query: [
      'since',
      'until',
      'traceId',
      'spanId',
      'invocationId',
      'connectionId',
      'traceError',
      'minDurationMs',
      'pageLimit',
      'cursor',
    ],
    ok: { 200: 'TracePage' },
    errors: { 400: ['invalid_cursor'] },
  },
  {
    method: 'get',
    path: '/observability/traces/{traceId}',
    operationId: 'getObservabilityTrace',
    tag: 'observability',
    summary: "Read one of the caller's stored traces as a waterfall with related audit records",
    description: `Only the caller's own requests of the trace are returned; another owner's requests in a shared or forged trace id never appear, and a trace with none of the caller's requests answers 404 like a missing one. ${TRACE_STORAGE} ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_trace\`.`,
    access: 'observability',
    ok: { 200: 'TraceView' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/observability/usage',
    operationId: 'getObservabilityUsage',
    tag: 'observability',
    summary: "Report the caller's own usage over a window, optionally compared with the window before",
    description: `${USAGE_WINDOW} ${USAGE_FIGURES} ${OBSERVABILITY_RATE} ${USAGE_CHARGE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_usage\`.`,
    access: 'observability',
    query: ['usageSince', 'until', 'compare'],
    ok: { 200: 'UsageReport' },
  },
  {
    method: 'get',
    path: '/observability/usage/tools',
    operationId: 'listObservabilityUsageTools',
    tag: 'observability',
    summary: "List the caller's tool call counts by connection and tool, most attempted first",
    description: `${USAGE_WINDOW} At most ${MAX_USAGE_DRILLDOWN_TOOLS} tools; page with \`nextCursor\` (sealed, bound to the caller, the window and the filters, which a later page may repeat but not change). ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_list_usage_tools\`.`,
    access: 'observability',
    query: ['usageSince', 'until', 'usageConnectionId', 'usageVia', 'pageLimit', 'cursor'],
    ok: { 200: 'UsageToolPage' },
    errors: { 400: ['invalid_cursor'] },
  },
  {
    method: 'get',
    path: '/observability/usage/export',
    operationId: 'exportObservabilityUsage',
    tag: 'observability',
    summary: "Export the caller's usage report as sanitized CSV or JSON text",
    description: `${USAGE_WINDOW} Aggregates only, no records; CSV cells that could start a formula are prefixed with an apostrophe. ${OBSERVABILITY_RATE} ${USAGE_CHARGE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_export_usage\`.`,
    access: 'observability',
    query: ['usageSince', 'until', 'compare', 'exportFormat'],
    ok: { 200: 'UsageExport' },
  },
  {
    method: 'get',
    path: '/observability/usage/dictionary',
    operationId: 'getObservabilityUsageDictionary',
    tag: 'observability',
    summary: 'Read the versioned usage data dictionary and event catalog',
    description: `${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_usage_dictionary\`.`,
    access: 'observability',
    ok: { 200: 'UsageDictionaryView' },
  },
  {
    method: 'get',
    path: '/observability/telemetry/controls',
    operationId: 'getObservabilityTelemetryControls',
    tag: 'observability',
    summary:
      'Show local diagnostics, OTLP export, product analytics (opt-in, never sent) and the rate card in one view',
    description: `Read-only: settings are operator environment only. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_telemetry_controls\`.`,
    access: 'observability',
    ok: { 200: 'TelemetryControls' },
  },
];

const INBOX = `The Attention Inbox raises an incident only from state the gateway already records, never by contacting an upstream or calling a tool, and is evaluated when you read it or the health snapshot (never on the scheduled path). An incident resolves itself as \`recovered\` when its condition clears and reopens when it recurs; at most ${MAX_ACTIVE_INCIDENTS} are active and ${MAX_RESOLVED_INCIDENTS} resolved ones are kept per owner, each for ${RESOLVED_INCIDENT_RETENTION_DAYS} days.`;
const INCIDENT_CHANGE = `The change commits in one transaction with its audit record; when that transaction fails, nothing is applied and the call answers 503 \`audit_unavailable\`. A management change: needs \`${SCOPES.mcpManage}\` without \`${SCOPES.mcpInvoke}\`, and only a person signed in directly (a delegated actor never holds \`${SCOPES.observabilityRead}\` and gets 403 \`insufficient_scope\`; a service principal gets \`principal_not_allowed\`). Answers 404 \`observability_disabled\` when observability is off. No MCP tool changes an incident.`;

const RULE_SETTINGS = `A sustained window opens an incident only after its condition held that long; minimum samples treat a finding with fewer items behind it as unobserved; a cooldown keeps a resolved incident from re-opening for a while; a snooze opens and notifies nothing for the rule until it ends. With MCP Events on, opening or re-opening an incident of a rule with notification on records an \`attention.incident.opened\` event for your subscriptions to that type (signed and delivered like every event), at most ${MAX_ALERT_NOTIFICATIONS_PER_HOUR} per hour; \`event_delivery_failure\` is never notified, so a failing endpoint cannot feed itself.`;
const RULE_CHANGE = INCIDENT_CHANGE.replace('No MCP tool changes an incident.', 'No MCP tool changes a rule.');

/** The Attention Inbox: reads behind observability:read, acknowledge and resolve behind mcp:manage. */
const ATTENTION_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/observability/health/snapshot',
    operationId: 'getHealthSnapshot',
    tag: 'observability',
    summary: "Report liveness, readiness, the instance aggregate and the health of each of the caller's functions",
    description: `Each signal is \`healthy\`, \`degraded\`, \`failing\`, \`unknown\` (its state could not be read) or \`disabled\` (its feature is off), with the time its state was last observed; unknown and disabled are never healthy. The \`instance\` aggregate carries no counts, no other user's ids and no time finer than the minute. ${INBOX} ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_health_snapshot\`.`,
    access: 'observability',
    ok: { 200: 'HealthSnapshot' },
  },
  {
    method: 'get',
    path: '/observability/incidents',
    operationId: 'listIncidents',
    tag: 'observability',
    summary: "List the caller's Attention Inbox incidents, most recently seen first",
    description: `Rules: ${INCIDENT_RULES.map((rule) => `\`${rule}\``).join(', ')}; an approval counts as waiting after ${APPROVAL_WAIT_ALERT_MS / 60_000} minutes. Each incident names the affected resource, evidence (audit record ids, a trace id and Audit Explorer filters) and a suggested next step, a link or command the gateway never runs itself. ${INBOX} Page with \`nextCursor\` (sealed, bound to the caller and the filters); only the first page evaluates the inbox. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_list_incidents\`.`,
    access: 'observability',
    query: ['incidentStatus', 'incidentSeverity', 'incidentRule', 'pageLimit', 'cursor'],
    ok: { 200: 'IncidentPage' },
    errors: { 400: ['invalid_cursor'] },
  },
  {
    method: 'get',
    path: '/observability/incidents/{id}',
    operationId: 'getIncident',
    tag: 'observability',
    summary: "Read one of the caller's incidents",
    description: `Another owner's incident answers 404 like a missing one. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_incident\`.`,
    access: 'observability',
    ok: { 200: 'IncidentEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'post',
    path: '/observability/incidents/{id}/acknowledge',
    operationId: 'acknowledgeIncident',
    tag: 'incidents',
    summary: 'Acknowledge an open incident: it stays until its condition clears, then resolves itself',
    description: INCIDENT_CHANGE,
    access: 'manage',
    ok: { 200: 'IncidentEnvelope' },
    errors: {
      403: ['principal_not_allowed'],
      404: ['not_found', 'observability_disabled'],
      409: ['invalid_transition'],
      ...AUDIT_503,
    },
  },
  {
    method: 'post',
    path: '/observability/incidents/{id}/resolve',
    operationId: 'resolveIncident',
    tag: 'incidents',
    summary: 'Resolve an open or acknowledged incident; it reopens if its condition still holds',
    description: INCIDENT_CHANGE,
    access: 'manage',
    ok: { 200: 'IncidentEnvelope' },
    errors: {
      403: ['principal_not_allowed'],
      404: ['not_found', 'observability_disabled'],
      409: ['invalid_transition'],
      ...AUDIT_503,
    },
  },
  {
    method: 'get',
    path: '/observability/attention/rules',
    operationId: 'listAttentionRules',
    tag: 'observability',
    summary: "List the caller's settings for every Attention Inbox rule, defaults filled in",
    description: `${RULE_SETTINGS} ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_list_attention_rules\`.`,
    access: 'observability',
    ok: { 200: 'AttentionRulesPage' },
  },
  {
    method: 'get',
    path: '/observability/attention/rules/{rule}',
    operationId: 'getAttentionRule',
    tag: 'observability',
    summary: "Read the caller's settings for one Attention Inbox rule",
    description: `${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY}`,
    access: 'observability',
    ok: { 200: 'AttentionRuleEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'patch',
    path: '/observability/attention/rules/{rule}',
    operationId: 'updateAttentionRule',
    tag: 'incidents',
    summary:
      "Change the caller's threshold, sustained window, minimum samples, severity, cooldown, snooze or notification of one rule",
    description: `Only the named settings change; null restores a default. A setting the rule does not support (a threshold on a rule without one, minimum samples on a rule that counts nothing, notification of \`event_delivery_failure\`) is refused with 400 \`invalid_setting\`. ${RULE_SETTINGS} ${RULE_CHANGE}`,
    access: 'manage',
    body: 'AttentionRuleUpdate',
    ok: { 200: 'AttentionRuleEnvelope' },
    errors: {
      400: ['invalid_setting'],
      403: ['principal_not_allowed'],
      404: ['not_found', 'observability_disabled'],
      ...AUDIT_503,
    },
  },
];

const EXPORT_SCOPES = [SCOPES.mcpManage, SCOPES.observabilityRead] as const;
const EXPORT_CONTENT =
  'An export or share holds only your own audit records or stored request summaries exactly as the explorers serve them (scrubbed, neutralized, `diagnostics/v1`): never recorded payloads, tool arguments, results, prompts or credentials.';
const EXPORT_CHANGE = `Needs \`${SCOPES.mcpManage}\` and \`${SCOPES.observabilityRead}\` together, without \`${SCOPES.mcpInvoke}\`, and only a person signed in directly (a service principal or delegated actor is refused with \`principal_not_allowed\`). Charged to \`api_mutation\` and to \`observability_query\` in proportion to the window: ${EXPORT_UNITS_PER_DAY} units per started day of an audit window (a 7-day window costs ${7 * EXPORT_UNITS_PER_DAY}), ${EXPORT_UNITS_PER_DAY} for traces. Recorded in your audit trail; when that record cannot be stored nothing is answered (503 \`audit_unavailable\`). Answers 404 \`observability_disabled\` when observability is off.`;
const SHARE_READ = `A share is a frozen, read-only snapshot stored as one of the owner's artifacts (quota and expiry apply); a recipient reads it while it is active, and each read is counted and recorded in the owner's audit trail before the snapshot is answered (503 \`audit_unavailable\` when that record cannot be stored). A share you neither own nor are named on answers 404 like a missing one, as does an ended one for a recipient. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY}`;

/** Diagnostics export and sharing: changes behind both scopes, reads behind observability:read. */
const SHARING_OPERATIONS: readonly Operation[] = [
  {
    method: 'post',
    path: '/observability/exports',
    operationId: 'exportDiagnostics',
    tag: 'diagnostics-sharing',
    summary: 'Export a filtered window of your audit records or request summaries as JSON or CSV',
    description: `The filters are the Audit or Trace Explorer's (paging aside); the window spans at most ${MAX_WINDOW_DAYS} days. Up to ${EXPORT_INLINE_MAX_RECORDS} records are answered inline (200 \`DiagnosticsExport\`). A larger audit window, with artifacts enabled, becomes a job (202 \`DiagnosticsExportJob\`): poll \`GET /api/v1/jobs/{id}\`; the completed job's \`result\` is a \`DiagnosticsExportArtifact\` naming an artifact of up to ${EXPORT_MAX_RECORDS} records, kept ${EXPORT_ARTIFACT_TTL_S / 3600} hours, whose expiring download \`POST /api/v1/artifacts/{id}/download\` issues. Without artifacts the first ${EXPORT_INLINE_MAX_RECORDS} records are answered with \`record_limit\`. \`partialReasons\` names every reason records were left out. CSV cells that could start a formula are prefixed with an apostrophe. ${EXPORT_CONTENT} ${EXPORT_CHANGE} No MCP tool exports.`,
    access: 'manage',
    scopes: EXPORT_SCOPES,
    body: 'DiagnosticsExportRequest',
    ok: { 200: 'DiagnosticsExport', 202: 'DiagnosticsExportJob' },
    errors: {
      403: ['principal_not_allowed'],
      404: ['observability_disabled'],
      409: ['limit_reached'],
      ...AUDIT_503,
    },
    buckets: ['observability_query'],
  },
  {
    method: 'post',
    path: '/observability/shares',
    operationId: 'createDiagnosticShare',
    tag: 'diagnostics-sharing',
    summary: 'Share a frozen snapshot of a filtered window with named people on this gateway',
    description: `Recipients are 1 to ${MAX_SHARE_RECIPIENTS} token subjects of people, never yourself. They are not looked up, so the answer never reveals who uses this gateway; only a person signed in directly with that subject and \`${SCOPES.observabilityRead}\` can read the share. The snapshot holds up to ${SHARE_MAX_RECORDS} records, is stored as your artifact and expires with the share (\`expiresInSeconds\` ${MIN_SHARE_TTL_S} to ${MAX_SHARE_TTL_S}, default ${DEFAULT_SHARE_TTL_S}); needs artifacts enabled (409 \`artifacts_unavailable\` otherwise). At most ${MAX_ACTIVE_SHARES_PER_OWNER} shares are active per owner (409 \`limit_reached\`). ${EXPORT_CONTENT} ${EXPORT_CHANGE} No MCP tool creates a share.`,
    access: 'manage',
    scopes: EXPORT_SCOPES,
    body: 'DiagnosticsShareRequest',
    ok: { 201: 'ShareEnvelope' },
    errors: {
      400: ['invalid_request'],
      403: ['principal_not_allowed'],
      404: ['observability_disabled'],
      409: ['limit_reached', 'artifacts_unavailable', 'artifact_quota_exceeded'],
      413: ['artifact_too_large'],
      422: ['artifact_refused'],
      ...AUDIT_503,
    },
    buckets: ['observability_query'],
  },
  {
    method: 'get',
    path: '/observability/shares',
    operationId: 'listDiagnosticShares',
    tag: 'observability',
    summary: 'List the shares you created, or the active ones shared with you, newest first',
    description: `\`role=owned\` (default) lists your shares, revoked and expired ones included for ${ENDED_SHARE_RETENTION_DAYS} days, with each recipient's read count and last read (to the minute); \`role=received\` lists active shares naming you, without other recipients. Page with \`nextCursor\` (sealed, bound to you and the role). ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_list_shares\`.`,
    access: 'observability',
    query: ['shareRole', 'sharePageLimit', 'cursor'],
    ok: { 200: 'SharePage' },
  },
  {
    method: 'get',
    path: '/observability/shares/{id}',
    operationId: 'getDiagnosticShare',
    tag: 'observability',
    summary: 'Read one share with its frozen snapshot',
    description: `${SHARE_READ} Its owner reads it whatever its status, with the snapshot while it is stored (null after). 410 \`share_unavailable\` when a recipient's snapshot is no longer stored. MCP twin: \`observability_get_share\`.`,
    access: 'observability',
    ok: { 200: 'ShareEnvelope' },
    errors: { 404: ['not_found'], 410: ['share_unavailable'], ...AUDIT_503 },
  },
  {
    method: 'post',
    path: '/observability/shares/{id}/revoke',
    operationId: 'revokeDiagnosticShare',
    tag: 'diagnostics-sharing',
    summary: 'Revoke one of your active shares; its snapshot artifact is removed',
    description: `Recipients lose access at once. The change commits in one transaction with its audit record (503 \`audit_unavailable\` and nothing applied when it fails). Needs \`${SCOPES.mcpManage}\` and \`${SCOPES.observabilityRead}\` together, without \`${SCOPES.mcpInvoke}\`, and only a person signed in directly. No MCP tool revokes a share.`,
    access: 'manage',
    scopes: EXPORT_SCOPES,
    ok: { 200: 'ShareEnvelope' },
    errors: {
      403: ['principal_not_allowed'],
      404: ['not_found', 'observability_disabled'],
      409: ['share_ended'],
      ...AUDIT_503,
    },
  },
];

/** Approval cards: read-only, behind observability:read; deciding stays on the approval page. */
const APPROVAL_CARD =
  'A card names the exact target (connection, tool, tool fingerprint and argument digest), the tool risk, state and annotations as the catalog has them now, its current revision and whether the approval still binds it, and the expiry; a pending card also names `approvalUrl`, the trusted approval page. Never the arguments: the approval page reads those through `GET /approvals/{id}` with a management token, and each read is audited. Nothing here decides an approval.';
const APPROVAL_CARD_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/observability/approvals',
    operationId: 'listApprovalCards',
    tag: 'observability',
    summary: "List the caller's approvals as read-only cards, newest first",
    description: `${APPROVAL_CARD} Page with \`nextOffset\`. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_list_approvals\`.`,
    access: 'observability',
    query: ['approvalCardStatus', 'approvalCardLimit', 'offset'],
    ok: { 200: 'ApprovalCardPage' },
  },
  {
    method: 'get',
    path: '/observability/approvals/{id}',
    operationId: 'getApprovalCard',
    tag: 'observability',
    summary: "Read one of the caller's approvals as a read-only card",
    description: `${APPROVAL_CARD} Another owner's approval answers 404 like a missing one. ${OBSERVABILITY_RATE} ${OBSERVABILITY_ONLY} MCP twin: \`observability_get_approval\`.`,
    access: 'observability',
    ok: { 200: 'ApprovalCardEnvelope' },
    errors: { 404: ['not_found'] },
  },
];

const DECISION_RATE = `Counts against the owner's \`decision_query\` limit (${DECISION_QUERIES_PER_MINUTE} a minute, ${DECISION_QUERIES_PER_DAY} a day); 429 \`rate_limited\` with \`Retry-After\` when it has no room.`;
const DECISION_SCOPE = `Answers only with capabilities the owner may use, filtered before any ranking exactly as the MCP serving paths filter them: enabled connections, the effective exposure profile, the owner's discover and invoke policies, the tool state gates (disabled, quarantined, drifted or stale tools are never candidates) and an object input schema; the management API previews what the owner's MCP sessions holding \`${SCOPES.mcpDiscover}\` and \`${SCOPES.mcpInvoke}\` may use, and skills appear only when the token also holds \`${SCOPES.skillsRead}\`. Upstream resources and prompts are read up to ${MAX_CONTENT_PAGES} pages each (\`truncated\` says when more exist). No upstream MCP contact, and no model unless a route opts in to the owner's own rerank provider (\`DECISION_RERANK_ENABLED\`, see the route). A result never grants permission.`;
const RERANK_ONLY = 'Mounted only when the instance sets `DECISION_RERANK_ENABLED=true`; otherwise answered with 404.';
const RERANK_ROUTE =
  "With `DECISION_RERANK_ENABLED=true`, `rerank=true` (or the owner's `rerankByDefault`) asks the owner's own model provider to reorder the best deterministic candidates; it is sent only the task and their ids, kinds, names and descriptions (at most 500 characters each), its answer must name only those candidates, and a timeout, provider error, invalid answer or spent rerank budget answers the deterministic order with `fallback` saying why. The owner's preference rules are reapplied to the model's order (preferred, then neutral, then avoided, keeping its order within each), so a candidate description can never lift an avoided capability above another. Each provider attempt counts against the owner's own daily rerank budget, not `decision_query`. With the feature off, `rerank` is an unknown field (400).";
const DECISION_RULES =
  'Preference rules (prefer or avoid by kind, connection or tag) only reorder capabilities that already match the task; they never add one, and they are not security policy.';

/** Unified capability search and the Decision Layer, behind the management gate. */
const DECISION_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/capability-search',
    operationId: 'searchCapabilities',
    tag: 'decisions',
    summary: 'Search every capability the owner may use: upstream tools, skills, resources and prompts',
    description: `BM25 relevance over name (weighted twice), title and description, scaled to 0..1, best first; at most ${MAX_SEARCH_RESULTS} results. ${DECISION_SCOPE} ${DECISION_RATE} MCP twin: \`capabilities_search\`.`,
    access: 'manage',
    query: ['searchQuery', 'kinds', 'searchLimit'],
    ok: { 200: 'CapabilitySearchResult' },
    errors: { 429: ['rate_limited'] },
    buckets: ['decision_query'],
  },
  {
    method: 'get',
    path: '/decisions/route',
    operationId: 'routeDecision',
    tag: 'decisions',
    summary: 'Recommend capabilities for a task with an explainable deterministic ranking',
    description: `Each recommendation carries its identity and version, the matched task terms, the preference rules applied, trust and compatibility, and how to use it. Uses the owner's decision config. ${DECISION_RULES} ${DECISION_SCOPE} ${RERANK_ROUTE} ${DECISION_RATE} MCP twin: \`decisions_route\`.`,
    access: 'manage',
    query: ['task', 'kinds', 'routeLimit', 'rerank'],
    ok: { 200: 'DecisionRouteResult' },
    errors: { 429: ['rate_limited'] },
    buckets: ['decision_query'],
  },
  {
    method: 'post',
    path: '/decisions/test',
    operationId: 'testDecision',
    tag: 'decisions',
    summary: 'Dry-run a decision config against a sample task; nothing is stored',
    description: `Routes the task with the supplied config (validated like a stored one) or, without one, the stored config. ${DECISION_RULES} ${DECISION_SCOPE} A POST, so it is a management request: refused to a token holding \`${SCOPES.mcpInvoke}\` and charged to \`api_mutation\` as well as \`decision_query\`. MCP twin: \`decisions_test\`.`,
    access: 'manage',
    body: 'DecisionTestRequest',
    ok: { 200: 'DecisionTestResult' },
    buckets: ['decision_query'],
  },
  {
    method: 'get',
    path: '/decisions/config',
    operationId: 'getDecisionConfig',
    tag: 'decisions',
    summary: "Read the owner's decision config, defaults filled in",
    description: `\`revision\` is 0 while the defaults apply. ${DECISION_RULES} MCP twin: \`decisions_get_config\`.`,
    access: 'manage',
    ok: { 200: 'DecisionConfigView' },
  },
  {
    method: 'put',
    path: '/decisions/config',
    operationId: 'putDecisionConfig',
    tag: 'decisions',
    summary: "Replace the owner's decision config",
    description: `At most ${MAX_RECOMMENDATIONS} recommendations, kinds from ${CAPABILITY_KINDS.map((kind) => `\`${kind}\``).join(', ')}. With \`revision\` the change applies only while the stored revision still matches (409 \`conflict\` otherwise). A service principal keeps the defaults (403 \`principal_not_allowed\`). ${DECISION_RULES} ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'DecisionConfigUpdateRequest',
    ok: { 200: 'DecisionConfigView' },
    errors: { 403: ['principal_not_allowed'], 409: ['conflict'], ...AUDIT_503 },
  },
  {
    method: 'get',
    path: '/decisions/provider',
    operationId: 'getDecisionProvider',
    tag: 'decisions',
    summary: "Read the status of the owner's rerank model providers; never a key",
    description: `Providers (primary first, then fallbacks), models, base URL or account id, whether a key is set and its last characters (at most 4), the limits, today's budget use and \`lastFailure\` (the reason code of the last rerank fallback and its minute, never provider error text). \`configured: false\` and \`revision: 0\` while nothing is stored. ${RERANK_ONLY} MCP twin: the \`rerank\` field of \`decisions_get_config\`.`,
    access: 'manage',
    ok: { 200: 'DecisionProviderView' },
  },
  {
    method: 'put',
    path: '/decisions/provider',
    operationId: 'putDecisionProvider',
    tag: 'decisions',
    summary: "Replace the owner's rerank model providers and keys (bring your own key)",
    description: `Up to ${MAX_RERANK_PROVIDERS} providers, tried in order: \`openrouter\`, \`openai_compatible\` (an https \`baseUrl\` on a public host; private networks are refused whatever \`UPSTREAM_ALLOW_PRIVATE_NETWORKS\` says) or \`workers_ai\` (the owner's Cloudflare \`accountId\` and an API token), so inference is billed to the owner's own account. Keys are write-only, sealed at rest with the data keyring and never returned, logged or audited; omitting a provider's \`key\` keeps the one stored at the same position only while its provider, \`baseUrl\` and \`accountId\` are unchanged (400 \`invalid_request\` otherwise). With \`revision\` the change applies only while the stored revision still matches (409 \`conflict\` otherwise). Saving clears \`lastFailure\`. Only a person signed in directly may change it: a service principal or a delegated token is refused (403 \`principal_not_allowed\`). ${DURABLE_AUDIT} ${RERANK_ONLY}`,
    access: 'manage',
    body: 'DecisionProviderUpdateRequest',
    ok: { 200: 'DecisionProviderView' },
    errors: {
      400: ['blocked_destination', 'insecure_scheme', 'dns_failed'],
      403: ['principal_not_allowed'],
      409: ['conflict'],
      ...AUDIT_503,
    },
  },
  {
    method: 'delete',
    path: '/decisions/provider',
    operationId: 'deleteDecisionProvider',
    tag: 'decisions',
    summary: "Delete the owner's rerank model providers and their sealed keys",
    description: `Routing is deterministic again afterwards. 404 \`not_found\` when nothing is stored. Only a person signed in directly may delete it: a service principal or a delegated token is refused (403 \`principal_not_allowed\`). ${DURABLE_AUDIT} ${RERANK_ONLY}`,
    access: 'manage',
    ok: { 204: null },
    errors: { 403: ['principal_not_allowed'], 404: ['not_found'], ...AUDIT_503 },
  },
];

const VIEW_GATE = (scope: string, who: string) =>
  `Needs a bearer token for this resource holding \`${scope}\` (\`${SCOPES.observabilityRead}\` is neither needed nor enough), which only a person signed in directly can exercise (delegated, service and enterprise tokens have it narrowed away). ${who} ${OBSERVABILITY_RATE} Answers 404 \`view_disabled\` when this instance does not serve the view, and 404 \`observability_disabled\` when observability is off.`;
const NOT_NAMED = "otherwise 403 `principal_not_allowed`, recorded in the caller's audit trail";
const TENANT_GATE = VIEW_GATE(
  SCOPES.observabilityTenant,
  `The caller must be named in \`EMA_ADMIN_SUBJECTS\` (${NOT_NAMED}) and must have registered the organization: another admin's organization answers 404 \`not_found\` like a missing one.`,
);
const OPERATOR_GATE = VIEW_GATE(
  SCOPES.observabilityOperator,
  `The caller must be named in \`OBSERVABILITY_OPERATOR_SUBJECTS\` (${NOT_NAMED}).`,
);
const TENANT_ROWS =
  "Only the records the organization's grants produced (their `principal.enterprise` names the organization) for people whose link to it is active now: never a member's activity outside the organization, never another organization's.";

/** The enterprise tenant and instance operator diagnostics views, each behind its own scope. */
const VIEW_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/observability/tenant/{orgId}/overview',
    operationId: 'getTenantObservabilityOverview',
    tag: 'tenant-diagnostics',
    summary: "Summarize an organization's activity across its active members over a window",
    description: `${TENANT_ROWS} Audit outcomes, member link counts, the most frequent error groups and the latest failures; no process-wide figure. ${OBSERVABILITY_WINDOW} ${TENANT_GATE} MCP twin: \`observability_tenant_get_overview\`.`,
    access: 'observability',
    scopes: [SCOPES.observabilityTenant],
    query: ['since', 'until'],
    ok: { 200: 'TenantOverview' },
    errors: { 403: ['principal_not_allowed'], 404: ['view_disabled', 'not_found'] },
  },
  {
    method: 'get',
    path: '/observability/tenant/{orgId}/audit',
    operationId: 'searchTenantObservabilityAudit',
    tag: 'tenant-diagnostics',
    summary: "Tenant Audit Explorer: search an organization's audit records across its active members",
    description: `${TENANT_ROWS} The same filters, pages and polls as the caller's own Audit Explorer; cursors are sealed to this view and organization and never open elsewhere. Records never carry arguments, results, payloads or credentials. ${OBSERVABILITY_WINDOW} ${TENANT_GATE} MCP twin: \`observability_tenant_search_audit\`.`,
    access: 'observability',
    scopes: [SCOPES.observabilityTenant],
    query: [
      'since',
      'until',
      'action',
      'auditOutcome',
      'severity',
      'errorCode',
      'clientId',
      'actor',
      'connectionId',
      'tool',
      'pageLimit',
      'cursor',
      'after',
    ],
    ok: { 200: 'AuditPage' },
    errors: { 400: ['invalid_cursor'], 403: ['principal_not_allowed'], 404: ['view_disabled', 'not_found'] },
  },
  {
    method: 'get',
    path: '/observability/operator/overview',
    operationId: 'getOperatorObservabilityOverview',
    tag: 'operator-diagnostics',
    summary: 'Summarize the whole instance over a window: instance-wide aggregates only',
    description: `The one place instance-wide figures appear: audit outcomes of every owner, the number of active owners, the most frequent error groups (without record ids), connection health counts, pending approvals, failed jobs and MCP Events deliveries. Never one owner's records or ids. ${OBSERVABILITY_WINDOW} ${OPERATOR_GATE} MCP twin: \`observability_operator_get_overview\`.`,
    access: 'observability',
    scopes: [SCOPES.observabilityOperator],
    query: ['since', 'until'],
    ok: { 200: 'OperatorOverview' },
    errors: { 403: ['principal_not_allowed'], 404: ['view_disabled'] },
  },
  {
    method: 'get',
    path: '/observability/operator/health',
    operationId: 'getOperatorObservabilityHealth',
    tag: 'operator-diagnostics',
    summary: "Exact per-process recording, exporter and trace recorder health, and the instance's connection counts",
    description: `Process figures are exact and come from the answering Worker isolate or Node process only. ${OPERATOR_GATE} MCP twin: \`observability_operator_get_health\`.`,
    access: 'observability',
    scopes: [SCOPES.observabilityOperator],
    ok: { 200: 'OperatorHealth' },
    errors: { 403: ['principal_not_allowed'], 404: ['view_disabled'] },
  },
];

const SUBSCRIPTIONS_ONLY =
  'Mounted only with `SUBSCRIPTIONS_ENABLED=true`; otherwise every path answers 404 `subscriptions_disabled` without reading the token.';
const SUBSCRIPTION_GATE =
  "Needs a person's token, or an agent's acting for one (`delegated`); a service or enterprise principal gets 403 `principal_not_allowed`. The subscription access service checks the scope and the owner's grant to this token's client and session on every call; an account another owner holds, a missing one and one this client holds no grant on are one 404 `not_found`.";
const SUBSCRIPTION_PARTIAL =
  'An account this client may not use is listed in `errors` (with `not_found`, `refresh_unavailable` or `internal_error`) beside the others; a refusal of the caller (scope, principal kind, invalid request) answers the whole call.';
const SUBSCRIPTION_INTENT = `Creates a single-use intent bound to the owner, this client and session that expires after ${INTENT_TTL_SECONDS} seconds (at most ${MAX_PENDING_INTENTS} undecided per owner and ${MAX_PENDING_INTENTS_PER_CLIENT} per client, else 409 \`too_many_intents\`). Nothing changes until the owner decides it on the trusted page \`confirmationUrl\` (\`{origin}${CONFIRMATION_PATH}/{intentId}\`); follow the decision with \`GET /subscriptions/intents/{intentId}\`. The intent commits with its audit record (503 \`audit_unavailable\` when that fails, and nothing is stored).`;

const SCHEDULING_ONLY =
  'Served only with `SUBSCRIPTION_SCHEDULING_ENABLED=true` as well; otherwise 404 `scheduling_disabled`.';

/** The subscription API (`SUBSCRIPTIONS_ENABLED`): the REST twin of the six subscription tools. */
const SUBSCRIPTION_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/subscriptions',
    operationId: 'listSubscriptions',
    tag: 'subscriptions',
    summary: 'List the subscription accounts the owner granted this client read access to',
    description: `Page with \`limit\` and \`offset\` (\`nextOffset\`). ${SUBSCRIPTION_GATE} ${SUBSCRIPTIONS_ONLY} MCP twin: \`subscription_list\`.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsRead],
    query: ['subscriptionLimit', 'offset'],
    ok: { 200: 'SubscriptionList' },
  },
  {
    method: 'get',
    path: '/subscriptions/usage',
    operationId: 'getSubscriptionUsage',
    tag: 'subscriptions',
    summary: 'Read the stored quota of granted accounts: pools, windows, reset times, provenance and freshness',
    description: `Reads stored snapshots only and never asks a device or provider to refresh. A pool several devices report counts once; \`remainingPercent\` null means unknown, never zero or unlimited. Name accounts with \`accountIds\`, or page through every granted account with \`limit\` and \`offset\` (not both). ${SUBSCRIPTION_PARTIAL} ${SUBSCRIPTION_GATE} ${SUBSCRIPTIONS_ONLY} MCP twin: \`subscription_usage\`.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsRead],
    query: [
      'subscriptionAccountIds',
      'usageLimit',
      'offset',
      'maxAgeSeconds',
      'subscriptionGroups',
      'subscriptionWorkspace',
    ],
    ok: { 200: 'SubscriptionUsage' },
  },
  {
    method: 'get',
    path: '/subscriptions/schedule',
    operationId: 'scheduleSubscriptions',
    tag: 'subscriptions',
    summary: 'Advisory scheduling: rank granted pools for one provider and model group, with reasons',
    description: `A dry run that never dispatches work (\`mode: advisory\`, \`dispatch: not_enabled\`). Considers only accounts of \`provider\` this client and session hold a \`read\` grant on (at most ${MAX_SCHEDULING_ACCOUNTS}; \`truncated\` beyond), and mentions no other. Until the owner opts in on the console (\`policy.optedIn\` false) nothing is read or recommended. Each pool is excluded with every reason that applies (owner exclusion, model group, no linked or no online device, unknown, stale, expired or exhausted quota); the rest rank by their lowest remaining share, then online devices, then freshness. Needs \`${SCOPES.subscriptionsSchedule}\` and \`${SCOPES.subscriptionsRead}\`. ${SCHEDULING_ONLY} ${SUBSCRIPTION_GATE} MCP twin: \`subscription_schedule\`.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsSchedule, SCOPES.subscriptionsRead],
    query: ['scheduleProvider', 'scheduleModel', 'maxAgeSeconds'],
    ok: { 200: 'SubscriptionSchedule' },
    errors: { 404: ['scheduling_disabled'] },
  },
  {
    method: 'post',
    path: '/subscriptions/refresh',
    operationId: 'refreshSubscriptions',
    tag: 'subscriptions',
    summary: 'Ask the sources of granted accounts for a newer observation',
    description: `Each account needs a \`refresh\` grant (a \`read\` grant does not stand in). Answers at once with a status per account and never returns figures; read them with \`GET /subscriptions/usage\`. 503 \`refresh_unavailable\` when this instance has no refresh service. ${SUBSCRIPTION_PARTIAL} ${SUBSCRIPTION_GATE} ${SUBSCRIPTIONS_ONLY} MCP twin: \`subscription_refresh\`.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsRefresh],
    body: 'SubscriptionRefreshRequest',
    ok: { 200: 'SubscriptionRefreshResult' },
    errors: { 503: ['refresh_unavailable'] },
  },
  {
    method: 'get',
    path: '/subscriptions/{accountId}/diagnosis',
    operationId: 'diagnoseSubscription',
    tag: 'subscriptions',
    summary: "One granted account's linked devices and sources, with their status and last observation",
    description: `Needs a \`diagnose\` grant. Never a figure or an identity digest. ${SUBSCRIPTION_GATE} ${SUBSCRIPTIONS_ONLY} MCP twin: \`subscription_diagnose\`.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsDiagnose],
    ok: { 200: 'SubscriptionDiagnosis' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'post',
    path: '/subscriptions/intents',
    operationId: 'requestSubscriptionAccess',
    tag: 'subscriptions',
    summary: 'Ask the owner to grant this client access to a subscription account',
    description: `The token must hold the scope of every access asked for (\`subscriptions:read\`, \`:refresh\`, \`:diagnose\`), and \`subscriptions:manage\` too for \`kind: connect\`. A \`redirectUri\` must be http(s) on a loopback host or https on this gateway. ${SUBSCRIPTION_INTENT} ${SUBSCRIPTION_GATE} ${SUBSCRIPTIONS_ONLY} MCP twin: \`subscription_connect\`.`,
    access: 'subscriptions',
    scopes: [],
    body: 'NewSubscriptionIntentRequest',
    ok: { 201: 'SubscriptionIntentResult' },
    errors: { 404: ['not_found'], 409: ['too_many_intents'], 503: ['audit_unavailable'] },
  },
  {
    method: 'get',
    path: '/subscriptions/intents/{intentId}',
    operationId: 'getSubscriptionIntent',
    tag: 'subscriptions',
    summary: "Follow one of this client's intents: pending, approved (with the account), denied or expired",
    description: `Only the client and session that asked see it; anyone else gets 404 \`not_found\`. \`confirmationUrl\` is null once the intent is decided or expired. ${SUBSCRIPTIONS_ONLY} MCP twin: \`subscription_connect\` or \`subscription_disconnect\` with \`intentId\`.`,
    access: 'subscriptions',
    scopes: [],
    ok: { 200: 'SubscriptionIntentResult' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'post',
    path: '/subscriptions/{accountId}/disconnect',
    operationId: 'requestSubscriptionDisconnect',
    tag: 'subscriptions',
    summary: 'Ask the owner to disconnect (delete) one of their subscription accounts',
    description: `Needs \`subscriptions:manage\` (a person). Approving deletes the account: its devices are unlinked, its figures deleted and every grant on it revoked. ${SUBSCRIPTION_INTENT} ${SUBSCRIPTION_GATE} ${SUBSCRIPTIONS_ONLY} MCP twin: \`subscription_disconnect\`.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    body: 'SubscriptionDisconnectRequest',
    ok: { 201: 'SubscriptionIntentResult' },
    errors: { 404: ['not_found'], 409: ['too_many_intents'], 503: ['audit_unavailable'] },
  },
];

const DEVICE_CALLER = `${SUBSCRIPTIONS_ONLY} The device's own sign-in: a person (\`user\`) token holding \`${SCOPES.subscriptionsReport}\` (a delegated, service or enterprise token gets \`principal_not_allowed\`), the scope the \`ak\` CLI asks for alone; it never decides a pairing or consent. A device grant serves only the owner, client and session (the token's \`grant_id\`) that asked for it; any other caller gets 404 \`not_found\`, as for a missing id. It writes snapshots for its binding and reads its own status, never quota, accounts or tools.`;
const DECIDER_CALLER = `${SUBSCRIPTIONS_ONLY} The owner's trusted decision surface: a person holding \`${SCOPES.subscriptionsManage}\` and none of ${DECIDER_FORBIDDEN_SCOPES.map((scope) => `\`${scope}\``).join(', ')} (\`separation_of_duties\`), signed in through the pinned decider client \`CONSOLE_OAUTH_CLIENT_ID\` (which \`SUBSCRIPTIONS_ENABLED\` requires), never the client that asked (\`self_approval\`).`;
const DEVICE_GATE_403 = { 403: ['principal_not_allowed'] } as const;
const DECIDER_GATE_403 = { 403: ['principal_not_allowed', 'separation_of_duties'] } as const;
const SUBSCRIPTION_DEVICE_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/subscriptions/devices/identity-salt',
    operationId: 'getSubscriptionIdentitySalt',
    tag: 'subscription-devices',
    summary: "A device reads its owner's identity salt, the key of its accountKey digest",
    description: `${SUBSCRIPTIONS_ONLY} The device's own sign-in: a person (\`user\`) token holding \`${SCOPES.subscriptionsReport}\` (a delegated, service or enterprise token gets \`principal_not_allowed\`). Answers the owner's salt, created with 256 random bits on the first call (concurrent first calls answer the same one) and the same on every later call and device; no other route or scope returns it. Compute \`accountKey\` as \`akd1_\` + unpadded base64url(HMAC-SHA-256(key = the 32 bytes the salt decodes to, message = UTF-8 of provider ‖ 0x00 ‖ providerAccountId)), so every device of the owner derives the same key for one provider account and two owners never share one. \`Cache-Control: no-store\`; the salt is never logged or audited, only its creation. Its creation commits with its audit record.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsReport],
    ok: { 200: 'IdentitySaltView' },
    errors: merge(DEVICE_GATE_403, { 409: ['conflict'], ...AUDIT_503 }),
  },
  {
    method: 'post',
    path: '/subscriptions/devices/pairings',
    operationId: 'pairSubscriptionDevice',
    tag: 'subscription-devices',
    summary: 'A signed-in device asks its owner to let it report one provider integration',
    description: `${DEVICE_CALLER} The pairing waits ${PAIRING_TTL_SECONDS} s for the owner's decision; asking again for the same device, provider, integration and identity returns the pending one. At most ${MAX_PENDING_PAIRINGS} undecided pairings per owner and ${MAX_PENDING_PAIRINGS_PER_CLIENT} per client. Committed with its audit record. Poll \`GET /subscriptions/devices/grants/{id}\` for the decision.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsReport],
    body: 'PairDeviceRequest',
    ok: { 201: 'DeviceGrantView' },
    errors: merge(DEVICE_GATE_403, { 409: ['too_many_pairings'], ...AUDIT_503 }),
  },
  {
    method: 'get',
    path: '/subscriptions/devices/grants/{id}',
    operationId: 'getSubscriptionDeviceStatus',
    tag: 'subscription-devices',
    summary: "A device reads its own grant: its state, its binding's generation and the refresh it should answer",
    description: `${DEVICE_CALLER} Poll every \`pollAfterSeconds\` (${DEVICE_POLL_SECONDS} s); a poll marks the device online for refresh. When \`refresh\` is set, observe now and submit a snapshot. Outbound only: the gateway never connects to a device.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsReport],
    ok: { 200: 'DeviceStatusView' },
    errors: merge(DEVICE_GATE_403, { 404: ['not_found'] }),
  },
  {
    method: 'post',
    path: '/subscriptions/devices/grants/{id}/snapshots',
    operationId: 'submitSubscriptionSnapshot',
    tag: 'subscription-devices',
    summary: "A device submits one subscriptions/v1 snapshot for its grant's binding",
    description: `${DEVICE_CALLER} The body is the snapshot itself, at most ${MAX_SNAPSHOT_BYTES} bytes (413 before it is read whole), and \`generation\` the binding's current generation. Observed at most ${MAX_SNAPSHOT_AGE_SECONDS} s before (\`snapshot_too_old\`) and ${MAX_CLOCK_SKEW_SECONDS} s after (\`clock_skew\`, with \`serverTime\`) the gateway receives it. A retry of the stored observation answers 200 with \`duplicate: true\` at once, even within the pacing interval; an older one is \`stale_snapshot\`; a changed binding answers \`generation_mismatch\` with the current \`generation\`. \`error\` and \`unknown\` reports keep the last good figures. Any other submission is paced at one per ${MIN_SUBMIT_INTERVAL_SECONDS} s per grant (429 with Retry-After) before it is refused or stored; not charged to \`api_mutation\`. Refusals of an unknown or inactive grant are recorded at most once per caller and minute.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsReport],
    query: ['generation'],
    body: 'SubscriptionSnapshotDocument',
    ok: { 200: 'DeviceSubmissionResult' },
    errors: merge(DEVICE_GATE_403, {
      400: ['invalid_snapshot'],
      403: ['device_grant_inactive'],
      404: ['not_found'],
      409: [
        'stale_snapshot',
        'generation_mismatch',
        'device_not_linked',
        'provider_mismatch',
        'source_mismatch',
        'identity_mismatch',
        'conflict',
      ],
      422: ['snapshot_too_old', 'clock_skew'],
      429: ['rate_limited'],
    }),
  },
  {
    method: 'put',
    path: '/subscriptions/devices/grants/{id}/registration',
    operationId: 'updateSubscriptionDeviceRegistration',
    tag: 'subscription-devices',
    summary: "The device's signed-in provider account or integration changed: register the new reporter",
    description: `${DEVICE_CALLER} A new stable identity moves the binding to the owner's account for it (created on first sight) unless the owner unlinked the binding or linked it by hand; any change grows the generation and deletes the binding's samples, so earlier writes are refused. Answers the new status.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsReport],
    body: 'DeviceRegistrationRequest',
    ok: { 200: 'DeviceStatusView' },
    errors: merge(DEVICE_GATE_403, { 403: ['device_grant_inactive'], 404: ['not_found'] }),
  },
  {
    method: 'delete',
    path: '/subscriptions/devices/grants/{id}',
    operationId: 'disconnectSubscriptionDevice',
    tag: 'subscription-devices',
    summary: 'The device gives its grant up: revoked, its binding unlinked and its samples deleted',
    description: `${DEVICE_CALLER} Committed with its audit record. Reporting again needs a new pairing the owner approves.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsReport],
    ok: { 204: null },
    errors: merge(DEVICE_GATE_403, { 404: ['not_found'], ...AUDIT_503 }),
  },
  {
    method: 'get',
    path: '/subscriptions/devices/pairings',
    operationId: 'listSubscriptionDevicePairings',
    tag: 'subscription-devices',
    summary: "The owner's device pairings and grants, newest first",
    description: DECIDER_CALLER,
    access: 'subscriptions',
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['pairingStatus', 'limit', 'offset'],
    ok: { 200: 'DeviceGrantList' },
    errors: DECIDER_GATE_403,
  },
  {
    method: 'get',
    path: '/subscriptions/devices/pairings/{id}',
    operationId: 'reviewSubscriptionDevicePairing',
    tag: 'subscription-devices',
    summary: 'The owner reviews a device pairing before deciding it',
    description: DECIDER_CALLER,
    access: 'subscriptions',
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    ok: { 200: 'DeviceGrantView' },
    errors: merge(DECIDER_GATE_403, { 403: ['self_approval'], 404: ['not_found'] }),
  },
  {
    method: 'post',
    path: '/subscriptions/devices/pairings/{id}/decision',
    operationId: 'decideSubscriptionDevicePairing',
    tag: 'subscription-devices',
    summary: 'The owner approves or denies a device pairing, once, before it expires',
    description: `${DECIDER_CALLER} Approving registers the device's binding and links it to \`accountId\`, or to the account of the device's stable identity; a device without one needs \`accountId\` (\`account_required\`). The activation commits with its audit record only while the pairing is pending and the binding linked, and revokes an earlier active grant of the same binding.`,
    access: 'subscriptions',
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'DevicePairingDecisionRequest',
    ok: { 200: 'DeviceGrantView' },
    errors: merge(DECIDER_GATE_403, {
      400: ['account_required'],
      403: ['self_approval'],
      404: ['not_found'],
      409: ['expired', 'already_decided', 'provider_mismatch', 'identity_mismatch', 'conflict'],
      ...AUDIT_503,
    }),
  },
  {
    method: 'delete',
    path: '/subscriptions/devices/pairings/{id}',
    operationId: 'revokeSubscriptionDevicePairing',
    tag: 'subscription-devices',
    summary: "The owner revokes a device's pending or active grant; its binding stays as it is",
    description: `${DECIDER_CALLER} Committed with its audit record.`,
    access: 'subscriptions',
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    ok: { 204: null },
    errors: merge(DECIDER_GATE_403, { 404: ['not_found'], ...AUDIT_503 }),
  },
];

const OWNER_CALLER = `${DECIDER_CALLER} The owner's own data: no grant is needed or consulted, and a client's grant never widens it.`;
const OWNER_CHANGE =
  'Counts against the `api_mutation` limit and commits with its audit record (503 `audit_unavailable` otherwise, and nothing changes).';
/** The owner's trusted decision surface (the console): their own accounts, devices, grants and intents. */
const SUBSCRIPTION_OWNER_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/subscriptions/owner/usage',
    operationId: 'listOwnerSubscriptionUsage',
    tag: 'subscription-owner',
    summary:
      "A page of the owner's accounts, each with its stored quota: plan, pools, windows, reset times and freshness",
    description: `${OWNER_CALLER} Reads stored snapshots only, never a refresh. At most ${MAX_OWNER_USAGE_PAGE} accounts per page; \`remainingPercent\` null means unknown.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['ownerUsageLimit', 'offset', 'maxAgeSeconds', 'ownerProvider'],
    ok: { 200: 'OwnerSubscriptionUsage' },
    errors: DECIDER_GATE_403,
  },
  {
    method: 'get',
    path: '/subscriptions/owner/accounts',
    operationId: 'listOwnerSubscriptionAccounts',
    tag: 'subscription-owner',
    summary: "A page of the owner's accounts without their quota, oldest first, optionally of one provider",
    description: `${OWNER_CALLER} The accounts to choose from when linking a device or approving a pairing; one query per page.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['subscriptionLimit', 'offset', 'ownerProvider'],
    ok: { 200: 'OwnerAccountList' },
    errors: DECIDER_GATE_403,
  },
  {
    method: 'get',
    path: '/subscriptions/owner/accounts/{accountId}',
    operationId: 'getOwnerSubscriptionAccount',
    tag: 'subscription-owner',
    summary: "One of the owner's accounts with its quota, its linked devices and the clients granted on it",
    description: OWNER_CALLER,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['maxAgeSeconds'],
    ok: { 200: 'OwnerSubscriptionAccount' },
    errors: merge(DECIDER_GATE_403, { 404: ['not_found'] }),
  },
  {
    method: 'get',
    path: '/subscriptions/owner/bindings',
    operationId: 'listOwnerSubscriptionBindings',
    tag: 'subscription-owner',
    summary: 'Every device and source binding of the owner, linked or not, oldest first',
    description: OWNER_CALLER,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['subscriptionLimit', 'offset'],
    ok: { 200: 'OwnerBindingList' },
    errors: DECIDER_GATE_403,
  },
  {
    method: 'get',
    path: '/subscriptions/owner/grants',
    operationId: 'listOwnerSubscriptionGrants',
    tag: 'subscription-owner',
    summary: "The owner's active grants on every account, oldest first, for grant review",
    description: OWNER_CALLER,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['subscriptionLimit', 'offset'],
    ok: { 200: 'OwnerGrantList' },
    errors: DECIDER_GATE_403,
  },
  {
    method: 'get',
    path: '/subscriptions/owner/intents',
    operationId: 'listOwnerSubscriptionIntents',
    tag: 'subscription-owner',
    summary:
      "The owner's open consent intents (grant, connect and disconnect), newest first: the undecided ones, and approved disconnects whose account still exists",
    description: `${OWNER_CALLER} An approved disconnect is listed while its account exists: its deletion did not commit, and approving it again finishes it.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['subscriptionLimit', 'offset'],
    ok: { 200: 'OwnerIntentList' },
    errors: DECIDER_GATE_403,
  },
  {
    method: 'get',
    path: '/subscriptions/owner/intents/{intentId}',
    operationId: 'reviewOwnerSubscriptionIntent',
    tag: 'subscription-owner',
    summary:
      'The owner reviews an intent before deciding it: the client, the access asked for and the accounts it concerns',
    description: `${OWNER_CALLER} An expired or decided intent is answered with its status; \`candidates\` lists the owner's accounts of its provider while it is pending and names none; \`unfinishedDisconnect\` marks an approved disconnect whose account still exists, which approving again finishes.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    ok: { 200: 'OwnerIntentReview' },
    errors: merge(DECIDER_GATE_403, { 403: ['self_approval'], 404: ['not_found'] }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/intents/{intentId}/decision',
    operationId: 'decideOwnerSubscriptionIntent',
    tag: 'subscription-owner',
    summary: 'The owner approves or denies an intent, once, before it expires',
    description: `${OWNER_CALLER} Approving a grant or connect intent grants the requesting client and session exactly the access asked for on the named or chosen account (of the intent's provider; a named device must be linked to it). Approving a disconnect deletes the account; when the deletion cannot commit after the approval did, 503 \`disconnect_incomplete\` says so and approving again finishes it. \`continueUrl\` is the intent's redirect target only when it passes the redirect check again. ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerIntentDecisionRequest',
    ok: { 200: 'OwnerIntentDecision' },
    errors: merge(DECIDER_GATE_403, {
      400: ['account_required'],
      403: ['self_approval'],
      404: ['not_found'],
      409: ['expired', 'already_decided', 'account_mismatch', 'provider_mismatch', 'device_not_linked', 'conflict'],
      503: ['audit_unavailable', 'disconnect_incomplete'],
    }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/accounts/{accountId}/refresh',
    operationId: 'refreshOwnerSubscriptionAccount',
    tag: 'subscription-owner',
    summary: "The owner asks the account's devices for a newer observation",
    description: `${OWNER_CALLER} The same bounded, coalesced refresh as \`POST /subscriptions/refresh\`; answers a status at once and never figures. Counts against the \`api_mutation\` limit. It changes no owner state, so it is recorded best effort (a refresh port failure too, as 500 \`internal_error\`), not as a durable change record.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerEmptyRequest',
    ok: { 200: 'OwnerRefreshResult' },
    errors: merge(DECIDER_GATE_403, { 404: ['not_found'], 503: ['refresh_unavailable'] }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/accounts/{accountId}/delete',
    operationId: 'deleteOwnerSubscriptionAccount',
    tag: 'subscription-owner',
    summary: 'The owner deletes an account: devices unlinked, figures deleted, grants revoked, pending intents denied',
    description: `${OWNER_CALLER} ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerEmptyRequest',
    ok: { 200: 'OwnerAccountDeleteResult' },
    errors: merge(DECIDER_GATE_403, { 404: ['not_found'], ...AUDIT_503 }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/bindings/{bindingId}/link',
    operationId: 'linkOwnerSubscriptionBinding',
    tag: 'subscription-owner',
    summary:
      'The owner links a device binding to one of their accounts (explicit linking, or reconnecting an unlinked one)',
    description: `${OWNER_CALLER} The account must be of the binding's provider and identity. ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerLinkRequest',
    ok: { 200: 'OwnerBindingEnvelope' },
    errors: merge(DECIDER_GATE_403, {
      404: ['not_found'],
      409: ['provider_mismatch', 'identity_mismatch', 'conflict'],
      ...AUDIT_503,
    }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/bindings/{bindingId}/unlink',
    operationId: 'unlinkOwnerSubscriptionBinding',
    tag: 'subscription-owner',
    summary: 'The owner unlinks a device binding: its samples go and its generation grows, so a late write is refused',
    description: `${OWNER_CALLER} ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerUnlinkRequest',
    ok: { 200: 'OwnerBindingEnvelope' },
    errors: merge(DECIDER_GATE_403, { 404: ['not_found'], 409: ['conflict'], ...AUDIT_503 }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/grants/{grantId}/revoke',
    operationId: 'revokeOwnerSubscriptionGrant',
    tag: 'subscription-owner',
    summary: 'The owner revokes one grant; effective for the next call',
    description: `${OWNER_CALLER} ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerEmptyRequest',
    ok: { 200: 'OwnerGrantRevokeResult' },
    errors: merge(DECIDER_GATE_403, { 404: ['not_found'], ...AUDIT_503 }),
  },
  {
    method: 'get',
    path: '/subscriptions/owner/scheduling-policy',
    operationId: 'getOwnerSchedulingPolicy',
    tag: 'subscription-owner',
    summary: "The owner's scheduling policy: opted in or not, and the accounts kept out of recommendations",
    description: `${OWNER_CALLER} ${SCHEDULING_ONLY} Opted out with nothing excluded until the owner sets it.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    ok: { 200: 'SchedulingPolicyView' },
    errors: merge(DECIDER_GATE_403, { 404: ['scheduling_disabled'] }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/scheduling-policy',
    operationId: 'setOwnerSchedulingPolicy',
    tag: 'subscription-owner',
    summary: 'The owner opts in or out of scheduling recommendations and names the accounts to keep out',
    description: `${OWNER_CALLER} ${SCHEDULING_ONLY} Replaces the whole policy; effective for the next recommendation. It never enables execution. ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'SchedulingPolicyRequest',
    ok: { 200: 'SchedulingPolicyView' },
    errors: merge(DECIDER_GATE_403, { 404: ['scheduling_disabled'], ...AUDIT_503 }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/clients/revoke',
    operationId: 'revokeOwnerSubscriptionClient',
    tag: 'subscription-owner',
    summary: "The owner revokes every grant of one client, in every session; other clients' grants stay",
    description: `${OWNER_CALLER} ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerClientRevokeRequest',
    ok: { 200: 'OwnerClientRevokeResult' },
    errors: merge(DECIDER_GATE_403, AUDIT_503),
  },
  {
    method: 'get',
    path: '/subscriptions/owner/history/settings',
    operationId: 'getOwnerSubscriptionHistorySettings',
    tag: 'subscription-owner',
    summary: "The owner's quota history and alert settings; both are off until the owner turns them on",
    description: OWNER_CALLER,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    ok: { 200: 'OwnerHistorySettings' },
    errors: DECIDER_GATE_403,
  },
  {
    method: 'post',
    path: '/subscriptions/owner/history/settings',
    operationId: 'updateOwnerSubscriptionHistorySettings',
    tag: 'subscription-owner',
    summary:
      'The owner turns quota history or alerts on or off and sets the retention and low-quota threshold; turning one off deletes what it kept',
    description: `${OWNER_CALLER} ${OWNER_CHANGE} A body that changes nothing (empty, or the stored values) writes and records nothing and answers the current settings.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerHistorySettingsRequest',
    ok: { 200: 'OwnerHistorySettings' },
    errors: merge(DECIDER_GATE_403, AUDIT_503),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/history/delete',
    operationId: 'deleteOwnerSubscriptionHistory',
    tag: 'subscription-owner',
    summary: 'The owner deletes their stored quota history, of one account or of all; the setting stays',
    description: `${OWNER_CALLER} ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerHistoryDeleteRequest',
    ok: { 200: 'OwnerHistoryDeleteResult' },
    errors: merge(DECIDER_GATE_403, AUDIT_503),
  },
  {
    method: 'get',
    path: '/subscriptions/owner/accounts/{accountId}/history',
    operationId: 'getOwnerSubscriptionHistory',
    tag: 'subscription-owner',
    summary:
      "One account's provider-reported quota history in 15-minute buckets (a coarser step over a long period), beside the owner-entered cost and the (unavailable) local estimate",
    description: `${OWNER_CALLER} Samples carry only allowlisted window fields: no device, binding, integration, identity digest or exact observation time. Empty while history is off.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['historyDays'],
    ok: { 200: 'OwnerAccountHistory' },
    errors: merge(DECIDER_GATE_403, { 404: ['not_found'] }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/accounts/{accountId}/cost',
    operationId: 'setOwnerSubscriptionCost',
    tag: 'subscription-owner',
    summary: 'The owner states or clears what they pay for one account; kept apart from provider-reported usage',
    description: `${OWNER_CALLER} ${OWNER_CHANGE} The audit record never carries the amount.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'OwnerCostRequest',
    ok: { 200: 'OwnerCostResult' },
    errors: merge(DECIDER_GATE_403, { 404: ['not_found'], ...AUDIT_503 }),
  },
  {
    method: 'get',
    path: '/subscriptions/owner/alerts',
    operationId: 'listOwnerSubscriptionAlerts',
    tag: 'subscription-owner',
    summary:
      "The owner's deduplicated quota alerts (low quota, window reset, stale device, reconnect needed), evaluated from stored state on read",
    description: `${OWNER_CALLER} One alert per condition: it resolves when the condition ends (\`reset\` when a low window's period ended, \`removed\` when the binding of a \`stale_device\` or \`reconnect_needed\` alert was unlinked or revoked, \`recovered\` otherwise) and re-opens, counting the return, when it comes back after \`recovered\` within the same period (a low window low again in a new period starts afresh). Evaluated only here, at most once a minute per owner (a read in between lists what is stored, and a settings change makes the next read evaluate), never on the scheduled path; empty with \`enabled: false\` while alerts are off.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['alertStatus', 'subscriptionLimit', 'offset'],
    ok: { 200: 'OwnerAlertList' },
    errors: DECIDER_GATE_403,
  },
];

const GATEWAY_SOURCE_ONLY =
  "Needs `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED=true` (off by default; 404 `gateway_source_disabled` otherwise). OpenCode's terms forbid making a key available to a third party without its written approval, so an operator turns it on only for a gateway run by the subscriber or with that approval (ADR 0029).";
const GATEWAY_SOURCE_KEY = `The key is write-only: sealed at rest with the data keyring, bound to the owner and the source, and never returned, logged or audited. It is sent only to the fixed \`${OPENCODE_GO_USAGE_URL}\`, no redirect is followed (502 \`redirect_refused\`), and a key OpenCode refuses is never stored (422 \`credential_rejected\` or \`no_subscription\`).`;
const GATEWAY_SOURCE_READ = `Reads the provider on this request only (never on the scheduled path) and records the reading as a \`subscriptions/v1\` snapshot of source kind \`gateway\`, merged with device readings like any other binding.`;
/** The owner's gateway-managed OpenCode Go sources (ADR 0029). */
const GATEWAY_SOURCE_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/subscriptions/owner/gateway-sources',
    operationId: 'listOwnerGatewaySources',
    tag: 'subscription-owner',
    summary: "The owner's gateway-managed sources, oldest first, never a key",
    description: `${OWNER_CALLER} Answered whenever subscriptions are on, so a stored key can always be found and deleted.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    query: ['subscriptionLimit', 'offset'],
    ok: { 200: 'GatewaySourceList' },
    errors: DECIDER_GATE_403,
  },
  {
    method: 'post',
    path: '/subscriptions/owner/gateway-sources',
    operationId: 'createOwnerGatewaySource',
    tag: 'subscription-owner',
    summary: 'The owner stores an OpenCode Go API key for one of their accounts and takes a first reading',
    description: `${OWNER_CALLER} ${GATEWAY_SOURCE_ONLY} ${GATEWAY_SOURCE_KEY} ${GATEWAY_SOURCE_READ} One source per account and at most ${MAX_GATEWAY_SOURCES_PER_OWNER} per owner. A half-finished deletion of the account's source is finished first (503 \`cleanup_incomplete\` when it fails again). ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'GatewaySourceCreateRequest',
    ok: { 201: 'GatewaySourceReadResult' },
    errors: merge(DECIDER_GATE_403, {
      404: ['not_found', 'gateway_source_disabled'],
      409: ['provider_mismatch', 'source_exists', 'limit_reached', 'conflict'],
      422: ['credential_rejected', 'no_subscription'],
      502: ['redirect_refused', 'provider_rate_limited', 'provider_unavailable'],
      503: ['audit_unavailable', 'cleanup_incomplete'],
    }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/gateway-sources/{sourceId}/rotate',
    operationId: 'rotateOwnerGatewaySource',
    tag: 'subscription-owner',
    summary: "The owner replaces a source's key; the old key's readings go and a late one is refused",
    description: `${OWNER_CALLER} ${GATEWAY_SOURCE_ONLY} ${GATEWAY_SOURCE_KEY} The binding starts a new generation, so a reading still in flight with the old key is refused. ${OWNER_CHANGE}`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'GatewaySourceRotateRequest',
    ok: { 200: 'GatewaySourceReadResult' },
    errors: merge(DECIDER_GATE_403, {
      404: ['not_found', 'gateway_source_disabled'],
      409: ['conflict'],
      422: ['credential_rejected', 'no_subscription'],
      502: ['redirect_refused', 'provider_rate_limited', 'provider_unavailable'],
      ...AUDIT_503,
    }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/gateway-sources/{sourceId}/refresh',
    operationId: 'refreshOwnerGatewaySource',
    tag: 'subscription-owner',
    summary: 'The owner asks the gateway to read the provider now with the stored key',
    description: `${OWNER_CALLER} ${GATEWAY_SOURCE_ONLY} ${GATEWAY_SOURCE_READ} At most once per ${GATEWAY_REFRESH_INTERVAL_SECONDS} seconds per source (429 \`rate_limited\` with \`Retry-After\`). A provider failure is stored as an \`error\` report, which keeps the last good figures, and answered as that failure. Counts against the \`api_mutation\` limit; recorded best effort.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'GatewaySourceEmptyRequest',
    ok: { 200: 'GatewaySourceReadResult' },
    errors: merge(DECIDER_GATE_403, {
      404: ['not_found', 'gateway_source_disabled'],
      409: ['device_not_linked'],
      422: ['credential_rejected', 'no_subscription'],
      429: ['rate_limited'],
      502: ['redirect_refused', 'provider_rate_limited', 'provider_unavailable'],
    }),
  },
  {
    method: 'post',
    path: '/subscriptions/owner/gateway-sources/{sourceId}/delete',
    operationId: 'deleteOwnerGatewaySource',
    tag: 'subscription-owner',
    summary: 'The owner deletes a source: the sealed key is wiped, then its binding and readings go',
    description: `${OWNER_CALLER} Answered whenever subscriptions are on, whatever the feature flag says. Wiping the key commits with its audit record; when the cleanup after it fails, 503 \`cleanup_incomplete\` says so, the source lists as \`deleting\` (holding no key) and deleting again finishes it. OpenCode documents no key revocation API (\`providerRevoked\` is false): revoke the key in the OpenCode console. Counts against the \`api_mutation\` limit.`,
    access: 'subscriptions',
    scopes: [SCOPES.subscriptionsManage],
    forbidden: DECIDER_FORBIDDEN_SCOPES,
    body: 'GatewaySourceEmptyRequest',
    ok: { 200: 'GatewaySourceDeleteResult' },
    errors: merge(DECIDER_GATE_403, { 404: ['not_found'], 503: ['audit_unavailable', 'cleanup_incomplete'] }),
  },
];

const WORKFLOWS_ONLY =
  'Mounted only when the instance sets `GATEWAY_WORKFLOWS_ENABLED=true`; otherwise answered with 404. Runs start over MCP (`mcp_run_workflow`, `mcp:invoke`), never here.';
/** Workflow store refusals by status, restricted to the ones an operation can meet. */
const workflowFailures = (only: readonly (keyof typeof WORKFLOW_WRITE_FAILURES)[]) =>
  byStatus(Object.fromEntries(Object.entries(WORKFLOW_WRITE_FAILURES).map(([code, [status]]) => [code, status])), only);
const WORKFLOW_SAVE_RULES = `A definition holds at most ${MAX_WORKFLOW_STEPS} steps (parallel groups of 2 to ${MAX_PARALLEL_STEPS} steps count each step) and ${MAX_WORKFLOW_DEFINITION_BYTES} bytes. Each step names one of your connections and a tool catalogued on it (\`invalid_target\` otherwise); every reference must name a declared input or an earlier step outside its own parallel group (\`invalid_workflow\` otherwise, so steps never form a cycle); a literal that looks like a credential is refused with \`credential_in_definition\`. Messages name JSON paths, never values.`;

const WORKFLOW_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/workflows',
    operationId: 'listWorkflows',
    tag: 'workflows',
    summary: "List the caller's saved workflows, by name",
    description: WORKFLOWS_ONLY,
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'WorkflowList' },
  },
  {
    method: 'post',
    path: '/workflows',
    operationId: 'createWorkflow',
    tag: 'workflows',
    summary: 'Save a workflow: declared inputs and steps over governed tool calls',
    description: `${WORKFLOWS_ONLY} ${WORKFLOW_SAVE_RULES} At most ${MAX_WORKFLOWS_PER_OWNER} workflows per owner. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'WorkflowRequest',
    ok: { 201: 'WorkflowEnvelope' },
    errors: merge(
      { 400: ['invalid_name', 'invalid_workflow', 'credential_in_definition', 'invalid_target'] },
      workflowFailures(['name_taken', 'limit_reached']),
      AUDIT_503,
    ),
  },
  {
    method: 'get',
    path: '/workflows/{id}',
    operationId: 'getWorkflow',
    tag: 'workflows',
    summary: 'One saved workflow',
    description: WORKFLOWS_ONLY,
    access: 'manage',
    ok: { 200: 'WorkflowEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'put',
    path: '/workflows/{id}',
    operationId: 'replaceWorkflow',
    tag: 'workflows',
    summary: 'Replace a saved workflow; a run blocked on the earlier revision can no longer be resumed',
    description: `${WORKFLOWS_ONLY} ${WORKFLOW_SAVE_RULES} ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'WorkflowReplaceRequest',
    ok: { 200: 'WorkflowEnvelope' },
    errors: merge(
      { 400: ['invalid_name', 'invalid_workflow', 'credential_in_definition', 'invalid_target'] },
      workflowFailures(['not_found', 'name_taken', 'conflict']),
      AUDIT_503,
    ),
  },
  {
    method: 'delete',
    path: '/workflows/{id}',
    operationId: 'deleteWorkflow',
    tag: 'workflows',
    summary: 'Delete a saved workflow with its run history',
    description: `${WORKFLOWS_ONLY} ${DURABLE_AUDIT}`,
    access: 'manage',
    ok: { 204: null },
    errors: merge({ 404: ['not_found'] }, AUDIT_503),
  },
  {
    method: 'get',
    path: '/workflows/{id}/skill',
    operationId: 'exportWorkflowSkill',
    tag: 'workflows',
    summary: 'The workflow as SKILL.md text for agents: inputs, steps and how to run and resume it',
    description: `${WORKFLOWS_ONLY} Written from the saved definition and connection names only, so it never holds a credential, run input or step output.`,
    access: 'manage',
    ok: { 200: 'WorkflowSkillExport' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/workflows/{id}/runs',
    operationId: 'listWorkflowRuns',
    tag: 'workflows',
    summary: 'Redacted run history of a workflow, newest first: statuses and error codes, never values',
    description: `${WORKFLOWS_ONLY} Runs are kept ${WORKFLOW_RUN_RETENTION_DAYS} days and deleted with their workflow.`,
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'WorkflowRunList' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/workflows/{id}/runs/{runId}',
    operationId: 'getWorkflowRun',
    tag: 'workflows',
    summary: "One run with each step's status, error code, duration, attempts, fingerprint and argument digest",
    description: `${WORKFLOWS_ONLY} A step's invocation id correlates it with its \`gateway.tool.invoke\` audit rows.`,
    access: 'manage',
    ok: { 200: 'WorkflowRunDetail' },
    errors: { 404: ['not_found'] },
  },
];

const API_VAULT_ONLY =
  'Mounted only when the instance sets `API_VAULT_ENABLED=true`; otherwise answered with 404. Only for a connection added with `kind: "rest"` (`not_rest_connection` otherwise). Calls go over MCP (`mcp:invoke`), never here.';
const API_VAULT_REBUILD =
  "The catalog is then rebuilt from the stored definitions: a new operation always starts quarantined (whatever `UPSTREAM_REQUIRE_TOOL_APPROVAL` says), and a changed operation or a retargeted environment changes the tool fingerprint, which quarantines the tool and voids its pending approvals until a person approves it again. No write brings back an approval given earlier: changing a definition or the active environment back to one approved before still waits for a fresh review (a manager's hold is kept). The change records its client as the operations' last editor, and that client can never approve them (`separation_of_duties`): a person approves from another client, such as the console.";
const OPERATION_RULES = `An operation names a method, a path template under the base URL (placeholders are path parameters or environment variables, and \`{{name}}\` always an environment variable; no \`%\`, dot or empty segments), scalar path, query and header parameters, fixed \`headers\` and \`query\` values (which may reference environment variables as \`{{name}}\`), an optional JSON body (never on GET or HEAD), an optional \`pagination\` spec (\`cursor\`, \`page\`, \`offset\` or \`link\` style; only \`read\` operations are ever paged) and a declared risk (\`read\` only on GET or HEAD, \`write\`, \`destructive\`, default \`unknown\`). Header parameters and fixed headers can never name a credential, hop-by-hop or forwarding header. At most ${API_VAULT_LIMITS.maxOperationsPerConnection} operations per connection. Messages name fields, never values.`;

const IMPORT_RULES = `Formats: OpenAPI 3.0 and 3.1 (JSON or a safe YAML subset: no anchors, aliases, tags or several documents), Postman Collection v2.1 (and v2.0) and Postman environments, cURL commands, dotenv lines, and the gateway's own \`agentkit.api-collection/v1\` export; \`format: "auto"\` detects them. Bounds: ${IMPORT_LIMITS.maxDocumentBytes} bytes, ${IMPORT_LIMITS.maxDepth} levels, ${IMPORT_LIMITS.maxNodes} values, ${IMPORT_LIMITS.maxCollectionItems} entries per array or object, ${IMPORT_LIMITS.maxRefDepth} \`$ref\` hops and ${IMPORT_LIMITS.maxRefExpansion} values inlined from references; only local \`#/\` references are resolved, any other is refused (\`unsupported_ref\`) and nothing is ever fetched. Postman scripts are never run. Imported definitions never hold a secret: credential headers, parameters, variables, auth values and values that look like a credential are dropped and listed in \`omissions\`, the auth scheme maps to a credential type and placement only, and examples are not kept. Operations or environments that fail validation become omissions; a document that cannot be parsed writes nothing and deletes nothing.`;
const IMPORT_APPLY = `The apply parses the same document again and is refused with \`import_stale\` unless its preview digest still matches (the document and the collection are unchanged). \`include\` selects operations and environments by name (all by default); each conflicting item is kept unless \`conflicts\` says \`replace\` or \`rename\` (with a new \`name\`); \`remove\` deletes only the operations named, each one the document no longer holds. A replaced environment takes the document's base URL and credential placement and sets the variables it names over the stored ones; its credential, other variables and call policy binding stay. \`credentials\` seals a credential into a named imported environment (the only way a secret enters an import); an environment created for an API that declares a credential otherwise waits for one (calls answer \`auth_required\`).`;
const VERSIONS = `Every change to a collection's definitions (operations and the non-secret fields of its environments) records an immutable version in the change's own batch, at most ${MAX_VERSIONS} per connection (the oldest are pruned); credentials are never part of one.`;

const API_VAULT_IMPORT_OPERATIONS: readonly Operation[] = [
  {
    method: 'post',
    path: '/connections/rest-import/preview',
    operationId: 'previewRestCollectionImport',
    tag: 'api-vault',
    summary: 'Preview a new REST collection from a document; nothing is written',
    description: `${API_VAULT_ONLY} ${IMPORT_RULES} Answers the operations and environments as they would be stored, the diff, the omissions and the digest the apply needs.`,
    access: 'manage',
    body: 'ImportPreviewRequest',
    ok: { 200: 'CollectionImportPreview' },
    errors: {
      400: ['invalid_import', 'import_too_complex', 'unsupported_ref', 'invalid_request'],
      413: ['import_too_large'],
    },
  },
  {
    method: 'post',
    path: '/connections/rest-import/apply',
    operationId: 'createRestCollectionFromImport',
    tag: 'api-vault',
    summary: 'Create a REST connection from a previewed document',
    description: `${API_VAULT_ONLY} ${IMPORT_APPLY} The new connection has no connection credential; \`active\` names the active environment (the first by default), whose destination, like every other, is checked now (DNS included). ${DURABLE_AUDIT} ${API_VAULT_REBUILD}`,
    dryRun: true,
    access: 'manage',
    body: 'ImportCreateRequest',
    ok: { 201: 'CollectionImportResult' },
    errors: merge(
      {
        400: [
          'invalid_import',
          'import_too_complex',
          'unsupported_ref',
          'invalid_request',
          'invalid_credential',
          'invalid_operation',
          ...S.DESTINATION_CODES,
        ],
        409: ['import_stale', 'name_taken', 'limit_reached'],
        413: ['import_too_large'],
      },
      AUDIT_503,
    ),
  },
  {
    method: 'post',
    path: '/connections/{id}/import/preview',
    operationId: 'previewRestImport',
    tag: 'api-vault',
    summary: 'Preview importing a document into a REST connection: diff, conflicts and omissions; nothing is written',
    description: `${API_VAULT_ONLY} ${IMPORT_RULES} The diff reads as a resync against the collection as it stands (added, changed and removed operations, with breaking changes: a removed operation, a changed method or path, a new required parameter or body, a removed or moved parameter, a narrowed type); an environment file leaves the operations alone, and environments are never removed.`,
    access: 'manage',
    body: 'ImportPreviewRequest',
    ok: { 200: 'CollectionImportPreview' },
    errors: {
      400: ['invalid_import', 'import_too_complex', 'unsupported_ref', 'invalid_request'],
      404: ['not_found'],
      409: ['not_rest_connection'],
      413: ['import_too_large'],
    },
  },
  {
    method: 'post',
    path: '/connections/{id}/import/apply',
    operationId: 'applyRestImport',
    tag: 'api-vault',
    summary: 'Apply a previewed import: a selective merge with a strategy per conflict',
    description: `${API_VAULT_ONLY} ${IMPORT_APPLY} New environments are added inactive. A credential set on an existing environment voids every approval of the connection still usable. ${DURABLE_AUDIT} ${API_VAULT_REBUILD}`,
    dryRun: true,
    access: 'manage',
    body: 'ImportApplyRequest',
    ok: { 200: 'CollectionImportResult' },
    errors: merge(
      {
        400: [
          'invalid_import',
          'import_too_complex',
          'unsupported_ref',
          'invalid_request',
          'invalid_credential',
          'invalid_operation',
          ...S.DESTINATION_CODES,
        ],
        404: ['not_found'],
        409: ['not_rest_connection', 'import_stale', 'limit_reached'],
        413: ['import_too_large'],
      },
      AUDIT_503,
    ),
  },
  {
    method: 'get',
    path: '/connections/{id}/versions',
    operationId: 'listRestVersions',
    tag: 'api-vault',
    summary: "List a REST connection's versions, newest first",
    description: `${API_VAULT_ONLY} ${VERSIONS}`,
    fields: true,
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'VersionList' },
    errors: { 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  {
    method: 'get',
    path: '/connections/{id}/versions/{version}',
    operationId: 'getRestVersion',
    tag: 'api-vault',
    summary: 'One version: its operations and environments, never a credential',
    description: API_VAULT_ONLY,
    fields: true,
    access: 'manage',
    ok: { 200: 'VersionEnvelope' },
    errors: { 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  {
    method: 'get',
    path: '/connections/{id}/versions/{version}/diff',
    operationId: 'diffRestVersions',
    tag: 'api-vault',
    summary: 'What changed from an older version (the previous one by default) to this one, and what breaks',
    description: API_VAULT_ONLY,
    access: 'manage',
    query: ['versionFrom'],
    ok: { 200: 'VersionDiffResult' },
    errors: { 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  {
    method: 'post',
    path: '/connections/{id}/versions/{version}/rollback',
    operationId: 'rollbackRestVersion',
    tag: 'api-vault',
    summary: "Restore a version's operations, keeping credentials, variables and overrides",
    description: `${API_VAULT_ONLY} Operations are added, replaced and removed to match the version; an environment the version had that is gone is re-created (waiting for a credential if it had its own), and existing environments are left as they are (credential, secret reference, variables and call policy binding), as is everything outside the definitions (policies, cache rules, pins). \`expectedVersion\` refuses the rollback (\`version_stale\`) when another change came since. The rollback records a new version. ${DURABLE_AUDIT} ${API_VAULT_REBUILD}`,
    dryRun: true,
    access: 'manage',
    body: 'RollbackRequest',
    ok: { 200: 'RollbackResult' },
    errors: merge(
      {
        400: ['invalid_request', 'invalid_operation', 'invalid_environment', ...S.DESTINATION_CODES],
        404: ['not_found'],
        409: ['not_rest_connection', 'version_stale'],
      },
      AUDIT_503,
    ),
  },
];

const DRAFTS = `Agent authoring (ADR 0037): a draft is built from documentation text the caller supplies (Markdown, OpenAPI, Postman, cURL or a collection document), with the agent's own structured reading of it as \`operations\` hints. The source is untrusted data: nothing in it is fetched (\`sourceUrl\` is provenance only), followed, or able to set approval, policy, credentials, a destination or a registration; text that reads like an instruction is listed in \`suspiciousInstructions\`. The base URL comes only from the explicit \`baseUrl\` argument, otherwise it is a missing input. Credential-looking literals are never stored (\`secretsRemoved\` says where, never what). Drafts are the caller's own, kept ${DRAFT_TTL_MS / 3_600_000} hours, at most ${MAX_DRAFTS_PER_OWNER} per owner.`;

const API_VAULT_DRAFT_OPERATIONS: readonly Operation[] = [
  {
    method: 'post',
    path: '/api-drafts',
    operationId: 'createApiDraft',
    tag: 'api-vault',
    summary: 'Draft REST operations from documentation text; nothing is fetched or registered',
    description: `${API_VAULT_ONLY} ${DRAFTS} Answers the draft with its missing inputs, conflicts, omissions and digest.`,
    access: 'manage',
    body: 'DraftCreateRequest',
    ok: { 201: 'DraftView' },
    errors: {
      400: [
        'invalid_draft',
        'invalid_base_url',
        'invalid_import',
        'import_too_complex',
        'unsupported_ref',
        'invalid_request',
        ...S.DESTINATION_CODES,
      ],
      409: ['limit_reached'],
      413: ['draft_too_large', 'import_too_large'],
    },
  },
  {
    method: 'get',
    path: '/api-drafts',
    operationId: 'listApiDrafts',
    tag: 'api-vault',
    summary: "List the caller's live drafts",
    description: API_VAULT_ONLY,
    fields: true,
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'DraftList' },
    errors: {},
  },
  {
    method: 'get',
    path: '/api-drafts/{id}',
    operationId: 'getApiDraft',
    tag: 'api-vault',
    summary: 'One draft, as it would be reviewed',
    description: API_VAULT_ONLY,
    access: 'manage',
    ok: { 200: 'DraftView' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'delete',
    path: '/api-drafts/{id}',
    operationId: 'deleteApiDraft',
    tag: 'api-vault',
    summary: 'Delete a draft',
    description: `${API_VAULT_ONLY} ${DURABLE_AUDIT}`,
    access: 'manage',
    ok: { 204: null },
    errors: merge({ 404: ['not_found'] }, AUDIT_503),
  },
  {
    method: 'post',
    path: '/api-drafts/{id}/proposal',
    operationId: 'proposeApiDraft',
    tag: 'api-vault',
    summary: 'Preview saving a draft as a new REST collection or into an existing one; nothing is written',
    description: `${API_VAULT_ONLY} Name exactly one of \`name\` (a new collection, with one \`default\` environment at the draft's base URL) or \`connection\` (an existing REST collection: operations only, its environments, credentials and policy bindings stay). Answers the import preview: operations, diff, conflicts and the digest the save must name.`,
    access: 'manage',
    body: 'DraftProposalRequest',
    ok: { 200: 'DraftProposal' },
    errors: {
      400: ['invalid_request'],
      404: ['not_found'],
      409: ['draft_incomplete', 'name_taken', 'not_rest_connection'],
    },
  },
  {
    method: 'post',
    path: '/api-drafts/{id}/save',
    operationId: 'saveApiDraft',
    tag: 'api-vault',
    summary: 'Save a proposed draft through the import apply path; only from a client other than the drafting one',
    description: `${API_VAULT_ONLY} Refused with \`separation_of_duties\` from the client that drafted it: an agent never registers what it read. The save is the import apply, bound to the proposal digest (\`import_stale\` otherwise); the saved operations are recorded as edited by the drafting client, so they start quarantined and that client can never approve them. A saved draft is deleted. ${DURABLE_AUDIT} ${API_VAULT_REBUILD}`,
    access: 'manage',
    body: 'DraftSaveRequest',
    ok: { 200: 'CollectionImportResult', 201: 'CollectionImportResult' },
    errors: merge(
      {
        400: ['invalid_request', 'invalid_import', 'invalid_operation', ...S.DESTINATION_CODES],
        403: ['separation_of_duties'],
        404: ['not_found'],
        409: ['draft_incomplete', 'import_stale', 'name_taken', 'not_rest_connection', 'limit_reached'],
      },
      AUDIT_503,
    ),
  },
];

const API_VAULT_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/connections/{id}/operations',
    operationId: 'listRestOperations',
    tag: 'api-vault',
    summary: "List a REST connection's stored operations",
    description: API_VAULT_ONLY,
    fields: true,
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'OperationList' },
    errors: { 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  {
    method: 'post',
    path: '/connections/{id}/operations',
    operationId: 'addRestOperations',
    tag: 'api-vault',
    summary: 'Add one operation, or `{operations: [...]}` with up to 50',
    description: `${API_VAULT_ONLY} ${OPERATION_RULES} ${DURABLE_AUDIT} ${API_VAULT_REBUILD}`,
    dryRun: true,
    access: 'manage',
    body: 'OperationRequest',
    ok: { 201: 'OperationsAddResult' },
    errors: merge(
      { 400: ['invalid_operation'], 404: ['not_found'], 409: ['not_rest_connection', 'name_taken', 'limit_reached'] },
      AUDIT_503,
    ),
  },
  {
    method: 'get',
    path: '/connections/{id}/operations/{name}',
    operationId: 'getRestOperation',
    tag: 'api-vault',
    summary: 'One stored operation',
    description: API_VAULT_ONLY,
    fields: true,
    access: 'manage',
    ok: { 200: 'OperationEnvelope' },
    errors: { 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  {
    method: 'put',
    path: '/connections/{id}/operations/{name}',
    operationId: 'replaceRestOperation',
    tag: 'api-vault',
    summary: 'Replace a stored operation; its tool is quarantined until approved again',
    description: `${API_VAULT_ONLY} The name in the path is kept (a different \`name\` in the body is refused). ${OPERATION_RULES} ${DURABLE_AUDIT} ${API_VAULT_REBUILD}`,
    dryRun: true,
    access: 'manage',
    body: 'OperationReplaceRequest',
    ok: { 200: 'OperationReplaceResult' },
    errors: merge({ 400: ['invalid_operation'], 404: ['not_found'], 409: ['not_rest_connection'] }, AUDIT_503),
  },
  {
    method: 'delete',
    path: '/connections/{id}/operations/{name}',
    operationId: 'deleteRestOperation',
    tag: 'api-vault',
    summary: 'Delete a stored operation; its tool turns `stale` and can no longer be called',
    description: `${API_VAULT_ONLY} ${DURABLE_AUDIT}`,
    dryRun: true,
    access: 'manage',
    ok: { 204: null },
    errors: merge({ 404: ['not_found'], 409: ['not_rest_connection'] }, AUDIT_503),
  },
  {
    method: 'get',
    path: '/connections/{id}/environments',
    operationId: 'listRestEnvironments',
    tag: 'api-vault',
    summary: "List a REST connection's environments; exactly one is active",
    description: API_VAULT_ONLY,
    fields: true,
    access: 'manage',
    query: ['limit', 'offset'],
    ok: { 200: 'EnvironmentList' },
    errors: { 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  {
    method: 'post',
    path: '/connections/{id}/environments',
    operationId: 'addRestEnvironment',
    tag: 'api-vault',
    summary: 'Add an environment: a base URL, non-secret variables and where the credential is sent',
    description: `${API_VAULT_ONLY} The base URL must be a public HTTPS destination, checked now (DNS included) and again on every call. At most ${API_VAULT_LIMITS.maxEnvironmentsPerConnection} environments per connection; each sends the connection's sealed credential, or with \`credential\` its own (\`secretRef\` names which). \`invoke\` binds a call policy to it (\`inherit\`, \`approve\` or \`deny\`). Calls name a non-active environment with \`environment\`; their approvals bind that environment. With \`active: true\` it replaces the active environment. ${DURABLE_AUDIT} ${API_VAULT_REBUILD}`,
    dryRun: true,
    access: 'manage',
    body: 'EnvironmentRequest',
    ok: { 201: 'EnvironmentChangeResult' },
    errors: merge(
      {
        400: ['invalid_environment', ...S.DESTINATION_CODES],
        404: ['not_found'],
        409: ['not_rest_connection', 'name_taken', 'limit_reached'],
      },
      AUDIT_503,
    ),
  },
  {
    method: 'get',
    path: '/connections/{id}/environments/{envId}',
    operationId: 'getRestEnvironment',
    tag: 'api-vault',
    summary: 'One environment',
    description: API_VAULT_ONLY,
    fields: true,
    access: 'manage',
    ok: { 200: 'EnvironmentEnvelope' },
    errors: { 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  {
    method: 'patch',
    path: '/connections/{id}/environments/{envId}',
    operationId: 'updateRestEnvironment',
    tag: 'api-vault',
    summary: 'Change an environment, or make it the active one',
    description: `${API_VAULT_ONLY} A changed base URL is checked like a new one. A change of the base URL, variables or credential query parameter of any environment voids every approval of the connection still usable; writing the same values again changes nothing. ${DURABLE_AUDIT} Activating another environment, or changing the active one, retargets every operation and forgets their approvals in the same batch: ${API_VAULT_REBUILD} The write is refused with \`version_stale\` when the environment was activated or deactivated meanwhile; read it again and retry.`,
    dryRun: true,
    access: 'manage',
    body: 'EnvironmentPatchRequest',
    ok: { 200: 'EnvironmentChangeResult' },
    errors: merge(
      {
        400: ['invalid_environment', ...S.DESTINATION_CODES],
        404: ['not_found'],
        409: ['not_rest_connection', 'version_stale'],
      },
      AUDIT_503,
    ),
  },
  {
    method: 'delete',
    path: '/connections/{id}/environments/{envId}',
    operationId: 'deleteRestEnvironment',
    tag: 'api-vault',
    summary: 'Delete an inactive environment',
    description: `${API_VAULT_ONLY} The active environment is refused with \`environment_active\`; activate another one first. Every approval of the connection still usable is voided with it. ${DURABLE_AUDIT}`,
    dryRun: true,
    access: 'manage',
    ok: { 204: null },
    errors: merge({ 404: ['not_found'], 409: ['not_rest_connection', 'environment_active'] }, AUDIT_503),
  },
  {
    method: 'put',
    path: '/connections/{id}/environments/{envId}/credential',
    operationId: 'setRestEnvironmentCredential',
    tag: 'api-vault',
    summary: "Set or replace an environment's own credential",
    description: `${API_VAULT_ONLY} A \`bearer\`, \`basic\` or \`api_key\` credential, sealed under the owner, connection and environment and never returned; the environment's \`secretRef\` then names its own slot (\`environment:<id>\`), and calls in it send only that credential. Every approval of the connection still usable is voided in the same batch. ${DURABLE_AUDIT} On the active environment the catalog is rebuilt in the same request, since the credential's placement (type and header names) joins every fingerprint there; a first credential, a new secret reference or a new header or type changes the fingerprints, and a value-only replacement keeps them: ${API_VAULT_REBUILD} A concurrent change of the environment's active state or credential while the write decides which approvals to forget refuses it with \`version_stale\`; read the environment again and retry.`,
    dryRun: true,
    access: 'manage',
    body: 'EnvironmentCredentialRequest',
    ok: { 200: 'EnvironmentChangeResult' },
    errors: merge(
      { 400: ['invalid_credential'], 404: ['not_found'], 409: ['not_rest_connection', 'version_stale'] },
      AUDIT_503,
    ),
  },
  {
    method: 'delete',
    path: '/connections/{id}/environments/{envId}/credential',
    operationId: 'removeRestEnvironmentCredential',
    tag: 'api-vault',
    summary: "Empty an environment's own credential slot",
    description: `${API_VAULT_ONLY} The environment keeps naming its own slot, so its calls are refused with \`auth_required\` (nothing is sent) until a new credential is set; it never falls back to the connection's. Every approval of the connection still usable is voided. ${DURABLE_AUDIT} On the active environment the catalog is rebuilt in the same request: the removed placement changes every fingerprint there, so the operations wait for a new approval. A concurrent change of the environment's active state or credential while the write decides which approvals to forget refuses it with \`version_stale\`; read the environment again and retry.`,
    dryRun: true,
    access: 'manage',
    ok: { 200: 'EnvironmentChangeResult' },
    errors: merge({ 404: ['not_found'], 409: ['not_rest_connection', 'version_stale'] }, AUDIT_503),
  },
  {
    method: 'get',
    path: '/connections/{id}/export',
    operationId: 'exportRestCollection',
    tag: 'api-vault',
    summary: 'Export a REST connection as a secret-free collection document, or as OpenAPI 3.1',
    description: `${API_VAULT_ONLY} \`format=collection\` (default): operations and environments as their managers see them; environments name their secret reference and whether their own slot holds a credential, never a value. \`format=openapi\`: an OpenAPI 3.1 document, one server per environment (the active one first), gateway-only details (risk, fixed headers and query values, pagination, timeout) in \`x-agentkit-*\` extensions the OpenAPI import reads back; a \`{{variable}}\` path reference is written with the active environment's value, and a sealed credential's placement is never read, so it is declared only for a query placement. Both list what they left out or redacted in \`omissions\` (\`x-agentkit-omissions\` in OpenAPI).`,
    access: 'manage',
    query: ['collectionFormat'],
    ok: { 200: 'CollectionExport' },
    errors: { 400: ['invalid_request'], 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  ...API_VAULT_IMPORT_OPERATIONS,
  ...API_VAULT_DRAFT_OPERATIONS,
];

const API_VAULT_FLAG_ONLY =
  "Mounted only when the instance sets `API_VAULT_ENABLED=true`; otherwise answered with 404. Only the caller's own rows.";
const API_HISTORY_NOTE =
  'History rows are kept for `API_VAULT_HISTORY_RETENTION_DAYS` (default 30) and purged by the scheduled maintenance; they record what happened and are never read by a call, so history never caches or serves an answer.';

const API_HISTORY_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/api-history',
    operationId: 'searchApiHistory',
    tag: 'api-vault',
    summary: "Search the caller's REST call history, newest first: metadata only",
    description: `${API_VAULT_FLAG_ONLY} Every filter is optional and they combine. Each row carries status, timing, environment, operation, fingerprint, argument digest, outcome, error code, bytes, pages, trace id, agent (OAuth client) id, session id, and whether a person, a delegated agent or a service called. ${API_HISTORY_NOTE} MCP twin: \`api_history_search\` (\`observability:read\`).`,
    fields: true,
    access: 'manage',
    query: [
      'historyConnection',
      'historyOperation',
      'historyEnvironment',
      'historyOutcome',
      'historyStatus',
      'historyAgent',
      'historyCaller',
      'historyTraceId',
      'historyReplayOf',
      'historyFrom',
      'historyTo',
      'limit',
      'offset',
    ],
    ok: { 200: 'HistoryPage' },
    errors: { 400: ['invalid_request'] },
  },
  {
    method: 'get',
    path: '/api-history/compare',
    operationId: 'compareApiHistory',
    tag: 'api-vault',
    summary: 'Compare two history entries: the metadata fields that differ, and payload differences when both kept one',
    description: `${API_VAULT_FLAG_ONLY} Payloads are compared only for a person signed in directly, and each payload read is audited (\`gateway.api_vault.history.read_payload\`). At most 200 payload differences are listed; \`total\` counts them all.`,
    access: 'manage',
    query: ['compareA', 'compareB'],
    ok: { 200: 'HistoryComparison' },
    errors: { 400: ['invalid_request'], 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/api-history/{id}',
    operationId: 'getApiHistoryEntry',
    tag: 'api-vault',
    summary: 'One history entry, with its redacted payload when one was kept and the caller may read it',
    description: `${API_VAULT_FLAG_ONLY} A payload (the call's arguments and controls, and the answer the caller received, each redacted and capped at 16 KiB) is opened only for a person signed in directly, never a service principal or delegated actor; each read is audited. Replay is the MCP tool \`api_history_replay\` (\`mcp:invoke\`).`,
    fields: true,
    access: 'manage',
    ok: { 200: 'HistoryEntryEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'get',
    path: '/connections/{id}/history-settings',
    operationId: 'getRestHistorySettings',
    tag: 'api-vault',
    summary: "A REST collection's history settings: payload opt-in and retention",
    description: API_VAULT_ONLY,
    access: 'manage',
    ok: { 200: 'HistorySettings' },
    errors: { 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  {
    method: 'put',
    path: '/connections/{id}/history-settings',
    operationId: 'setRestHistorySettings',
    tag: 'api-vault',
    summary: 'Turn payload history on or off for a REST collection (off by default)',
    description: `${API_VAULT_ONLY} With payloads on, each call that reaches the upstream keeps its arguments, controls and answer, scrubbed of the credential in every encoded form and by the audit redaction (credential-named keys and headers, bearer and basic credentials, JWTs, prefixed keys, URL secrets), capped at 16 KiB each and sealed with the data keyring under the owner, collection and entry. Turning it on never turns on the response cache. ${DURABLE_AUDIT}`,
    dryRun: true,
    access: 'manage',
    body: 'HistorySettingsRequest',
    ok: { 200: 'HistorySettings' },
    errors: merge({ 404: ['not_found'], 409: ['not_rest_connection'] }, AUDIT_503),
  },
  {
    method: 'get',
    path: '/connections/{id}/policy',
    operationId: 'getRestCollectionPolicy',
    tag: 'api-vault',
    summary: "A REST collection's Auto/Ask/Deny modes: the collection, each environment and each operation",
    description: `${API_VAULT_ONLY} Modes are the policy lattice's \`invoke\` rules at the \`connection\`, \`environment\` and \`tool\` levels: any Deny wins, then any Ask, then any Auto, then the risk default (a \`read\` runs, anything else asks). An imported operation starts at Ask.`,
    access: 'manage',
    ok: { 200: 'CollectionPolicy' },
    errors: { 404: ['not_found'], 409: ['not_rest_connection'] },
  },
  {
    method: 'put',
    path: '/connections/{id}/policy',
    operationId: 'setRestCollectionPolicy',
    tag: 'api-vault',
    summary: 'Set the Auto/Ask/Deny mode of a REST collection, one of its operations or one of its environments',
    description: `${API_VAULT_ONLY} Replaces every \`invoke\` rule at exactly that level and target (an imported operation's Ask default included) with one rule, or with \`inherit\` removes them. A service principal may set Ask and Deny, never Auto. Counts against the ${MAX_POLICIES_PER_OWNER}-policy cap. ${DURABLE_AUDIT}`,
    dryRun: true,
    access: 'manage',
    body: 'CollectionModeRequest',
    ok: { 200: 'CollectionPolicy' },
    errors: merge(
      {
        400: ['invalid_request'],
        403: ['principal_not_allowed'],
        404: ['not_found'],
        409: ['not_rest_connection', 'limit_reached'],
      },
      AUDIT_503,
    ),
  },
];

const SHARING_ONLY =
  'Mounted only when the instance sets `API_VAULT_ENABLED=true` and `API_VAULT_SHARING_ENABLED=true`; otherwise answered with 404. A workspace answers only its members: anyone else gets `404 not_found`, as for a workspace that does not exist. Only a person, or an agent acting for one, holds workspace rights (`principal_not_allowed` for a service principal).';
const SHARE_DEFINITIONS =
  "A share puts the collection's operation definitions into the workspace, never its credential: a member who calls binds their own credential for each environment, and the owner's is sent for a member only under an explicit delegation the owner granted.";
const WS_ERRORS = { 403: ['principal_not_allowed', 'role_required'], 404: ['not_found'] } as const;

const API_WORKSPACE_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/api-workspaces',
    operationId: 'listApiWorkspaces',
    tag: 'api-vault',
    summary: 'The workspaces the caller is a member of, with their own roles',
    description: SHARING_ONLY,
    access: 'manage',
    ok: { 200: 'WorkspaceList' },
  },
  {
    method: 'post',
    path: '/api-workspaces',
    operationId: 'createApiWorkspace',
    tag: 'api-vault',
    summary: 'Create a workspace; the caller owns it and is its first admin',
    description: `${SHARING_ONLY} At most ${SHARING_LIMITS.maxWorkspacesPerOwner} workspaces per owner; slugs are unique on the instance, and a deleted workspace's slug stays reserved to its owner (\`409 name_taken\` for anyone else), so a shared server name never moves to another owner's API. \`maxApprovalTtlSeconds\` caps how long a member's held call stays approved. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'NewWorkspaceRequest',
    ok: { 201: 'WorkspaceEnvelope' },
    errors: merge(
      { 400: ['invalid_request'], 403: ['principal_not_allowed'], 409: ['name_taken', 'limit_reached'] },
      AUDIT_503,
    ),
  },
  {
    method: 'get',
    path: '/api-workspaces/{ws}',
    operationId: 'getApiWorkspace',
    tag: 'api-vault',
    summary: 'One workspace and the caller’s roles in it',
    description: SHARING_ONLY,
    access: 'manage',
    ok: { 200: 'WorkspaceEnvelope' },
    errors: WS_ERRORS,
  },
  {
    method: 'patch',
    path: '/api-workspaces/{ws}',
    operationId: 'updateApiWorkspace',
    tag: 'api-vault',
    summary: 'Rename a workspace or change its approval lifetime cap (admin)',
    description: `${SHARING_ONLY} A lower cap applies to approvals already granted when they are used. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'WorkspacePatchRequest',
    ok: { 200: 'WorkspaceEnvelope' },
    errors: merge({ 400: ['invalid_request'] }, WS_ERRORS, AUDIT_503),
  },
  {
    method: 'delete',
    path: '/api-workspaces/{ws}',
    operationId: 'deleteApiWorkspace',
    tag: 'api-vault',
    summary: 'Delete a workspace with its members, shares, member credentials and delegations (owner)',
    description: `${SHARING_ONLY} Every held call of its members is voided at once. ${DURABLE_AUDIT}`,
    access: 'manage',
    ok: { 204: null },
    errors: merge(WS_ERRORS, AUDIT_503),
  },
  {
    method: 'get',
    path: '/api-workspaces/{ws}/members',
    operationId: 'listApiWorkspaceMembers',
    tag: 'api-vault',
    summary: 'The members of a workspace and their roles',
    description: `${SHARING_ONLY} Roles are kept apart: \`viewer\` discovers, \`caller\` calls, \`editor\` edits shared definitions, \`approver\` approves changed definitions and decides held calls, \`admin\` manages members, shares and limits. No role implies another.`,
    access: 'manage',
    ok: { 200: 'WorkspaceMemberList' },
    errors: WS_ERRORS,
  },
  {
    method: 'post',
    path: '/api-workspaces/{ws}/members',
    operationId: 'addApiWorkspaceMember',
    tag: 'api-vault',
    summary: 'Add a member by token subject with their roles (admin)',
    description: `${SHARING_ONLY} At most ${SHARING_LIMITS.maxMembersPerWorkspace} members. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'NewWorkspaceMemberRequest',
    ok: { 201: 'WorkspaceMemberEnvelope' },
    errors: merge({ 400: ['invalid_request'], 409: ['name_taken', 'limit_reached'] }, WS_ERRORS, AUDIT_503),
  },
  {
    method: 'patch',
    path: '/api-workspaces/{ws}/members/{subject}',
    operationId: 'updateApiWorkspaceMember',
    tag: 'api-vault',
    summary: "Replace a member's roles (admin); a right taken away takes effect at once",
    description: `${SHARING_ONLY} Losing \`caller\` voids the member's held calls; losing \`approver\` voids every approval they granted that nobody has used yet. The owner keeps \`admin\` (\`owner_protected\`). ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'WorkspaceMemberPatchRequest',
    ok: { 200: 'WorkspaceMemberEnvelope' },
    errors: merge({ 400: ['invalid_request'], 409: ['owner_protected'] }, WS_ERRORS, AUDIT_503),
  },
  {
    method: 'delete',
    path: '/api-workspaces/{ws}/members/{subject}',
    operationId: 'removeApiWorkspaceMember',
    tag: 'api-vault',
    summary: 'Remove a member (admin), or leave (any member); effective at once',
    description: `${SHARING_ONLY} The next discovery, call, listing or pinned tool call of the member is refused; their held calls and the approvals they granted unused are voided; their credentials for the workspace's shares and the shares of their own collections go. History keeps what they did. The owner cannot leave (\`owner_protected\`). ${DURABLE_AUDIT}`,
    access: 'manage',
    ok: { 204: null },
    errors: merge({ 409: ['owner_protected'] }, WS_ERRORS, AUDIT_503),
  },
  {
    method: 'get',
    path: '/api-workspaces/{ws}/shares',
    operationId: 'listApiWorkspaceShares',
    tag: 'api-vault',
    summary: 'The collections shared into a workspace, with their server names and limits',
    description: `${SHARING_ONLY} ${SHARE_DEFINITIONS}`,
    access: 'manage',
    ok: { 200: 'ApiShareList' },
    errors: WS_ERRORS,
  },
  {
    method: 'post',
    path: '/api-workspaces/{ws}/shares',
    operationId: 'createApiWorkspaceShare',
    tag: 'api-vault',
    summary: 'Share one of your REST collections into a workspace you administer',
    description: `${SHARING_ONLY} ${SHARE_DEFINITIONS} Members reach it as the server \`S_<workspace slug>_<share name>\` under the owner's policies and the share's limits: \`agents\` (OAuth clients allowed to call), \`parameters\` (per-operation constraints on a top-level argument or \`body.<field>\`, refused with \`invalid_limits\` when the operation is not shared, the argument does not exist or a keyword does not fit its type), \`data\` (bytes read and pages followed per call), \`rate\`, \`count\` and \`cost\` (each per workspace, member or member and agent, consumed atomically before a call is sent and never charged for a refused call). At most ${SHARING_LIMITS.maxSharesPerWorkspace} shares per workspace. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'NewShareRequest',
    ok: { 201: 'ApiShareEnvelope' },
    errors: merge(
      {
        400: ['invalid_request', 'invalid_share', 'invalid_limits'],
        409: ['not_rest_connection', 'name_taken', 'limit_reached'],
      },
      WS_ERRORS,
      AUDIT_503,
    ),
  },
  {
    method: 'get',
    path: '/api-workspaces/{ws}/shares/{share}',
    operationId: 'getApiWorkspaceShare',
    tag: 'api-vault',
    summary: 'One share',
    description: SHARING_ONLY,
    access: 'manage',
    ok: { 200: 'ApiShareEnvelope' },
    errors: WS_ERRORS,
  },
  {
    method: 'patch',
    path: '/api-workspaces/{ws}/shares/{share}',
    operationId: 'updateApiWorkspaceShare',
    tag: 'api-vault',
    summary: "Change a share's pins and limits (admin) or its operations (the collection owner)",
    description: `${SHARING_ONLY} ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'SharePatchRequest',
    ok: { 200: 'ApiShareEnvelope' },
    errors: merge({ 400: ['invalid_request', 'invalid_share', 'invalid_limits'] }, WS_ERRORS, AUDIT_503),
  },
  {
    method: 'delete',
    path: '/api-workspaces/{ws}/shares/{share}',
    operationId: 'deleteApiWorkspaceShare',
    tag: 'api-vault',
    summary: 'Withdraw a share (admin or the collection owner)',
    description: `${SHARING_ONLY} Its member credentials and delegations go and its held calls are voided. ${DURABLE_AUDIT}`,
    access: 'manage',
    ok: { 204: null },
    errors: merge(WS_ERRORS, AUDIT_503),
  },
  {
    method: 'get',
    path: '/api-workspaces/{ws}/shares/{share}/credentials',
    operationId: 'listApiShareCredentials',
    tag: 'api-vault',
    summary: 'The environments you set your own credential for on this share (never values)',
    description: SHARING_ONLY,
    access: 'manage',
    ok: { 200: 'MemberCredentials' },
    errors: WS_ERRORS,
  },
  {
    method: 'put',
    path: '/api-workspaces/{ws}/shares/{share}/credentials/{environment}',
    operationId: 'setApiShareCredential',
    tag: 'api-vault',
    summary: 'Set your own credential for one environment of a shared collection (caller)',
    description: `${SHARING_ONLY} Sealed under you, the share and the environment; it must travel the way the collection declares, checked now and at every call (\`400 credential_mismatch\` for another type or other header names; \`409 credential_not_declared\` when the environment's credential is \`none\` or unset, where calls send none). Your held calls on the collection are voided. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'MemberCredentialRequest',
    ok: { 200: 'MemberCredentials' },
    errors: merge(
      { 400: ['invalid_request', 'invalid_credential', 'credential_mismatch'], 409: ['credential_not_declared'] },
      WS_ERRORS,
      AUDIT_503,
    ),
  },
  {
    method: 'delete',
    path: '/api-workspaces/{ws}/shares/{share}/credentials/{environment}',
    operationId: 'removeApiShareCredential',
    tag: 'api-vault',
    summary: 'Remove your own credential for one environment of a shared collection',
    description: `${SHARING_ONLY} ${DURABLE_AUDIT}`,
    access: 'manage',
    ok: { 204: null },
    errors: merge(WS_ERRORS, AUDIT_503),
  },
  {
    method: 'get',
    path: '/api-workspaces/{ws}/shares/{share}/delegations',
    operationId: 'listApiShareDelegations',
    tag: 'api-vault',
    summary: "The delegations of the owner's credential on a share (owner or admin)",
    description: SHARING_ONLY,
    access: 'manage',
    ok: { 200: 'DelegationList' },
    errors: WS_ERRORS,
  },
  {
    method: 'post',
    path: '/api-workspaces/{ws}/shares/{share}/delegations',
    operationId: 'createApiShareDelegation',
    tag: 'api-vault',
    summary: 'Lend your own credential to members of a share, scoped and expiring (owner, signed in directly)',
    description: `${SHARING_ONLY} Off by default: without a delegation a member without their own credential is refused (\`auth_required\`) and nothing is sent. A delegation names one environment, optionally one member (with \`caller\`) and some shared operations, and expires within ${SHARING_LIMITS.maxDelegationMs / 86_400_000} days. At most ${SHARING_LIMITS.maxDelegationsPerShare} per share. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'NewDelegationRequest',
    ok: { 201: 'DelegationEnvelope' },
    errors: merge({ 400: ['invalid_request', 'invalid_share'], 409: ['limit_reached'] }, WS_ERRORS, AUDIT_503),
  },
  {
    method: 'post',
    path: '/api-workspaces/{ws}/shares/{share}/delegations/{id}/revoke',
    operationId: 'revokeApiShareDelegation',
    tag: 'api-vault',
    summary: 'Revoke a delegation at once (owner or admin)',
    description: `${SHARING_ONLY} The share's held calls are voided too. ${DURABLE_AUDIT}`,
    access: 'manage',
    ok: { 200: 'DelegationEnvelope' },
    errors: merge(WS_ERRORS, AUDIT_503),
  },
  {
    method: 'get',
    path: '/api-workspaces/{ws}/shares/{share}/operations',
    operationId: 'listApiShareOperations',
    tag: 'api-vault',
    summary: 'The definitions of the shared operations',
    description: SHARING_ONLY,
    access: 'manage',
    ok: { 200: 'OperationList' },
    errors: WS_ERRORS,
  },
  {
    method: 'put',
    path: '/api-workspaces/{ws}/shares/{share}/operations/{name}',
    operationId: 'replaceApiShareOperation',
    tag: 'api-vault',
    summary: 'Replace the definition of a shared operation (editor)',
    description: `${SHARING_ONLY} Recorded under the editor; the changed operation is quarantined until an approver other than the editor (or the owner) approves it. Environments, destinations and credentials stay the owner's. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'OperationReplaceRequest',
    ok: { 200: 'OperationReplaceResult' },
    errors: merge({ 400: ['invalid_request', 'invalid_operation'] }, WS_ERRORS, AUDIT_503),
  },
  {
    method: 'post',
    path: '/api-workspaces/{ws}/shares/{share}/operations/{name}/approve',
    operationId: 'approveApiShareOperation',
    tag: 'api-vault',
    summary: 'Approve the reviewed definition of a shared operation (approver, not its editor)',
    description: `${SHARING_ONLY} ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'ShareOperationApproveRequest',
    ok: { 200: 'ToolEnvelope' },
    errors: merge(
      {
        400: ['invalid_request', 'fingerprint_required'],
        403: ['separation_of_duties'],
        409: ['fingerprint_mismatch'],
      },
      WS_ERRORS,
      AUDIT_503,
    ),
  },
  {
    method: 'get',
    path: '/api-workspaces/{ws}/approvals',
    operationId: 'listApiWorkspaceApprovals',
    tag: 'api-vault',
    summary: "The members' held calls in a workspace (approver)",
    description: SHARING_ONLY,
    access: 'manage',
    query: ['status', 'limit', 'offset'],
    ok: { 200: 'WorkspaceApprovalList' },
    errors: merge({ 400: ['invalid_request'] }, WS_ERRORS),
  },
  {
    method: 'get',
    path: '/api-workspaces/{ws}/approvals/{id}',
    operationId: 'getApiWorkspaceApproval',
    tag: 'api-vault',
    summary: 'One held call, with its arguments while it waits for a person signed in directly (approver)',
    description: `${SHARING_ONLY} Each read of the arguments is audited.`,
    access: 'manage',
    ok: { 200: 'WorkspaceApprovalDetailEnvelope' },
    errors: WS_ERRORS,
  },
  {
    method: 'post',
    path: '/api-workspaces/{ws}/approvals/{id}/decision',
    operationId: 'decideApiWorkspaceApproval',
    tag: 'api-vault',
    summary: "Approve or deny a member's held call (approver, never one's own)",
    description: `${SHARING_ONLY} Refused for your own call or one requested through your client (\`self_approval\`), and checked against your approver role in the same statement. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'ApprovalDecisionRequest',
    ok: { 200: 'WorkspaceApprovalEnvelope' },
    errors: merge(
      { 400: ['invalid_request'], 403: ['self_approval'], 409: ['not_pending', 'expired'] },
      WS_ERRORS,
      AUDIT_503,
    ),
  },
];

const RESPONSE_CACHE_ONLY =
  'Mounted only when the instance sets `GATEWAY_RESPONSE_CACHE_ENABLED=true`; otherwise answered with 404. Recording audit payloads never enables caching.';

const RESPONSE_CACHE_OPERATIONS: readonly Operation[] = [
  {
    method: 'get',
    path: '/cache',
    operationId: 'getResponseCache',
    tag: 'response-cache',
    summary: "The caller's response cache counters (hit rate, upstream calls avoided, latency) and cache rules",
    description: `${RESPONSE_CACHE_ONLY} Counters and sizes only, never a cached value.`,
    access: 'manage',
    ok: { 200: 'ResponseCacheView' },
  },
  {
    method: 'delete',
    path: '/cache',
    operationId: 'purgeResponseCache',
    tag: 'response-cache',
    summary: "Purge the caller's cached results, or one connection's with `connectionId`",
    description: `${RESPONSE_CACHE_ONLY} Rules stay; the next eligible call goes upstream. ${DURABLE_AUDIT}`,
    access: 'manage',
    query: ['connectionId'],
    ok: { 200: 'ResponseCachePurgeResult' },
    errors: merge({ 404: ['not_found'] }, AUDIT_503),
  },
  {
    method: 'get',
    path: '/connections/{id}/tools/{name}/cache',
    operationId: 'getToolCacheRule',
    tag: 'response-cache',
    summary: "One tool's cache rule and whether it applies now",
    description: RESPONSE_CACHE_ONLY,
    access: 'manage',
    ok: { 200: 'CacheRuleEnvelope' },
    errors: { 404: ['not_found'] },
  },
  {
    method: 'put',
    path: '/connections/{id}/tools/{name}/cache',
    operationId: 'putToolCacheRule',
    tag: 'response-cache',
    summary: 'Review a read-only tool for response caching: the fingerprint you reviewed and a TTL of at most an hour',
    description: `${RESPONSE_CACHE_ONLY} Only a tool the gateway classifies \`read\` can be cached (\`not_read_only\` otherwise); the rule applies only while the tool keeps the reviewed fingerprint, so a changed definition stops caching until it is reviewed again. A cached result is served only after the call passes every check an upstream call would (profile, policy \`allow\`, argument validation) on a \`connected\` connection, is keyed by the caller, client, profile, credential identity, tool, fingerprint and arguments, and carries \`_meta["best.agentkit/cache"]\` with its source, age and expiry. A service principal cannot create a rule. Replacing a rule purges the tool's entries. ${DURABLE_AUDIT}`,
    access: 'manage',
    body: 'CacheRuleRequest',
    ok: { 200: 'CacheRuleEnvelope' },
    errors: merge({ 404: ['not_found'], 403: ['principal_not_allowed'] }, fromFailures(CACHE_RULE_FAILURES), AUDIT_503),
  },
  {
    method: 'delete',
    path: '/connections/{id}/tools/{name}/cache',
    operationId: 'deleteToolCacheRule',
    tag: 'response-cache',
    summary: "Stop caching a tool: remove its rule with the tool's cached results",
    description: `${RESPONSE_CACHE_ONLY} ${DURABLE_AUDIT}`,
    access: 'manage',
    ok: { 204: null },
    errors: merge({ 404: ['not_found'] }, AUDIT_503),
  },
];

const ALL_OPERATIONS: readonly Operation[] = [
  ...OPERATIONS,
  ...DECISION_OPERATIONS,
  ...EMA_OPERATIONS,
  ...OBSERVABILITY_OPERATIONS,
  ...VIEW_OPERATIONS,
  ...ATTENTION_OPERATIONS,
  ...SHARING_OPERATIONS,
  ...APPROVAL_CARD_OPERATIONS,
  ...SUBSCRIPTION_OPERATIONS,
  ...SUBSCRIPTION_DEVICE_OPERATIONS,
  ...SUBSCRIPTION_OWNER_OPERATIONS,
  ...GATEWAY_SOURCE_OPERATIONS,
  ...WORKFLOW_OPERATIONS,
  ...RESPONSE_CACHE_OPERATIONS,
  ...API_VAULT_OPERATIONS,
  ...API_HISTORY_OPERATIONS,
  ...API_WORKSPACE_OPERATIONS,
];

const QUERY_PARAMETERS: Record<string, object> = {
  historyConnection: {
    name: 'connection',
    in: 'query',
    required: false,
    description: 'Collection (REST connection) id',
    schema: { type: 'string' },
  },
  historyOperation: {
    name: 'operation',
    in: 'query',
    required: false,
    description: 'Operation name',
    schema: { type: 'string' },
  },
  historyEnvironment: {
    name: 'environment',
    in: 'query',
    required: false,
    description: 'Environment name',
    schema: { type: 'string' },
  },
  historyOutcome: {
    name: 'outcome',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: ['success', 'error', 'denied', 'approval_required'] },
  },
  historyStatus: {
    name: 'status',
    in: 'query',
    required: false,
    description: 'HTTP status',
    schema: { type: 'integer', minimum: 100, maximum: 599 },
  },
  historyAgent: {
    name: 'agent',
    in: 'query',
    required: false,
    description: 'OAuth client id of the caller',
    schema: { type: 'string' },
  },
  historyCaller: {
    name: 'caller',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: ['user', 'agent', 'service'] },
  },
  historyTraceId: {
    name: 'traceId',
    in: 'query',
    required: false,
    schema: { type: 'string', pattern: '^[0-9a-f]{32}$' },
  },
  historyReplayOf: {
    name: 'replayOf',
    in: 'query',
    required: false,
    description: 'Only replays of this entry',
    schema: { type: 'string' },
  },
  historyFrom: {
    name: 'from',
    in: 'query',
    required: false,
    description: 'Unix ms, inclusive',
    schema: { type: 'integer', minimum: 0 },
  },
  historyTo: {
    name: 'to',
    in: 'query',
    required: false,
    description: 'Unix ms, exclusive',
    schema: { type: 'integer', minimum: 0 },
  },
  compareA: {
    name: 'a',
    in: 'query',
    required: true,
    description: 'First history entry id',
    schema: { type: 'string' },
  },
  compareB: {
    name: 'b',
    in: 'query',
    required: true,
    description: 'Second history entry id',
    schema: { type: 'string' },
  },
  toolSearch: { name: 'q', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 128 } },
  toolRisk: {
    name: 'risk',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: ['read', 'write', 'destructive', 'unknown'] },
  },
  toolState: {
    name: 'state',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: ['active', 'quarantined', 'stale'] },
  },
  toolLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 25, default: 20 },
  },
  subscriptionLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
  },
  ownerUsageLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    description: 'Accounts per page',
    schema: { type: 'integer', minimum: 1, maximum: MAX_OWNER_USAGE_PAGE, default: MAX_OWNER_USAGE_PAGE },
  },
  historyDays: {
    name: 'days',
    in: 'query',
    required: false,
    description: 'Days of history to read, at most the retention (default the retention)',
    schema: { type: 'integer', minimum: 1, maximum: MAX_RETENTION_DAYS },
  },
  alertStatus: {
    name: 'status',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: [...ALERT_FILTERS], default: 'open' },
  },
  ownerProvider: {
    name: 'provider',
    in: 'query',
    required: false,
    description: "Only the owner's accounts of this provider slug",
    schema: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$' },
  },
  usageLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    description: 'Granted accounts per page, without accountIds',
    schema: { type: 'integer', minimum: 1, maximum: MAX_ACCOUNTS_PER_CALL, default: MAX_ACCOUNTS_PER_CALL },
  },
  subscriptionAccountIds: {
    name: 'accountIds',
    in: 'query',
    required: false,
    description: `Comma-separated account ids, at most ${MAX_ACCOUNTS_PER_CALL}`,
    schema: { type: 'string' },
  },
  maxAgeSeconds: {
    name: 'maxAgeSeconds',
    in: 'query',
    required: false,
    description: 'Age after which a window reads as stale',
    schema: { type: 'integer', minimum: 1, maximum: MAX_AGE_SECONDS_LIMIT, default: 600 },
  },
  scheduleProvider: {
    name: 'provider',
    in: 'query',
    required: true,
    description: 'Provider slug the work needs, such as `codex`',
    schema: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$' },
  },
  scheduleModel: {
    name: 'model',
    in: 'query',
    required: false,
    description:
      'Model group the work needs, as pools report it; omit for any. An account without it falls back to its `default` group',
    schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$' },
  },
  subscriptionGroups: {
    name: 'groups',
    in: 'query',
    required: false,
    description: `Comma-separated model groups, at most ${MAX_GROUP_FILTERS}: only their pools`,
    schema: { type: 'string' },
  },
  subscriptionWorkspace: {
    name: 'workspace',
    in: 'query',
    required: false,
    description: 'Only the pools of this workspace',
    schema: { type: 'string' },
  },
  searchQuery: {
    name: 'query',
    in: 'query',
    required: true,
    description: 'Keywords, e.g. `search pull requests`',
    schema: { type: 'string', minLength: 1, maxLength: 200 },
  },
  task: {
    name: 'task',
    in: 'query',
    required: true,
    description: 'What the task is, in your own words',
    schema: { type: 'string', minLength: 1, maxLength: MAX_TASK_CHARS },
  },
  kinds: {
    name: 'kinds',
    in: 'query',
    required: false,
    description: `Comma-separated capability kinds (${CAPABILITY_KINDS.join(', ')}); routing never widens the configured kinds`,
    schema: { type: 'string', pattern: `^(${CAPABILITY_KINDS.join('|')})(,(${CAPABILITY_KINDS.join('|')})){0,3}$` },
  },
  searchLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: MAX_SEARCH_RESULTS, default: 10 },
  },
  rerank: {
    name: 'rerank',
    in: 'query',
    required: false,
    description:
      "Only with `DECISION_RERANK_ENABLED=true`: `true` asks the owner's own model provider to reorder the candidates, `false` never; omitted, the owner's `rerankByDefault` decides",
    schema: { type: 'boolean' },
  },
  routeLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    description: "Most recommendations, never more than the config's maxRecommendations",
    schema: { type: 'integer', minimum: 1, maximum: MAX_RECOMMENDATIONS },
  },
  limit: {
    name: 'limit',
    in: 'query',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
  },
  connectionId: {
    name: 'connectionId',
    in: 'query',
    required: false,
    description: "Only this connection's items",
    schema: { type: 'string', minLength: 1, maxLength: 64 },
  },
  offset: { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0, default: 0 } },
  fields: {
    name: 'fields',
    in: 'query',
    required: false,
    description:
      'Comma-separated top-level fields of each answered item (all by default), at most 32, each one the item has; an unknown field is refused with `invalid_request`',
    schema: { type: 'string', maxLength: 1024, pattern: '^[A-Za-z]+(,[A-Za-z]+)*$' },
  },
  dryRun: {
    name: 'dryRun',
    in: 'query',
    required: false,
    description:
      '`true` runs every check of the change (body, definitions, destinations with DNS, names, limits, conflicts, stale previews and versions) and answers `DryRunResult` instead of making it: nothing is written, sealed, rebuilt, voided or audited; a refusal is the one the change would get, audited with `dryRun: true` in its detail. Charged to the `api_mutation` limit like the change',
    schema: { type: 'boolean', default: false },
  },
  connectionKind: {
    name: 'kind',
    in: 'query',
    required: false,
    description: 'Only connections of this kind (`rest` is a REST collection)',
    schema: { type: 'string', enum: ['mcp', 'rest'] },
  },
  collectionFormat: {
    name: 'format',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: ['collection', 'openapi'], default: 'collection' },
  },
  versionFrom: {
    name: 'from',
    in: 'query',
    required: false,
    description: 'The version to compare from; the previous one when absent',
    schema: { type: 'integer', minimum: 0 },
  },
  status: {
    name: 'status',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: [...APPROVAL_STATUSES] },
  },
  revision: {
    name: 'revision',
    in: 'query',
    required: false,
    description: 'The revision last read; the change is refused with 409 `conflict` when it no longer matches',
    schema: { type: 'integer', minimum: 1 },
  },
  pairingStatus: {
    name: 'status',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: ['pending', 'active'] },
  },
  generation: {
    name: 'generation',
    in: 'query',
    required: true,
    description: "The binding's current generation, from the device's grant status",
    schema: { type: 'integer', minimum: 1 },
  },
  deliveryStatus: {
    name: 'status',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: [...DELIVERY_STATUSES] },
  },
  since: {
    name: 'since',
    in: 'query',
    required: false,
    description: `Start of the window (inclusive); defaults to ${DEFAULT_WINDOW_HOURS} hours before until`,
    schema: { type: 'string', format: 'date-time' },
  },
  until: {
    name: 'until',
    in: 'query',
    required: false,
    description: 'End of the window (exclusive); defaults to now and never passes it',
    schema: { type: 'string', format: 'date-time' },
  },
  action: {
    name: 'action',
    in: 'query',
    required: false,
    description: 'Exact action, or a dotted prefix ending in `.*`, for example `gateway.tool.*`',
    schema: { type: 'string', maxLength: 100, pattern: ACTION_FILTER_PATTERN.source },
  },
  errorOutcome: {
    name: 'outcome',
    in: 'query',
    required: false,
    description: 'Only failures (`error`) or only refusals (`denied`)',
    schema: { type: 'string', enum: ['error', 'denied'] },
  },
  auditOutcome: {
    name: 'outcome',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: [...AUDIT_OUTCOMES] },
  },
  target: {
    name: 'target',
    in: 'query',
    required: false,
    description: 'Exact record target',
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  },
  errorLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: MAX_ERROR_GROUPS, default: DEFAULT_ERROR_GROUPS },
  },
  pageLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE, default: DEFAULT_PAGE_SIZE },
  },
  cursor: {
    name: 'cursor',
    in: 'query',
    required: false,
    description: '`nextCursor` of the previous page',
    schema: { type: 'string', maxLength: 2048 },
  },
  after: {
    name: 'after',
    in: 'query',
    required: false,
    description: '`pollCursor` of a previous answer: only records newer than it, oldest first',
    schema: { type: 'string', maxLength: 2048 },
  },
  severity: {
    name: 'severity',
    in: 'query',
    required: false,
    description: '`error` (failures), `warning` (refusals) or `info` (everything else)',
    schema: { type: 'string', enum: [...DIAGNOSTIC_SEVERITIES] },
  },
  errorCode: {
    name: 'errorCode',
    in: 'query',
    required: false,
    description: 'Failures and refusals with this error code',
    schema: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_.:-]+$' },
  },
  clientId: {
    name: 'clientId',
    in: 'query',
    required: false,
    description: 'Records made through this OAuth client',
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  },
  actor: {
    name: 'actor',
    in: 'query',
    required: false,
    description: 'Records whose delegated actor chain names this actor',
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  },
  tool: {
    name: 'tool',
    in: 'query',
    required: false,
    description: 'Records whose detail names this upstream tool',
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  },
  traceId: {
    name: 'traceId',
    in: 'query',
    required: false,
    description: 'Only requests of this W3C trace id',
    schema: { type: 'string', pattern: '^[0-9a-f]{32}$' },
  },
  spanId: {
    name: 'spanId',
    in: 'query',
    required: false,
    description: 'Only the request whose root span has this id (`correlation.spanId` of its audit records)',
    schema: { type: 'string', pattern: '^[0-9a-f]{16}$' },
  },
  invocationId: {
    name: 'invocationId',
    in: 'query',
    required: false,
    description: 'Only the request of this tool invocation (`correlation.invocationId`)',
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  },
  traceError: {
    name: 'error',
    in: 'query',
    required: false,
    description: '`true`: only failed requests; `false`: only the others',
    schema: { type: 'boolean' },
  },
  incidentStatus: {
    name: 'status',
    in: 'query',
    required: false,
    description: '`active` (default): open and acknowledged; or one status; or `all`',
    schema: { type: 'string', enum: [...INCIDENT_FILTER_STATUSES], default: 'active' },
  },
  approvalCardStatus: {
    name: 'status',
    in: 'query',
    required: false,
    description: '`pending` (default), one other status, or `all`',
    schema: { type: 'string', enum: [...APPROVAL_CARD_STATUSES, 'all'], default: 'pending' },
  },
  approvalCardLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: MAX_APPROVAL_CARDS, default: DEFAULT_APPROVAL_CARDS },
  },
  incidentSeverity: {
    name: 'severity',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: [...INCIDENT_SEVERITIES] },
  },
  incidentRule: {
    name: 'rule',
    in: 'query',
    required: false,
    schema: { type: 'string', enum: [...INCIDENT_RULES] },
  },
  minDurationMs: {
    name: 'minDurationMs',
    in: 'query',
    required: false,
    description: 'Only requests that took at least this many milliseconds',
    schema: { type: 'integer', minimum: 0, maximum: MAX_DURATION_FILTER_MS },
  },
  usageSince: {
    name: 'since',
    in: 'query',
    required: false,
    description: `Start of the window (inclusive); defaults to ${DEFAULT_USAGE_WINDOW_DAYS} days before until`,
    schema: { type: 'string', format: 'date-time' },
  },
  compare: {
    name: 'compare',
    in: 'query',
    required: false,
    description: '`previous`: also compare the headline figures with the window of the same length just before',
    schema: { type: 'string', enum: ['previous'] },
  },
  usageConnectionId: {
    name: 'connectionId',
    in: 'query',
    required: false,
    description: 'Only calls to this connection',
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  },
  usageVia: {
    name: 'via',
    in: 'query',
    required: false,
    description: 'Only calls through mcp_call_tool (`meta`) or a direct tool (`direct`)',
    schema: { type: 'string', enum: [...USAGE_VIA] },
  },
  shareRole: {
    name: 'role',
    in: 'query',
    required: false,
    description: '`owned` (default): shares you created; `received`: active shares named for you',
    schema: { type: 'string', enum: ['owned', 'received'], default: 'owned' },
  },
  sharePageLimit: {
    name: 'limit',
    in: 'query',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: MAX_SHARE_PAGE_SIZE, default: DEFAULT_SHARE_PAGE_SIZE },
  },
  exportFormat: {
    name: 'format',
    in: 'query',
    required: true,
    schema: { type: 'string', enum: [...USAGE_EXPORT_FORMATS] },
  },
};

const INTENT_PARAMETER = {
  name: INTENT_HEADER,
  in: 'header',
  required: true,
  description: 'Transfer intent from an upload or download target; never put it in a URL or log',
  schema: { type: 'string', maxLength: 2048 },
};

function requestBody(body: string) {
  if (body === 'binary') {
    return {
      required: true,
      content: {
        'application/octet-stream': { schema: { type: 'string', contentMediaType: 'application/octet-stream' } },
      },
    };
  }
  return { required: true, content: { 'application/json': { schema: ref(body) } } };
}

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  204: 'No content',
  400: 'Invalid request',
  401: 'Missing or invalid access token',
  403: 'Forbidden',
  404: 'Not found',
  409: 'Conflict',
  413: 'Request body too large',
  422: 'Unprocessable',
  429: 'Too many requests',
  500: 'Internal error',
  502: 'Upstream or authorization server failure',
  503: 'Temporarily unavailable',
};

const RETRY_AFTER = {
  'Retry-After': { description: 'Seconds to wait before retrying', schema: { type: 'integer' } },
};

const isMutation = (op: Operation) => op.method !== 'get';

/** The shared gate's errors, plus the operation's own, by status. */
function errorTable(op: Operation): Record<number, string[]> {
  if (op.access === 'observability') {
    const shared: Record<number, string[]> = {
      401: ['invalid_token'],
      403: ['insufficient_scope', 'forbidden_origin', 'forbidden_host'],
      404: ['observability_disabled'],
      429: ['rate_limited'],
      500: ['internal_error'],
      503: ['temporarily_unavailable', 'storage_unavailable', 'gateway_unavailable'],
    };
    if (op.query) shared[400] = ['invalid_request'];
    return merge(shared, op.errors ?? {});
  }
  if (op.access === 'subscriptions') {
    const shared: Record<number, string[]> = {
      401: ['invalid_token'],
      403: ['insufficient_scope', 'principal_not_allowed', 'forbidden_origin', 'forbidden_host'],
      404: ['subscriptions_disabled'],
      500: ['internal_error'],
      503: ['temporarily_unavailable', 'storage_unavailable', 'gateway_unavailable'],
    };
    if (op.body || op.query) shared[400] = ['invalid_request'];
    if (op.body) shared[413] = ['payload_too_large'];
    if (isMutation(op) && op.operationId !== 'submitSubscriptionSnapshot') shared[429] = ['rate_limited'];
    return merge(shared, op.errors ?? {});
  }
  if (op.access !== 'manage') return merge(op.errors ?? {});
  const shared: Record<number, string[]> = {
    401: ['invalid_token'],
    403: [
      'insufficient_scope',
      'forbidden_origin',
      'forbidden_host',
      ...(isMutation(op) ? ['separation_of_duties'] : []),
    ],
    500: ['internal_error'],
    503: ['temporarily_unavailable', 'storage_unavailable', 'gateway_unavailable'],
  };
  if (op.body || op.query) shared[400] = ['invalid_request'];
  if (op.body) shared[413] = ['payload_too_large'];
  if (isMutation(op)) shared[429] = ['rate_limited'];
  return merge(shared, op.errors ?? {});
}

/** Error responses that are identical across operations, kept once under `components.responses`. */
const SHARED_RESPONSES: Record<string, readonly [number, readonly string[]]> = {
  Unauthorized: [401, ['invalid_token']],
  PayloadTooLarge: [413, ['payload_too_large']],
  RateLimited: [429, ['rate_limited']],
  InternalError: [500, ['internal_error']],
  Unavailable: [503, ['gateway_unavailable', 'storage_unavailable', 'temporarily_unavailable']],
};

function sharedResponse(status: number, codes: readonly string[]): object | undefined {
  const key = [...codes].sort().join(',');
  const name = Object.entries(SHARED_RESPONSES).find(
    ([, [shared, sharedCodes]]) => shared === status && [...sharedCodes].sort().join(',') === key,
  )?.[0];
  return name ? { $ref: `#/components/responses/${name}` } : undefined;
}

function errorResponse(op: Operation | undefined, status: number, codes: readonly string[]) {
  const sorted = [...codes].sort();
  if (op?.formBody) return tokenErrorResponse(status, sorted);
  // The transfer routes take no bearer token: their 401 is the envelope alone, without a challenge.
  const bearer = op?.access !== 'intent';
  const schemas: object[] = [ref('ErrorEnvelope')];
  if ((status === 401 && bearer) || (status === 503 && codes.includes('temporarily_unavailable')))
    schemas.push(ref('OAuthErrorBody'));
  if (codes.some((code) => ['forbidden_origin', 'forbidden_host', 'storage_unavailable'].includes(code))) {
    schemas.push(ref('GatewayErrorBody'));
  }
  if (op?.operationId === 'applyImport' && status === 503) schemas.push(ref('ImportFailed'));
  return {
    description: `${!bearer && status === 401 ? 'Missing or invalid transfer intent' : (STATUS_TEXT[status] ?? 'Error')}: ${sorted.map((code) => `\`${code}\``).join(', ')}`,
    ...(status === 429 || status === 503 ? { headers: RETRY_AFTER } : {}),
    ...((status === 401 || status === 403) && bearer
      ? {
          headers: {
            'WWW-Authenticate': {
              description: 'Bearer challenge naming the protected resource metadata or the missing scope',
              schema: { type: 'string' },
            },
          },
        }
      : {}),
    content: { 'application/json': { schema: schemas.length === 1 ? schemas[0] : { oneOf: schemas } } },
    'x-error-codes': sorted,
  };
}

/** An OAuth token endpoint error: the RFC 6749 body, never the management envelope. */
function tokenErrorResponse(status: number, sorted: readonly string[]) {
  return {
    description: `${status === 401 ? 'Client authentication failed' : (STATUS_TEXT[status] ?? 'Error')}: ${sorted.map((code) => `\`${code}\``).join(', ')}`,
    ...(status === 429 || status === 503 ? { headers: RETRY_AFTER } : {}),
    ...(status === 401
      ? {
          headers: {
            'WWW-Authenticate': {
              description: 'Basic challenge, with client_secret_basic',
              schema: { type: 'string' },
            },
          },
        }
      : {}),
    content: { 'application/json': { schema: ref('EmaTokenError') } },
    'x-error-codes': [...sorted],
  };
}

function pathParameters(path: string) {
  return [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
}

function operationObject(op: Operation) {
  const responses: Record<string, object> = {};
  // The token endpoint's errors are OAuth bodies, so none of them is a shared envelope response.
  const shared = (status: number, codes: readonly string[]) =>
    op.formBody ? undefined : sharedResponse(status, codes);
  for (const [status, body] of Object.entries(op.ok)) {
    const code = Number(status);
    if (body === null) responses[status] = { description: STATUS_TEXT[code] ?? 'OK' };
    else if (body === 'binary') {
      responses[status] = {
        description: 'The artifact bytes, as an attachment',
        content: {
          'application/octet-stream': { schema: { type: 'string', contentMediaType: 'application/octet-stream' } },
        },
      };
    } else if (body === 'html') {
      responses[status] = {
        description: 'HTML page (status 200, 400, 429 or 503 with Retry-After)',
        content: { 'text/html': { schema: { type: 'string' } } },
      };
    } else
      responses[status] = {
        description: STATUS_TEXT[code] ?? 'OK',
        content: { 'application/json': { schema: ref(body) } },
      };
  }
  // A dry run answers 200 with what the change would do, beside the change's own answers.
  if (op.dryRun) {
    const existing = responses['200'] as { content?: { 'application/json': { schema: object } } } | undefined;
    const schema = existing?.content
      ? { oneOf: [existing.content['application/json'].schema, ref('DryRunResult')] }
      : ref('DryRunResult');
    responses['200'] = {
      description: existing?.content
        ? 'OK, or with `dryRun=true` what the change would do'
        : 'With `dryRun=true`: what the change would do',
      content: { 'application/json': { schema } },
    };
  }
  for (const [status, codes] of Object.entries(errorTable(op)).sort(([a], [b]) => Number(a) - Number(b))) {
    responses[status] = shared(Number(status), codes) ?? errorResponse(op, Number(status), codes);
  }
  const parameters = [
    ...pathParameters(op.path),
    ...[...(op.query ?? []), ...(op.fields ? ['fields'] : []), ...(op.dryRun ? ['dryRun'] : [])].map(
      (name) => QUERY_PARAMETERS[name],
    ),
    ...(op.access === 'intent' ? [INTENT_PARAMETER] : []),
  ];
  const manage = op.access === 'manage';
  const observability = op.access === 'observability';
  const subscriptions = op.access === 'subscriptions';
  const gate = manage
    ? SCOPES.mcpManage
    : observability
      ? SCOPES.observabilityRead
      : subscriptions
        ? SCOPES.subscriptionsManage
        : null;
  const required = op.scopes ?? (gate ? [gate] : null);
  return {
    operationId: op.operationId,
    tags: [op.tag],
    summary: op.summary,
    ...(op.description ? { description: op.description } : {}),
    security: required ? [{ bearerAuth: [...required] }] : [],
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(op.body ? { requestBody: requestBody(op.body) } : {}),
    ...(op.formBody
      ? {
          requestBody: {
            required: true,
            content: { 'application/x-www-form-urlencoded': { schema: ref(op.formBody) } },
          },
        }
      : {}),
    responses,
    ...(required ? { 'x-required-scopes': [...required] } : {}),
    ...(observability ? { 'x-rate-limit-buckets': ['observability_query'] } : {}),
    ...(manage && isMutation(op) ? { 'x-forbidden-scopes': [SCOPES.mcpInvoke] } : {}),
    ...(manage && isMutation(op) ? { 'x-rate-limit-buckets': ['api_mutation', ...(op.buckets ?? [])] } : {}),
    ...(manage && !isMutation(op) && op.buckets ? { 'x-rate-limit-buckets': [...op.buckets] } : {}),
    ...(subscriptions && op.forbidden ? { 'x-forbidden-scopes': [...op.forbidden] } : {}),
    // Snapshot submissions are paced per device grant instead of the owner's `api_mutation` budget.
    ...(subscriptions && isMutation(op) && op.operationId !== 'submitSubscriptionSnapshot'
      ? { 'x-rate-limit-buckets': ['api_mutation'] }
      : {}),
  };
}

const SAFE_INTEGER_BOUNDS = new Set([Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);

/** Drop the per-schema `$schema`/`$id` and zod's implicit safe-integer bounds. */
function tidy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tidy);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === '$schema' || key === '$id') continue;
    if ((key === 'minimum' || key === 'maximum') && SAFE_INTEGER_BOUNDS.has(item as number)) continue;
    out[key] = tidy(item);
  }
  return out;
}

function componentSchemas(schemas: Record<string, z.ZodType>, io: 'input' | 'output') {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of Object.entries(schemas)) registry.add(schema, { id });
  const converted = z.toJSONSchema(registry, { uri: (id) => `${COMPONENT_PREFIX}${id}`, io, unrepresentable: 'any' });
  return tidy(converted.schemas) as Record<string, unknown>;
}

/** Builds the document; the same input always yields the same output (key order included). */
export function buildOpenApiDocument() {
  const paths: Record<string, Record<string, object>> = {};
  for (const op of ALL_OPERATIONS) {
    const item = paths[op.path] ?? {};
    item[op.method] = operationObject(op);
    paths[op.path] = item;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'AgentKit MCP management API',
      version: '1.0.0',
      description: [
        'The REST management API of the AgentKit MCP gateway, versioned by path (`/api/v1`). Adding an operation, a field or an error code is not a breaking change; clients ignore unknown response fields.',
        `Operations tagged \`observability\` need a bearer access token for this gateway's resource holding \`${SCOPES.observabilityRead}\` instead, are read-only and answer only the token subject's own diagnostics. Operations tagged \`tenant-diagnostics\` and \`operator-diagnostics\` need \`${SCOPES.observabilityTenant}\` and \`${SCOPES.observabilityOperator}\` respectively, are read-only, and answer only to a person the instance names for that view.`,
        `Every operation tagged other than \`capabilities\`, \`observability\`, \`tenant-diagnostics\`, \`operator-diagnostics\`, \`subscriptions\`, \`oauth-public\`, \`ema-public\` and \`artifact-transfers\` needs a bearer access token for this gateway's resource (audience \`MCP_RESOURCE_URL\`) holding \`${SCOPES.mcpManage}\`, and acts only on the token subject's own data. Changes (POST, PUT, PATCH, DELETE) are refused with \`separation_of_duties\` when the token also holds \`${SCOPES.mcpInvoke}\` (\`x-forbidden-scopes\`) and are rate limited per owner (\`x-rate-limit-buckets\`).`,
        `Operations tagged \`subscriptions\` need a bearer access token for this gateway's resource holding the scopes in \`x-required-scopes\`; the subscription access service also checks the principal kind and the owner's grant to the token's client and session on every call. They are not refused for holding \`${SCOPES.mcpInvoke}\`: asking for access is how an agent reaches the owner, and the owner decides on a trusted surface. Their changes are charged to the owner's \`api_mutation\` limit (\`x-rate-limit-buckets\`), except a device's snapshot submission, which is paced per device grant. Operations tagged \`subscription-devices\` follow the same rules; their decision routes also list the scopes they refuse in \`x-forbidden-scopes\`.`,
        `Request bodies are limited to ${MAX_BODY_BYTES} bytes. Errors use the \`ErrorEnvelope\` \`{error, code, message, remediation, retryable}\` (the shape MCP tool errors and batch items carry under \`error\`); \`x-error-codes\` lists the codes each response can carry, and docs/auth-contract.md explains them.`,
      ].join('\n\n'),
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    servers: [
      {
        url: '{gateway}/api/v1',
        variables: {
          gateway: {
            default: 'https://staging.mcp.agentkit.best',
            description: 'Origin of the gateway instance; a self-hosted instance uses its own',
          },
        },
      },
    ],
    tags: [
      { name: 'capabilities', description: 'Public description of this instance' },
      { name: 'connections', description: 'Upstream MCP server connections' },
      { name: 'import', description: 'Import connections from an MCP client config' },
      { name: 'oauth', description: 'Authorize a connection at its upstream authorization server' },
      { name: 'tools', description: "A connection's tool catalog" },
      { name: 'resources', description: "Upstream resources and resource templates in a connection's catalog" },
      { name: 'prompts', description: "Upstream prompts in a connection's catalog" },
      { name: 'approvals', description: 'Human approval of single tool calls' },
      { name: 'policies', description: "The owner's allow, deny and approve rules" },
      { name: 'profiles', description: 'Exposure profiles: which upstream tools MCP clients see, and how' },
      { name: 'jobs', description: 'Durable background jobs (also served as MCP tasks)' },
      { name: 'skill-library', description: "Each owner's installed SkillX skills, pinned to verified releases" },
      {
        name: 'decisions',
        description:
          'Unified capability search and the deterministic Decision Layer: recommendations for a task and the preferences that order them',
      },
      {
        name: 'observability',
        description: "Read-only diagnostics of the caller's own gateway activity (diagnostics/v1, observability:read)",
      },
      {
        name: 'tenant-diagnostics',
        description:
          "Read-only diagnostics of an enterprise organization's activity across its active members (observability:tenant, only with OBSERVABILITY_ENABLED and EMA_ENABLED)",
      },
      {
        name: 'operator-diagnostics',
        description:
          'Read-only instance-wide diagnostic aggregates for named operators (observability:operator, only with OBSERVABILITY_OPERATOR_SUBJECTS)',
      },
      {
        name: 'incidents',
        description:
          'Acknowledge or resolve Attention Inbox incidents (management changes, only with OBSERVABILITY_ENABLED)',
      },
      {
        name: 'diagnostics-sharing',
        description:
          'Export or share your own sanitized diagnostics (mcp:manage and observability:read, only with OBSERVABILITY_ENABLED)',
      },
      {
        name: 'events',
        description: 'MCP Events webhook subscriptions and delivery diagnostics (only with MCP_EVENTS_ENABLED)',
      },
      { name: 'artifacts', description: 'Files uploaded or pulled into short-lived artifact storage' },
      {
        name: 'subscriptions',
        description:
          'Coding subscription quota the owner granted this client, and requests for access or a disconnect the owner confirms (only with SUBSCRIPTIONS_ENABLED)',
      },
      {
        name: 'artifact-transfers',
        description:
          'Artifact byte transfers, authorized by a short-lived Artifact-Intent header instead of a bearer token',
      },
      { name: 'oauth-public', description: 'Unauthenticated OAuth routes for browsers and authorization servers' },
      {
        name: 'enterprise',
        description:
          'Enterprise-Managed Authorization (EMA_ENABLED): organizations, trusted IdP issuers, clients, role policies, links and grants',
      },
      {
        name: 'subscription-devices',
        description:
          "Subscription device pairing, write-only device grants, snapshot ingestion and the owner's pairing decisions (subscriptions:manage, only with SUBSCRIPTIONS_ENABLED)",
      },
      {
        name: 'subscription-owner',
        description:
          "The owner's trusted decision surface for subscriptions (the console): their accounts with stored quota, devices, grants and consent intents; deciding, linking, unlinking, revoking and deleting (subscriptions:manage without quota scopes, through the pinned console client, only with SUBSCRIPTIONS_ENABLED)",
      },
      {
        name: 'workflows',
        description:
          'Saved workflows over governed tool calls and their redacted run history (only with GATEWAY_WORKFLOWS_ENABLED)',
      },
      {
        name: 'response-cache',
        description:
          'Opt-in response caching of reviewed read-only tools: rules, counters and purges (only with GATEWAY_RESPONSE_CACHE_ENABLED)',
      },
      {
        name: 'api-vault',
        description:
          'Operations and environments of REST connections: stored HTTP operation definitions catalogued as governed tools (only with API_VAULT_ENABLED)',
      },
      {
        name: 'ema-public',
        description: "The EMA token endpoint, authenticated by the organization's client credentials and the ID-JAG",
      },
    ],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description:
            'RFC 9068 access token from the AgentKit authorization server (`OAUTH_ISSUER`), audience exactly this gateway resource. The protected resource metadata names the issuer and the supported scopes.',
        },
      },
      responses: Object.fromEntries(
        Object.entries(SHARED_RESPONSES).map(([name, [status, codes]]) => [
          name,
          errorResponse(undefined, status, codes),
        ]),
      ),
      schemas: {
        ...componentSchemas(RESPONSE_SCHEMAS, 'output'),
        ...componentSchemas(REQUEST_SCHEMAS, 'input'),
      },
    },
  };
}

/** `METHOD /path` of every documented operation (paths relative to `/api/v1`). */
export function documentedOperations(): string[] {
  return ALL_OPERATIONS.map((op) => `${op.method.toUpperCase()} ${op.path}`);
}
