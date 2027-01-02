/**
 * Response types of the API routes the web console reads, derived from the same zod schemas that
 * generate `docs/openapi.yaml`, so the console's typed client cannot drift from the contract.
 * Type-only: the console imports this with `import type`, and no runtime code reaches its bundle.
 */
import type * as z from 'zod/v4';
import type { CapabilitiesDocument } from '../capabilities.js';

export type { DecisionProviderView } from '../modules/gateway/decision-provider-store.js';

import type * as DS from '../modules/gateway/rest-subscription-devices.js';
import type * as GS from '../modules/gateway/rest-subscription-gateway-source.js';
import type * as H from '../modules/gateway/rest-subscription-history.js';
import type * as O from '../modules/gateway/rest-subscription-owner.js';
import type * as SS from '../modules/gateway/subscription-surface.js';
import type {
  AttentionRuleEnvelope,
  AttentionRuleSettings,
  AttentionRulesPage,
  AttentionRuleUpdate,
  HealthSnapshot,
  Incident,
  IncidentEnvelope,
  IncidentPage,
} from '../observability/attention-views.js';
import type { RunSummary } from '../observability/run-views.js';
import type {
  DiagnosticsExport,
  DiagnosticsExportArtifact,
  DiagnosticsExportJob,
  DiagnosticsExportRequest,
  DiagnosticsShareRequest,
  DiagnosticsSnapshot,
  ShareEnvelope,
  SharePage,
  ShareView,
} from '../observability/sharing-views.js';
import type { TracePage, TraceSearchQuery, TraceView } from '../observability/trace-views.js';
import type {
  AuditPage,
  AuditSearchQuery,
  LogEnvelope,
  ObservabilityHealth,
  ObservabilityOverview,
  TelemetryStatus,
} from '../observability/views.js';
import type * as S from '../openapi/schemas.js';
import type { ConsoleSessionView, ConsoleSignInOptions } from './routes.js';

