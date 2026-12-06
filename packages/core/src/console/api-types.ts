/**
 * Response types of the API routes the web console reads, derived from the same zod schemas that
 * generate `docs/openapi.yaml`, so the console's typed client cannot drift from the contract.
 * Type-only: the console imports this with `import type`, and no runtime code reaches its bundle.
 */
import type * as z from 'zod/v4';
import type { CapabilitiesDocument } from '../capabilities.js';
import type { HealthSnapshot, IncidentPage } from '../observability/attention-views.js';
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
import type { ConsoleSessionView } from './routes.js';

export type { ConsoleSessionView };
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
export type ApprovalView = z.infer<typeof S.ApprovalView>;
export type ApprovalList = z.infer<typeof S.ApprovalList>;
export type ObservabilityOverviewView = z.infer<typeof ObservabilityOverview>;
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
