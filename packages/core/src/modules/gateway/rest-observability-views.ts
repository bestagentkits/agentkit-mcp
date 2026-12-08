import { OAuthError } from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import type * as z from 'zod/v4';
import { hasScope, SCOPES, type Scope } from '../../auth/scopes.js';
import { logFailure } from '../../observability/log-line.js';
import { findTenantOrg, type ScopedViews, type TenantOrg } from '../../observability/scoped-query.js';
import { OrgId } from '../../observability/scoped-views.js';
import { AuditSearchQuery, WindowQuery } from '../../observability/views.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { consumeObservabilityQuery, type RetentionWindows } from './observability-tools.js';
import {
  auditViewRefusal,
  scopedViewsFor,
  VIEW_REFUSAL,
  type ViewKind,
  viewEntitled,
  viewServed,
} from './observability-view-tools.js';
import { rateLimitMessage } from './rate-limit.js';
import { type ApiEnv, apiError, auditUnavailable } from './rest-helpers.js';

interface ViewEnv {
  Variables: ApiEnv['Variables'] & { views: ScopedViews };
}

/** The helpers the diagnostics API shares with these views, so both parse and answer alike. */
export interface ViewRouteHelpers {
  parseQuery: <T extends z.ZodType>(c: Context, schema: T) => z.infer<T> | Response;
  answer: (c: Context, query: () => Promise<unknown>) => Promise<Response>;
  withNoStore: (response: Response) => Response;
}

const SCOPE: Record<ViewKind, Scope> = {
  tenant: SCOPES.observabilityTenant,
  operator: SCOPES.observabilityOperator,
};

const DISABLED: Record<ViewKind, string> = {
  tenant: 'Tenant diagnostics need OBSERVABILITY_ENABLED and EMA_ENABLED on this instance',
  operator: 'Operator diagnostics need OBSERVABILITY_OPERATOR_SUBJECTS on this instance',
};

/**
 * One view's sub-app with its own gate, mounted ahead of the person's diagnostics API so neither
 * gate ever answers for the other: a bearer token for this resource holding the view's scope (and
 * nothing more: `observability:read` neither grants nor is needed), charged one `observability_query`
 * unit, then refused with `principal_not_allowed` (audited) unless the instance names the caller for
 * the view. Not served, every path answers `404 view_disabled` without touching the token.
 * Read only: every other method answers 404.
 */
function viewApp(
  kind: ViewKind,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
  retention: RetentionWindows,
  helpers: ViewRouteHelpers,
): Hono<ViewEnv> {
  const api = new Hono<ViewEnv>();
  if (!viewServed(services.config, kind)) {
    api.all('*', (c) => {
      c.header('Cache-Control', 'no-store');
      return apiError(c, 404, 'view_disabled', DISABLED[kind]);
    });
    return api;
  }
  const scope = SCOPE[kind];
  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return apiError(c, 404, 'not_found', 'No such route');
    let auth: Awaited<ReturnType<ModuleServices['authenticate']>>;
    try {
      auth = await services.authenticate(c.req.raw);
    } catch (error) {
      if (error instanceof OAuthError) return apiError(c, 401, 'invalid_token', 'The access token is not valid here');
      throw error;
    }
    if (auth instanceof Response) return helpers.withNoStore(auth);
    if (!hasScope(auth, scope)) {
      c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${scope}"`);
      return apiError(c, 403, 'insufficient_scope', `This API requires the ${scope} scope`);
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
    if (!viewEntitled(gateway.config, auth, kind)) {
      await auditViewRefusal(gateway, auth, kind);
      return apiError(c, 403, 'principal_not_allowed', VIEW_REFUSAL[kind].message);
    }
    c.set('views', scopedViewsFor(gateway, retention));
    await next();
  });
  api.onError((error, c) => {
    c.header('Cache-Control', 'no-store');
    const unavailable = auditUnavailable(c, error);
    if (unavailable) return unavailable;
    logFailure('gateway.observability', 'api_error', error);
    return apiError(c, 500, 'internal_error', 'Internal error');
  });
  return api;
}

/** The organization the path names, when the caller registered it; else the 404 answer. */
async function tenantOrg(c: Context<ViewEnv>): Promise<TenantOrg | Response> {
  const id = OrgId.safeParse(c.req.param('orgId'));
  const org = id.success ? await findTenantOrg(c.var.gateway.db, c.var.principal.subject, id.data) : null;
  return org ?? apiError(c, 404, 'not_found', 'No such organization');
}

/**
 * The enterprise tenant view under `/api/v1/observability/tenant` and the instance operator view
 * under `/api/v1/observability/operator`. Mounted before the person's diagnostics API, only while
 * observability is on (off, that API's `observability_disabled` answer covers these paths too).
 */
export function registerViewRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
  retention: RetentionWindows,
  helpers: ViewRouteHelpers,
): void {
  const { parseQuery, answer } = helpers;

  const tenant = viewApp('tenant', services, load, retention, helpers);
  tenant.get('/:orgId/overview', async (c) => {
    const input = parseQuery(c, WindowQuery);
    if (input instanceof Response) return input;
    const org = await tenantOrg(c);
    if (org instanceof Response) return org;
    return answer(c, () => c.var.views.tenantOverview(org, c.var.principal.subject, input));
  });
  tenant.get('/:orgId/audit', async (c) => {
    const input = parseQuery(c, AuditSearchQuery);
    if (input instanceof Response) return input;
    const org = await tenantOrg(c);
    if (org instanceof Response) return org;
    return answer(c, () => c.var.views.tenantAudit(org, c.var.principal.subject, input));
  });
  tenant.all('*', (c) => apiError(c, 404, 'not_found', 'No such route'));
  app.route('/api/v1/observability/tenant', tenant);

  const operator = viewApp('operator', services, load, retention, helpers);
  operator.get('/overview', async (c) => {
    const input = parseQuery(c, WindowQuery);
    if (input instanceof Response) return input;
    return answer(c, () => c.var.views.operatorOverview(input));
  });
  operator.get('/health', (c) => answer(c, () => c.var.views.operatorHealth()));
  operator.all('*', (c) => apiError(c, 404, 'not_found', 'No such route'));
  app.route('/api/v1/observability/operator', operator);
}