export type { ConsoleSessionView, ConsoleSignInOptions };
export type Capabilities = z.infer<typeof CapabilitiesDocument>;
export type ConnectionView = z.infer<typeof S.ConnectionView>;
export type ConnectionList = z.infer<typeof S.ConnectionList>;
export type ConnectionEnvelope = z.infer<typeof S.ConnectionEnvelope>;
export type ConnectionHealth = z.infer<typeof S.ConnectionHealth>;
export type HealthEnvelope = z.infer<typeof S.HealthEnvelope>;
export type ConnectionTestResult = z.infer<typeof S.ConnectionTestResult>;
export type RefreshResult = z.infer<typeof S.RefreshResult>;
export type ToolDetail = z.infer<typeof S.ToolDetail>;
export type ToolList = z.infer<typeof S.ToolList>;
export type ToolEnvelope = z.infer<typeof S.ToolEnvelope>;
export type ToolBulkResult = z.infer<typeof S.ToolBulkResult>;
export type OperationSendResult = z.infer<typeof S.OperationSendResult>;
export type ApprovalView = z.infer<typeof S.ApprovalView>;
export type ApprovalList = z.infer<typeof S.ApprovalList>;
export type ObservabilityOverviewView = z.infer<typeof ObservabilityOverview>;
export type RunSummaryView = z.infer<typeof RunSummary>;
export type AuditPageView = z.infer<typeof AuditPage>;
export type LogEnvelopeView = z.infer<typeof LogEnvelope>;
export type ObservabilityHealthView = z.infer<typeof ObservabilityHealth>;
export type TelemetryStatusView = z.infer<typeof TelemetryStatus>;
export type TracePageView = z.infer<typeof TracePage>;
export type TraceViewData = z.infer<typeof TraceView>;
export type DiagnosticRecord = AuditPageView['items'][number];
export type TraceSummary = TracePageView['items'][number];
export type TraceSpan = TraceViewData['spans'][number];
export type ErrorEnvelope = z.infer<typeof S.ErrorEnvelope>;
export type AuditQuery = z.input<typeof AuditSearchQuery>;
export type TraceQuery = z.input<typeof TraceSearchQuery>;
export type HealthSnapshotView = z.infer<typeof HealthSnapshot>;
export type IncidentPageView = z.infer<typeof IncidentPage>;
export type IncidentViewData = z.infer<typeof Incident>;
export type IncidentEnvelopeView = z.infer<typeof IncidentEnvelope>;
export type AttentionRulesPageView = z.infer<typeof AttentionRulesPage>;
export type AttentionRuleView = z.infer<typeof AttentionRuleSettings>;
export type AttentionRuleEnvelopeView = z.infer<typeof AttentionRuleEnvelope>;
export type AttentionRuleChange = z.input<typeof AttentionRuleUpdate>;
export type CredentialInput = z.input<typeof S.CredentialInput>;
export type ConnectionSetupResult = z.infer<typeof S.ConnectionSetupResult>;
export type ImportItem = z.infer<typeof S.ImportItem>;
export type ImportPreview = z.infer<typeof S.ImportPreview>;
export type ImportApplyResult = z.infer<typeof S.ImportApplyResult>;
export type OAuthStartResult = z.infer<typeof S.OAuthStartResult>;
export type OAuthCompleteResult = z.infer<typeof S.OAuthCompleteResult>;
export type CatalogItemView = z.infer<typeof S.CatalogItemView>;
export type CatalogItemList = z.infer<typeof S.CatalogItemList>;
export type CatalogItemEnvelope = z.infer<typeof S.CatalogItemEnvelope>;
export type ApprovalDetailEnvelope = z.infer<typeof S.ApprovalDetailEnvelope>;
export type PolicyView = z.infer<typeof S.PolicyView>;
export type PolicyList = z.infer<typeof S.PolicyList>;
export type PermissionsView = z.infer<typeof S.PermissionsView>;
export type ToolListingView = z.infer<typeof S.ToolListingView>;
export type { SetupServerView, SetupView } from '../modules/gateway/run-setup.js';
export type StopEnvelope = z.infer<typeof S.StopEnvelope>;
export type PermissionTightenEnvelope = z.infer<typeof S.PermissionTightenEnvelope>;
export type ProfileView = z.infer<typeof S.ProfileView>;
export type ProfileList = z.infer<typeof S.ProfileList>;
export type ProfileEnvelope = z.infer<typeof S.ProfileEnvelope>;
export type ConnectionQuarantineResult = z.infer<typeof S.ConnectionQuarantineResult>;
export type OAuthRenewResult = z.infer<typeof S.OAuthRenewResult>;
export type JobEnvelope = z.infer<typeof S.JobEnvelope>;
export type ArtifactDownloadResult = z.infer<typeof S.ArtifactDownloadResult>;
export type SubscriptionAccountView = z.infer<typeof SS.SubscriptionAccountView>;
export type SubscriptionAccountUsage = z.infer<typeof SS.AccountUsageView>;
export type SubscriptionBindingView = z.infer<typeof SS.BindingView>;
export type SubscriptionIntentView = z.infer<typeof SS.IntentView>;
export type SubscriptionGrantView = z.infer<typeof O.SubscriptionGrantView>;
export type OwnerSubscriptionUsage = z.infer<typeof O.OwnerSubscriptionUsage>;
export type OwnerSubscriptionAccount = z.infer<typeof O.OwnerSubscriptionAccount>;
export type OwnerAccountList = z.infer<typeof O.OwnerAccountList>;
export type OwnerBindingList = z.infer<typeof O.OwnerBindingList>;
export type OwnerGrantList = z.infer<typeof O.OwnerGrantList>;
export type OwnerIntentList = z.infer<typeof O.OwnerIntentList>;
export type OwnerIntentReview = z.infer<typeof O.OwnerIntentReview>;
export type OwnerIntentDecision = z.infer<typeof O.OwnerIntentDecision>;
export type OwnerBindingEnvelope = z.infer<typeof O.OwnerBindingEnvelope>;
export type OwnerRefreshResult = z.infer<typeof O.OwnerRefreshResult>;
export type OwnerGrantRevokeResult = z.infer<typeof O.OwnerGrantRevokeResult>;
export type OwnerClientRevokeResult = z.infer<typeof O.OwnerClientRevokeResult>;
export type OwnerAccountDeleteResult = z.infer<typeof O.OwnerAccountDeleteResult>;
export type GatewaySourceView = z.infer<typeof GS.GatewaySourceView>;
export type GatewaySourceList = z.infer<typeof GS.GatewaySourceList>;
export type GatewaySourceReadResult = z.infer<typeof GS.GatewaySourceReadResult>;
export type GatewaySourceDeleteResult = z.infer<typeof GS.GatewaySourceDeleteResult>;
export type OwnerHistorySettings = z.infer<typeof H.HistorySettingsView>;
export type OwnerHistorySettingsChange = z.input<typeof H.OwnerHistorySettingsBody>;
export type OwnerAccountHistory = z.infer<typeof H.OwnerAccountHistoryView>;
export type OwnerHistoryDeleteResult = z.infer<typeof H.OwnerHistoryDeleteResult>;
export type OwnerCostChange = z.input<typeof H.OwnerCostBody>;
export type OwnerCostResult = z.infer<typeof H.OwnerCostResult>;
export type OwnerAlertList = z.infer<typeof H.OwnerAlertList>;
export type QuotaAlertView = z.infer<typeof H.QuotaAlertView>;
export type DeviceGrantView = z.infer<typeof S.DeviceGrantView>;
export type DeviceGrantList = z.infer<typeof S.DeviceGrantList>;
export type DevicePairingDecision = z.input<typeof DS.DevicePairingDecisionBody>;
export type {
  DiagnosticsExport,
  DiagnosticsExportArtifact,
  DiagnosticsExportJob,
  DiagnosticsExportRequest,
  DiagnosticsShareRequest,
  DiagnosticsSnapshot,
  ShareEnvelope,
  SharePage,
  ShareView,
};
export type ToolCatalogList = z.infer<typeof S.ToolCatalogList>;
export type { ServerCatalog } from './server-catalog.js';
export type SkillInstallationView = z.infer<typeof S.SkillInstallationView>;
export type SkillInstallationList = z.infer<typeof S.SkillInstallationList>;
export type SkillInstallationEnvelope = z.infer<typeof S.SkillInstallationEnvelope>;
export type UploadedSkillView = z.infer<typeof S.UploadedSkillView>;
export type UploadedSkillList = z.infer<typeof S.UploadedSkillList>;
export type UploadedSkillEnvelope = z.infer<typeof S.UploadedSkillEnvelope>;
export type UploadedSkillDetail = z.infer<typeof S.UploadedSkillDetail>;
export type SkillUploadResults = z.infer<typeof S.SkillUploadResults>;
export type LibrarySkillDetail = z.infer<typeof S.LibrarySkillDetail>;
export type SkillFileContent = z.infer<typeof S.SkillFileContent>;
export type MemoryFactView = z.infer<typeof S.MemoryFactView>;
export type MemoryFactList = z.infer<typeof S.MemoryFactList>;
export type SavedSkillView = z.infer<typeof S.SavedSkillView>;
export type SavedSkillList = z.infer<typeof S.SavedSkillList>;
export type SavedSkillEnvelope = z.infer<typeof S.SavedSkillEnvelope>;
export type KitCatalog = z.infer<typeof S.KitCatalog>;
export type {
  RunMessage as SwarmMessageView,
  RunMessages as SwarmMessagesView,
  RunOutput as SwarmOutputView,
  SwarmChannelData,
  TranscriptEntry as SwarmTranscriptEntry,
  TranscriptPage as SwarmTranscriptView,
  TranscriptTodo as SwarmTodoView,
} from '@agentkit-mcp/swarm';
export type { GitHubView as SwarmGitHubView } from '../swarm/github-access.js';
export type { GitHubRepositories as SwarmGitHubRepositories } from '../swarm/github-connection.js';
export type SwarmProvidersView = z.infer<typeof import('../swarm/providers.js').SwarmProviders>;
export type {
  ApprovalView as SwarmApprovalView,
  ControlsView as SwarmControlsView,
  EventsView as SwarmEventsView,
  LimitsLoweredView as SwarmLimitsLoweredView,
  LimitsView as SwarmLimitsView,
  PreviewAnswer as SwarmPreviewAnswer,
  ResultView as SwarmResultView,
  RunView as SwarmRunView,
} from '../swarm/service.js';
export type { TriggerQuote as SwarmTriggerQuote, TriggerView as SwarmTriggerView } from '../swarm/triggers/service.js';
export { isSecretField } from '../upstream/secret-fields.js';
export type { SkillCatalog } from './skill-catalog.js';
