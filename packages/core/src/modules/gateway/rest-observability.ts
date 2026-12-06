import { OAuthError } from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import type * as z from 'zod/v4';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { logFailure } from '../../observability/log-line.js';
import { ObservabilityQueryError, type ObservabilityService } from '../../observability/query-service.js';
import type { TraceQueryService } from '../../observability/trace-query.js';
import { TraceId, TraceSearchQuery } from '../../observability/trace-views.js';
import type { UsageService } from '../../observability/usage-query.js';
import { UsageExportQuery, UsageQuery, UsageToolsQuery } from '../../observability/usage-views.js';
import { AuditSearchQuery, ErrorsQuery, LogSearchQuery, RecordId, WindowQuery } from '../../observability/views.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import {
  consumeObservabilityQuery,
  observabilityFor,
  type RetentionWindows,
  tracesFor,
  usageFor,
} from './observability-tools.js';
import { rateLimitMessage } from './rate-limit.js';
import { type ApiEnv, apiError } from './rest-helpers.js';

/** The management API's variables plus the caller's observability service. */
interface ObservabilityEnv {
  Variables: ApiEnv['Variables'] & {
    observability: ObservabilityService;
    traces: TraceQueryService;
    usage: UsageService;
  };
}

/** Query parameters that are numbers on the wire; everything else is validated as text. */
const NUMERIC = new Set(['limit', 'minDurationMs']);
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

/** A response built elsewhere (the shared authenticator's refusal) with `Cache-Control: no-store`. */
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
 * The read-only diagnostics API under `/api/v1/observability`. It is mounted ahead of the management
 * API with its own gate: a bearer token for this resource holding `observability:read` (no
 * `mcp:manage` needed, and holding `mcp:invoke` changes nothing, since nothing here changes state).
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
    if (!hasScope(auth, SCOPES.observabilityRead)) {
      c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${SCOPES.observabilityRead}"`);
      return apiError(c, 403, 'insufficient_scope', `This API requires the ${SCOPES.observabilityRead} scope`);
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
    const limited = await consumeObservabilityQuery(gateway, auth);
    if (limited) {
      c.header('Retry-After', String(limited.retryAfter));
      return c.json({ error: limited.error, message: rateLimitMessage(limited), retryAfter: limited.retryAfter }, 429);
    }
    c.set('observability', observabilityFor(gateway, retention));
    c.set('traces', tracesFor(gateway));
    c.set('usage', usageFor(gateway, retention));
    await next();
  });

  api.get('/overview', async (c) => {
    const input = parseQuery(c, WindowQuery);
    if (input instanceof Response) return input;
    return answer(c, () => c.var.observability.overview(c.var.principal.subject, input));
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

  api.get('/telemetry', (c) => answer(c, async () => c.var.observability.telemetryStatus()));

  api.get('/telemetry/controls', (c) => answer(c, async () => c.var.usage.controls()));

  api.get('/usage', async (c) => {
    const input = parseQuery(c, UsageQuery);
    if (input instanceof Response) return input;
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
    return answer(c, () => c.var.usage.exportReport(c.var.principal.subject, input));
  });

  api.get('/usage/dictionary', (c) => answer(c, async () => c.var.usage.dictionary()));

  // Anything else under this prefix is answered here, after the gate, never by the management API.
  api.all('*', (c) => apiError(c, 404, 'not_found', 'No such route'));
  api.onError((error, c) => {
    logFailure('gateway.observability', 'api_error', error);
    c.header('Cache-Control', 'no-store');
    return apiError(c, 500, 'internal_error', 'Internal error');
  });

  app.route('/api/v1/observability', api);
}
