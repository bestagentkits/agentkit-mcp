import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayConfig } from '../../config.js';
import { ObservabilityQueryError } from '../../observability/query-service.js';
import {
  createScopedViews,
  findTenantOrg,
  type ScopedViews,
  type TenantOrg,
} from '../../observability/scoped-query.js';
import {
  OperatorHealth,
  OperatorOverview,
  TenantAuditInput,
  TenantOverview,
  TenantOverviewInput,
} from '../../observability/scoped-views.js';
import { AuditPage, WindowQuery } from '../../observability/views.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { consumeObservabilityQuery, observabilityFor, type RetentionWindows } from './observability-tools.js';
import { rateLimitedToolResult } from './rate-limit.js';

/** The tenant view's MCP tools; each has a REST twin under `/api/v1/observability/tenant`. */
export const TENANT_VIEW_TOOL_NAMES = [
  'observability_tenant_get_overview',
  'observability_tenant_search_audit',
] as const;
/** The operator view's MCP tools; each has a REST twin under `/api/v1/observability/operator`. */
export const OPERATOR_VIEW_TOOL_NAMES = [
  'observability_operator_get_overview',
  'observability_operator_get_health',
] as const;

/** The diagnostics views beside the person's own. */
export type ViewKind = 'tenant' | 'operator';

/** The audit action a refused tenant or operator view read is recorded under. */
export const VIEW_AUDIT_ACTION: Record<ViewKind, string> = {
  tenant: 'gateway.observability.tenant.query',
  operator: 'gateway.observability.operator.query',
};

/** Why a person holding the scope is still refused, naming the setting that would entitle them. */
export const VIEW_REFUSAL: Record<ViewKind, { message: string; remediation: string }> = {
  tenant: {
    message:
      'Only an enterprise admin named in EMA_ADMIN_SUBJECTS, signed in directly with their own AgentKit account, reads tenant diagnostics',
    remediation:
      "Sign in as the admin who registered the organization. The instance operator decides who is an admin by adding that person's AgentKit user id to EMA_ADMIN_SUBJECTS.",
  },
  operator: {
    message:
      'Only an operator named in OBSERVABILITY_OPERATOR_SUBJECTS, signed in directly with their own AgentKit account, reads operator diagnostics',
    remediation:
      "The instance operator grants this view by adding the person's AgentKit user id to OBSERVABILITY_OPERATOR_SUBJECTS.",
  },
};

/** Whether the instance serves a view at all: observability on, and EMA or named operators. */
export function viewServed(config: GatewayConfig, kind: ViewKind): boolean {
  if (!config.observabilityEnabled) return false;
  return kind === 'tenant' ? config.ema !== undefined : (config.observabilityOperatorSubjects?.length ?? 0) > 0;
}

/**
 * Whether the caller may read a view, on top of holding its scope: a person signed in directly (a
 * delegated, service or enterprise principal never is, and never holds the scope either) whose
 * subject the instance names for that view.
 */
export function viewEntitled(config: GatewayConfig, principal: Principal, kind: ViewKind): boolean {
  if (principal.kind !== 'user') return false;
  const named = kind === 'tenant' ? config.ema?.adminSubjects : config.observabilityOperatorSubjects;
  return named?.includes(principal.subject) === true;
}

/** Record a refused view read in the caller's own audit trail. */
export function auditViewRefusal(ctx: GatewayContext, principal: Principal, kind: ViewKind): Promise<void> {
  return ctx.audit.record(principal, {
    action: VIEW_AUDIT_ACTION[kind],
    outcome: 'denied',
    detail: { reason: 'principal_not_allowed' },
  });
}

/** The tenant and operator views over this gateway's database, keyring, exporter and trace store. */
export function scopedViewsFor(ctx: GatewayContext, retention: RetentionWindows): ScopedViews {
  return createScopedViews({
    db: ctx.db,
    now: ctx.now,
    service: observabilityFor(ctx, retention),
    eventsEnabled: ctx.config.mcpEventsEnabled,
    exporter: ctx.telemetry,
    localTraces: ctx.traceStore,
    retentionDays: retention.auditRetentionDays,
    diagnosticRetentionDays: retention.diagnosticRetentionDays,
  });
}

const REMEDIATION: Record<ObservabilityQueryError['code'], string> = {
  invalid_request: 'Fix the named argument and repeat the call.',
  invalid_cursor:
    'Repeat the search without cursor or after, or with the nextCursor or pollCursor of the previous answer and the same filters.',
  not_found: 'List your organizations with GET /api/v1/ema/orgs.',
};

