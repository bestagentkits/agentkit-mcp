import { OAuthError } from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import type * as z from 'zod/v4';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { ApiLatencyQuery, ChainTraceId } from '../../observability/api-vault-views.js';
import { ApprovalCardId, ApprovalCardQuery } from '../../observability/approval-views.js';
import {
  AttentionRuleUpdate,
  IncidentId,
  IncidentQuery,
  IncidentRuleName,
} from '../../observability/attention-views.js';
import { DIAGNOSTICS_SCHEMA } from '../../observability/envelope.js';
import { logFailure } from '../../observability/log-line.js';
import { ObservabilityQueryError, type ObservabilityService } from '../../observability/query-service.js';
import { RunsQuery } from '../../observability/run-views.js';
import type { TraceQueryService } from '../../observability/trace-query.js';
import { TraceId, TraceSearchQuery } from '../../observability/trace-views.js';
import { type UsageService, usageReportUnits } from '../../observability/usage-query.js';
import { UsageExportQuery, UsageQuery, UsageToolsQuery } from '../../observability/usage-views.js';
import { AuditSearchQuery, ErrorsQuery, LogSearchQuery, RecordId, WindowQuery } from '../../observability/views.js';
import type { ModuleServices } from '../module.js';
import { apiVaultViewsFor } from './api-vault-observability-tools.js';
import { getApprovalCard, listApprovalCards } from './approval-cards.js';
import { type AttentionInbox, type IncidentTransition, transitionIncident } from './attention-inbox.js';
import { listRuleSettings, ruleOffered, updateRuleSettings } from './attention-settings.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import {
  attentionFor,
  consumeObservabilityQuery,
  observabilityFor,
  type RetentionWindows,
  runSummaryFor,
  tracesFor,
  usageFor,
} from './observability-tools.js';
import { rateLimitMessage } from './rate-limit.js';
import {
  type ApiEnv,
  apiError,
  auditUnavailable,
  readBody,
  refuseIfInvoker,
  refuseIfMutationLimited,
  refuseServicePrincipal,
} from './rest-helpers.js';
import { registerSharingRoutes, SHARING_WRITE_PATH } from './rest-observability-sharing.js';
import { registerViewRoutes } from './rest-observability-views.js';
import { touchServiceTenant } from './service-tenants.js';

/** The management API's variables plus the caller's observability service. */
export interface ObservabilityEnv {
  Variables: ApiEnv['Variables'] & {
    observability: ObservabilityService;
    traces: TraceQueryService;
    usage: UsageService;
    attention: AttentionInbox;
  };
}

/** Query parameters that are numbers on the wire; everything else is validated as text. */
const NUMERIC = new Set(['limit', 'minDurationMs', 'offset']);
/** The audit action of each incident transition. */
const RULE_UPDATE_ACTION = 'gateway.observability.attention_rule.update';
const TRANSITION_ACTION: Record<IncidentTransition, string> = {
  acknowledge: 'gateway.observability.incident.acknowledge',
  resolve: 'gateway.observability.incident.resolve',
};
/** Query parameters that are booleans on the wire (`true` or `false`). */
const BOOLEAN = new Set(['error']);

/**
 * The query string validated against the same schema the MCP tool takes, so both surfaces accept
 * exactly the same filters. Unknown or repeated parameters are refused; messages name fields only.
 */
function parseQuery<T extends z.ZodType>(c: Context, schema: T): z.infer<T> | Response {
  const url = new URL(c.req.url);
  const raw: Record<string, unknown> = {};
  for (const [key, value] of url.searchParams) {
    if (key in raw) return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${key}`);
    if (NUMERIC.has(key) && /^\d{1,9}$/.test(value)) raw[key] = Number(value);
    else if (BOOLEAN.has(key) && (value === 'true' || value === 'false')) raw[key] = value === 'true';
    else raw[key] = value;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const fields = [
      ...new Set(
        parsed.error.issues.map(
          (issue) => issue.path.join('.') || (issue.code === 'unrecognized_keys' ? issue.keys.join(', ') : '(query)'),
        ),
      ),
    ];
    return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${fields.join(', ')}`);
  }
  return parsed.data;
}

