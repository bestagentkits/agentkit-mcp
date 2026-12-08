import * as z from 'zod/v4';
import { EXPORT_FAILURE_CLASSES } from '../telemetry/otlp-exporter.js';
import { DIAGNOSTICS_SCHEMA, DiagnosticRecordSchema } from './envelope.js';
import {
  AuditSearchQuery,
  ErrorGroup,
  HealthCounts,
  OutcomeCountsView,
  RecordingHealth,
  windowed,
  windowFields,
} from './views.js';

/**
 * Inputs and answers of the two diagnostics views beside the person's own: the enterprise tenant
 * view (an organization's activity across its linked members) and the instance operator view
 * (instance-wide aggregates). Shared by the REST routes, the MCP tools and the OpenAPI contract.
 */

/** Error groups a tenant or operator overview carries, most frequent first. */
export const VIEW_ERROR_GROUPS = 10;
/** Failures and refusals a tenant overview lists in `recentErrors`. */
export const TENANT_RECENT_ERRORS = 5;

/** An EMA organization id, as the management API issues it. */
export const OrgId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9-]+$/)
  .describe('Id of an organization you registered (from GET /api/v1/ema/orgs)');

/** The tenant overview tool's input: the organization and the window. */
/** An error group without `sampleId`: the person log route never opens another owner's record. */
export const ViewErrorGroup = ErrorGroup.omit({ sampleId: true });

export const TenantOverviewInput = z.object({ orgId: OrgId, ...windowFields }).strict();
/** The tenant Audit Explorer tool's input: the organization and the Audit Explorer's own filters. */
export const TenantAuditInput = AuditSearchQuery.extend({ orgId: OrgId }).strict();

export const TenantOverview = z.object({
  ...windowed,
  organization: z.object({
    id: z.string(),
    name: z.string(),
    disabled: z.boolean().describe('The organization is disabled; its grants are refused, its history stays readable'),
  }),
  members: z
    .object({
      active: z.number().int().describe('Links a person confirmed; their activity through this organization is shown'),
      pending: z.number().int().describe('Links still waiting for the person to confirm them; never shown'),
    })
    .describe("The organization's links, as GET /api/v1/ema/orgs/{id}/links lists them"),
  outcomes: OutcomeCountsView.describe(
    "Audit records this organization's grants produced for active members in the window, by outcome",
  ),
  errors: z
    .array(ViewErrorGroup)
    .describe(
      `The ${VIEW_ERROR_GROUPS} most frequent failure and refusal groups; find their records with the tenant Audit Explorer and errorCode`,
    ),
  recentErrors: z.array(DiagnosticRecordSchema),
});
export type TenantOverview = z.infer<typeof TenantOverview>;

/** An error group without a record id: the operator view never points at one owner's record. */

export const OperatorOverview = z.object({
  ...windowed,
  outcomes: OutcomeCountsView.describe('Audit records of every owner in the window, by outcome'),
  activeOwners: z
    .number()
    .int()
    .describe(
      'Distinct people (signed in directly or through a delegated agent) with at least one audit record in the window; service clients, the scheduler and enterprise rows are not counted',
    ),
  errors: z
    .array(ViewErrorGroup)
    .describe(`The ${VIEW_ERROR_GROUPS} most frequent failure and refusal groups across every owner`),
  connections: z.object(HealthCounts).describe('Every upstream connection on the instance'),
  approvals: z.object({ pending: z.number().int() }),
  jobs: z.object({ failed: z.number().int().describe('Jobs that failed in the window and are still kept') }),
  eventDeliveries: z
    .record(z.string(), z.number().int())
    .nullable()
    .describe('MCP Events deliveries updated in the window, by status; null when MCP Events are off'),
});
export type OperatorOverview = z.infer<typeof OperatorOverview>;

/** Exact exporter health of this process for one signal: the operator view only. */
const OperatorSignalHealth = z
  .object({
    scope: z.literal('process').describe('Kept in memory by the answering Worker isolate or Node process'),
    lastSuccessAt: z.string().nullable(),
    lastFailureAt: z.string().nullable(),
    lastFailureClass: z.enum(EXPORT_FAILURE_CLASSES).nullable(),
    dropped: z.number().int().describe('Items this process dropped since it started (exact)'),
    lastDropAt: z.string().nullable(),
    dropping: z.boolean(),
    queuePressure: z.number(),
  })
  .nullable()
  .describe('null when the signal is not exported');

export const OperatorHealth = z.object({
  schema: z.literal(DIAGNOSTICS_SCHEMA),
  checkedAt: z.string(),
  server: z.object({ status: z.literal('ok') }),
  recording: RecordingHealth.extend({
    since: z.string().describe('When this process started counting, exact'),
    droppedSecurityRecords: z.number().int().describe('Best-effort security audit writes that failed, exact'),
    droppedDiagnosticRecords: z.number().int().describe('Diagnostic audit writes that failed, exact'),
  }).describe('Exact audit recording health of the answering process'),
  exporter: z.object({ traces: OperatorSignalHealth, metrics: OperatorSignalHealth, logs: OperatorSignalHealth }),
  localTraces: z
    .object({
      scope: z.literal('process'),
      since: z.string(),
      stored: z.number().int(),
      sampledOut: z.number().int(),
      skipped: z.number().int(),
      failed: z.number().int(),
      lastFailureAt: z.string().nullable(),
    })
    .nullable()
    .describe("Exact counts of this process's trace recorder; null when traces are not stored"),
  connections: z.object(HealthCounts).describe('Every upstream connection on the instance'),
});
export type OperatorHealth = z.infer<typeof OperatorHealth>;