/**
 * Register one view's tools. Every call is charged to the caller's `observability_query` limit first,
 * then refused (and audited) unless the caller is entitled, so probing costs the prober.
 */
function viewTools(
  kind: ViewKind,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  retention: RetentionWindows,
) {
  return (query: (views: ScopedViews, ctx: GatewayContext) => Promise<CallToolResult>) =>
    guarded(async () => {
      const ctx = await load();
      const limited = await consumeObservabilityQuery(ctx, principal);
      if (limited) return rateLimitedToolResult(limited);
      if (!viewEntitled(ctx.config, principal, kind)) {
        await auditViewRefusal(ctx, principal, kind);
        return toolError('principal_not_allowed', VIEW_REFUSAL[kind].message, VIEW_REFUSAL[kind].remediation);
      }
      try {
        return await query(scopedViewsFor(ctx, retention), ctx);
      } catch (error) {
        if (error instanceof ObservabilityQueryError) {
          return toolError(error.code, error.message, REMEDIATION[error.code]);
        }
        throw error;
      }
    });
}

/**
 * The enterprise tenant view's tools; the caller already holds `observability:tenant`. Each answers
 * only what the named organization's grants did for its active members, and only to the admin who
 * registered that organization: any other organization id answers `not_found`.
 */
export function registerTenantViewTools(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  retention: RetentionWindows,
): void {
  const run = viewTools('tenant', principal, load, retention);
  const admin = principal.subject;
  const withOrg = (orgId: string, query: (views: ScopedViews, org: TenantOrg) => Promise<CallToolResult>) =>
    run(async (views, ctx) => {
      const org = await findTenantOrg(ctx.db, admin, orgId);
      if (!org) return toolError('not_found', 'No organization with this id', REMEDIATION.not_found);
      return query(views, org);
    });

  server.registerTool(
    'observability_tenant_get_overview',
    {
      title: 'Tenant diagnostics overview',
      description:
        "Summarize what one of your enterprise organizations' grants did for its active members over a window " +
        '(default the last 24 hours, at most 7 days): audit outcomes, member links, the most frequent error groups ' +
        "and the latest failures. Never a member's activity outside the organization, never another organization.",
      inputSchema: TenantOverviewInput,
      outputSchema: TenantOverview,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ orgId, ...input }) =>
      withOrg(orgId, async (views, org) => jsonResult(await views.tenantOverview(org, admin, input))),
  );

  server.registerTool(
    'observability_tenant_search_audit',
    {
      title: 'Tenant Audit Explorer',
      description:
        "Search the audit records one of your enterprise organizations' grants produced for its active members " +
        '(newest first, a window of at most 7 days) with the Audit Explorer filters, and page with nextCursor or poll ' +
        'with after. principal.enterprise names the link and grant of each record. Records carry ids and codes, never ' +
        'arguments, results or credentials.',
      inputSchema: TenantAuditInput,
      outputSchema: AuditPage,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ orgId, ...input }) =>
      withOrg(orgId, async (views, org) => jsonResult(await views.tenantAudit(org, admin, input))),
  );
}

/**
 * The instance operator view's tools; the caller already holds `observability:operator`. They
 * answer instance-wide aggregates and exact per-process health, never one owner's records or ids.
 */
export function registerOperatorViewTools(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  retention: RetentionWindows,
): void {
  const run = viewTools('operator', principal, load, retention);

  server.registerTool(
    'observability_operator_get_overview',
    {
      title: 'Operator diagnostics overview',
      description:
        'Summarize the whole instance over a window (default the last 24 hours, at most 7 days): audit outcomes of ' +
        'every owner, how many owners were active, the most frequent error groups, connection health counts, pending ' +
        "approvals, failed jobs and MCP Events deliveries. Aggregates only: no owner's records or ids.",
      inputSchema: WindowQuery,
      outputSchema: OperatorOverview,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (views) => jsonResult(await views.operatorOverview(input))),
  );

  server.registerTool(
    'observability_operator_get_health',
    {
      title: 'Operator health',
      description:
        "Report this process's exact audit recording, OTLP exporter and local trace recorder health, and the " +
        'health counts of every connection on the instance. Process figures come from the answering Worker isolate ' +
        'or Node process only.',
      inputSchema: z.object({}).strict(),
      outputSchema: OperatorHealth,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () => run(async (views) => jsonResult(await views.operatorHealth())),
  );
}