const apiVaultOff = (c: Context) => apiError(c, 404, 'api_vault_disabled', 'API Vault is not enabled on this instance');

/** A response built elsewhere (the shared authenticator's refusal) with `Cache-Control: no-store`. */
/** A URL path with each valid run of percent-escapes decoded, as the router decodes it. */
function decodedPath(path: string): string {
  return path.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Run a query, turning a refused one into its 400 or 404 envelope. */
async function answer(c: Context, query: () => Promise<unknown>): Promise<Response> {
  try {
    const result = await query();
    if (result === null) return apiError(c, 404, 'not_found', 'No such record');
    return c.json(result as Record<string, unknown>);
  } catch (error) {
    if (error instanceof ObservabilityQueryError) {
      return apiError(c, error.code === 'not_found' ? 404 : 400, error.code, error.message);
    }
    throw error;
  }
}

/**
 * The diagnostics API under `/api/v1/observability`. It is mounted ahead of the management API with
 * its own gate: reads need a bearer token for this resource holding `observability:read` (no
 * `mcp:manage` needed, and holding `mcp:invoke` changes nothing, since reads change no setting).
 * The two changes, acknowledging and resolving an Attention Inbox incident, are management changes:
 * `mcp:manage` without `mcp:invoke`, charged to `api_mutation` and committed with durable audit.
 * Every route answers only the token subject's own records and is charged to its
 * `observability_query` rate limit. A record or invocation of another owner is `404 not_found`,
 * exactly like one that does not exist.
 */
export function registerObservabilityRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
  retention: RetentionWindows,
): void {
  const api = new Hono<ObservabilityEnv>();

  if (!services.config.observabilityEnabled) {
    // Off: every path under the prefix answers one stable 404, without touching the token, and the
    // management API never sees these paths either.
    api.all('*', (c) => {
      c.header('Cache-Control', 'no-store');
      return apiError(c, 404, 'observability_disabled', 'Observability is not enabled on this instance');
    });
    app.route('/api/v1/observability', api);
    return;
  }

  // The tenant and operator views have gates of their own and are mounted first, so a path under
  // them is never answered by this API's observability:read gate, and the reverse.
  registerViewRoutes(app, services, load, retention, { parseQuery, answer, withNoStore });

  api.use('*', async (c, next) => {
    // Set first, so the refusals below (401, 403, 429, 503) are not cached either.
    c.header('Cache-Control', 'no-store');
    let auth: Awaited<ReturnType<ModuleServices['authenticate']>>;
    try {
      auth = await services.authenticate(c.req.raw);
    } catch (error) {
      if (error instanceof OAuthError) return apiError(c, 401, 'invalid_token', 'The access token is not valid here');
      throw error;
    }
    if (auth instanceof Response) return withNoStore(auth);
    // Reads need observability:read; the only changes here (acknowledging and resolving incidents)
    // are management changes, gated like the management API: mcp:manage without mcp:invoke.
    // Exporting and sharing are management changes over records only observability:read may see,
    // so they need both scopes.
    const write = c.req.method !== 'GET' && c.req.method !== 'HEAD';
    // Matched against the decoded path, the one the router dispatches on, so `%65xports` is `exports`.
    const required =
      write && SHARING_WRITE_PATH.test(decodedPath(new URL(c.req.url).pathname))
        ? [SCOPES.mcpManage, SCOPES.observabilityRead]
        : [write ? SCOPES.mcpManage : SCOPES.observabilityRead];
    if (!required.every((scope) => hasScope(auth, scope))) {
      const scope = required.join(' ');
      c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${scope}"`);
      return apiError(
        c,
        403,
        'insufficient_scope',
        `This ${write ? 'change' : 'API'} requires the ${required.join(' and ')} scope${required.length > 1 ? 's' : ''}`,
      );
    }
    let gateway: GatewayContext;
    try {
      gateway = await load(services);
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return apiError(c, 503, 'gateway_unavailable', error.message);
      throw error;
    }
    c.set('gateway', gateway);
    c.set('principal', auth);
    if (write) {
      await touchServiceTenant(gateway.db, auth, gateway.now());
      const refused = await refuseIfInvoker(
        c,
        `gateway.api.${c.req.method.toLowerCase()}`,
        new URL(c.req.url).pathname,
      );
      if (refused) return refused;
      const limited = await refuseIfMutationLimited(c);
      if (limited) return limited;
      await next();
      return;
    }
    const limited = await consumeObservabilityQuery(gateway, auth);
    if (limited) {
      c.header('Retry-After', String(limited.retryAfter));
      return c.json({ error: limited.error, message: rateLimitMessage(limited), retryAfter: limited.retryAfter }, 429);
    }
    c.set('observability', observabilityFor(gateway, retention));
    c.set('traces', tracesFor(gateway));
    c.set('usage', usageFor(gateway, retention));
    c.set('attention', attentionFor(gateway));
    await next();
  });

  api.get('/overview', async (c) => {
    const input = parseQuery(c, WindowQuery);
    if (input instanceof Response) return input;
    return answer(c, () => c.var.observability.overview(c.var.principal.subject, input));
  });

  api.get('/runs', async (c) => {
    const input = parseQuery(c, RunsQuery);
    if (input instanceof Response) return input;
    return answer(c, () => runSummaryFor(c.var.gateway, retention, c.var.principal, input));
  });

  api.get('/errors', async (c) => {
    const input = parseQuery(c, ErrorsQuery);
    if (input instanceof Response) return input;
    return answer(c, () => c.var.observability.errors(c.var.principal.subject, input));
  });

  api.get('/logs', async (c) => {
    const input = parseQuery(c, LogSearchQuery);
    if (input instanceof Response) return input;
    return answer(c, () => c.var.observability.searchLogs(c.var.principal.subject, input));
  });

  api.get('/audit', async (c) => {
    const input = parseQuery(c, AuditSearchQuery);
    if (input instanceof Response) return input;
    return answer(c, () => c.var.observability.searchAudit(c.var.principal.subject, input));
  });

  api.get('/logs/:id', async (c) => {
    const id = RecordId.safeParse(c.req.param('id'));
    if (!id.success) return apiError(c, 404, 'not_found', 'No such record');
    return answer(c, async () => {
      const record = await c.var.observability.getLog(c.var.principal.subject, id.data);
      return record ? { schema: record.schema, record } : null;
    });
  });

  api.get('/invocations/:id', async (c) => {
    const id = RecordId.safeParse(c.req.param('id'));
    if (!id.success) return apiError(c, 404, 'not_found', 'No such invocation');
    return answer(c, () => c.var.observability.getInvocation(c.var.principal.subject, id.data));
  });

  api.get('/traces', async (c) => {
    const input = parseQuery(c, TraceSearchQuery);
    if (input instanceof Response) return input;
    return answer(c, () => c.var.traces.searchTraces(c.var.principal.subject, input));
  });

  api.get('/traces/:traceId', async (c) => {
    const traceId = TraceId.safeParse(c.req.param('traceId'));
    if (!traceId.success) return apiError(c, 404, 'not_found', 'No such trace');
    const view = await c.var.traces.getTrace(c.var.principal.subject, traceId.data);
    return view ? c.json(view) : apiError(c, 404, 'not_found', 'No such trace');
  });

  api.get('/health', (c) => answer(c, () => c.var.observability.health(c.var.principal.subject)));

  api.get('/health/snapshot', (c) => answer(c, () => c.var.attention.snapshot(c.var.principal.subject)));

  api.get('/incidents', async (c) => {
    const input = parseQuery(c, IncidentQuery);
    if (input instanceof Response) return input;
    return answer(c, () => c.var.attention.listIncidents(c.var.principal.subject, input));
  });

  api.get('/incidents/:id', async (c) => {
    const id = IncidentId.safeParse(c.req.param('id'));
    if (!id.success) return apiError(c, 404, 'not_found', 'No such incident');
    return answer(c, async () => {
      const incident = await c.var.attention.getIncident(c.var.principal.subject, id.data);
      return incident ? { schema: DIAGNOSTICS_SCHEMA, incident } : null;
    });
  });

  /**
   * Acknowledge or resolve an incident. Only a person signed in directly may: the inbox is read with
   * observability:read, which no other principal holds, so no other principal has incidents, and an
   * agent acting for the person must not silence the alerts about its own calls.
   */
  const transition = (kind: IncidentTransition) => async (c: Context<ObservabilityEnv>) => {
    const { gateway, principal } = c.var;
    const id = IncidentId.safeParse(c.req.param('id'));
    if (!id.success) return apiError(c, 404, 'not_found', 'No such incident');
    if (principal.kind !== 'user') {
      return refuseServicePrincipal(
        c,
        TRANSITION_ACTION[kind],
        'Only a person signed in directly can acknowledge or resolve incidents; a service principal or delegated actor cannot',
        { target: id.data },
      );
    }
    const result = await transitionIncident(gateway.db, gateway.audit, principal, id.data, kind, gateway.now());
    if (result.ok) return c.json({ schema: DIAGNOSTICS_SCHEMA, incident: result.incident });
    if (result.error === 'not_found') return apiError(c, 404, 'not_found', 'No such incident');
    return apiError(
      c,
      409,
      'invalid_transition',
      kind === 'acknowledge'
        ? `The incident is ${result.status}; only an open incident can be acknowledged`
        : 'The incident is already resolved',
    );
  };
  api.post('/incidents/:id/acknowledge', transition('acknowledge'));
  api.post('/incidents/:id/resolve', transition('resolve'));

  api.get('/attention/rules', (c) =>
    answer(c, async () => ({
      schema: DIAGNOSTICS_SCHEMA,
      items: await listRuleSettings(
        c.var.gateway.db,
        c.var.principal.subject,
        c.var.gateway.now(),
        c.var.gateway.config.apiVaultEnabled,
      ),
    })),
  );

  api.get('/attention/rules/:rule', async (c) => {
    const rule = IncidentRuleName.safeParse(c.req.param('rule'));
    const apiVault = c.var.gateway.config.apiVaultEnabled;
    if (!rule.success || !ruleOffered(rule.data, apiVault)) return apiError(c, 404, 'not_found', 'No such rule');
    return answer(c, async () => {
      const items = await listRuleSettings(c.var.gateway.db, c.var.principal.subject, c.var.gateway.now(), apiVault);
      return { schema: DIAGNOSTICS_SCHEMA, rule: items.find((item) => item.rule === rule.data) };
    });
  });

  /**
   * Change one rule's settings: a management change like acknowledging an incident, made only by a
   * person signed in directly (an agent must not mute the alerts about its own calls).
   */
  api.patch('/attention/rules/:rule', async (c) => {
    const { gateway, principal } = c.var;
    const rule = IncidentRuleName.safeParse(c.req.param('rule'));
    if (!rule.success || !ruleOffered(rule.data, gateway.config.apiVaultEnabled)) {
      return apiError(c, 404, 'not_found', 'No such rule');
    }
    if (principal.kind !== 'user') {
      return refuseServicePrincipal(
        c,
        RULE_UPDATE_ACTION,
        'Only a person signed in directly can change Attention Inbox rules; a service principal or delegated actor cannot',
        { target: rule.data },
      );
    }
    const update = await readBody(c, AttentionRuleUpdate);
    if (update instanceof Response) return update;
    const result = await updateRuleSettings(gateway.db, gateway.audit, principal, rule.data, update, gateway.now());
    if (!result.ok) return apiError(c, 400, result.error, result.message);
    return c.json({ schema: DIAGNOSTICS_SCHEMA, rule: result.rule });
  });

  api.get('/approvals', async (c) => {
    const input = parseQuery(c, ApprovalCardQuery);
    if (input instanceof Response) return input;
    return answer(c, () => listApprovalCards(c.var.gateway, c.var.principal.subject, input));
  });

  api.get('/approvals/:id', async (c) => {
    const id = ApprovalCardId.safeParse(c.req.param('id'));
    if (!id.success) return apiError(c, 404, 'not_found', 'No such approval');
    const approval = await getApprovalCard(c.var.gateway, c.var.principal.subject, id.data);
    return approval
      ? c.json({ schema: DIAGNOSTICS_SCHEMA, approval })
      : apiError(c, 404, 'not_found', 'No such approval');
  });

  api.get('/telemetry', (c) => answer(c, async () => c.var.observability.telemetryStatus()));

  api.get('/telemetry/controls', (c) => answer(c, async () => c.var.usage.controls()));

  /** The rest of a usage report's charge (the gate charged one unit): the 429 answer, or null. */
  const chargeUsageReport = async (c: Context<ObservabilityEnv>, input: UsageQuery): Promise<Response | null> => {
    const { gateway, principal } = c.var;
    const limited = await consumeObservabilityQuery(gateway, principal, usageReportUnits(input, gateway.now()) - 1);
    if (!limited) return null;
    c.header('Retry-After', String(limited.retryAfter));
    return c.json({ error: limited.error, message: rateLimitMessage(limited), retryAfter: limited.retryAfter }, 429);
  };

  api.get('/usage', async (c) => {
    const input = parseQuery(c, UsageQuery);
    if (input instanceof Response) return input;
    const limited = await chargeUsageReport(c, input);
    if (limited) return limited;
    return answer(c, () => c.var.usage.report(c.var.principal.subject, input));
  });

  api.get('/usage/tools', async (c) => {
    const input = parseQuery(c, UsageToolsQuery);
    if (input instanceof Response) return input;
    return answer(c, () => c.var.usage.tools(c.var.principal.subject, input));
  });

  api.get('/usage/export', async (c) => {
    const input = parseQuery(c, UsageExportQuery);
    if (input instanceof Response) return input;
    const limited = await chargeUsageReport(c, input);
    if (limited) return limited;
    return answer(c, () => c.var.usage.exportReport(c.var.principal.subject, input));
  });

  api.get('/usage/dictionary', (c) => answer(c, async () => c.var.usage.dictionary()));

  // API Vault latency, error and call-chain views (ADR 0046); 404 while API Vault is off.
  api.get('/api-vault/latency', async (c) => {
    if (!c.var.gateway.config.apiVaultEnabled) return apiVaultOff(c);
    const input = parseQuery(c, ApiLatencyQuery);
    if (input instanceof Response) return input;
    return answer(c, () => apiVaultViewsFor(c.var.gateway).latency(c.var.principal.subject, input));
  });

  api.get('/api-vault/chains/:traceId', async (c) => {
    if (!c.var.gateway.config.apiVaultEnabled) return apiVaultOff(c);
    const traceId = ChainTraceId.safeParse(c.req.param('traceId'));
    if (!traceId.success) return apiError(c, 404, 'not_found', 'No calls or stored trace with this id');
    const view = await apiVaultViewsFor(c.var.gateway).chain(c.var.principal.subject, traceId.data);
    return view ? c.json(view) : apiError(c, 404, 'not_found', 'No calls or stored trace with this id');
  });

  registerSharingRoutes(api, retention, parseQuery);

  // Anything else under this prefix is answered here, after the gate, never by the management API.
  api.all('*', (c) => apiError(c, 404, 'not_found', 'No such route'));
  api.onError((error, c) => {
    c.header('Cache-Control', 'no-store');
    const unavailable = auditUnavailable(c, error);
    if (unavailable) return unavailable;
    logFailure('gateway.observability', 'api_error', error);
    return apiError(c, 500, 'internal_error', 'Internal error');
  });

  app.route('/api/v1/observability', api);
}
