import { OAuthError } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { AuditWriteError } from '../../audit/audit.js';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { logFailure } from '../../observability/log-line.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import type { RetentionWindows } from './observability-tools.js';
import { auditRateLimited, rateLimitMessage } from './rate-limit.js';
import { registerApprovalRoutes } from './rest-approvals.js';
import { registerArtifactRoutes, registerArtifactTransferRoutes } from './rest-artifacts.js';
import { registerCatalogItemRoutes } from './rest-catalog-items.js';
import { registerConnectionRoutes } from './rest-connections.js';
import { registerEmaRoutes } from './rest-ema.js';
import { registerEmaTokenRoute } from './rest-ema-token.js';
import { registerEventRoutes } from './rest-events.js';
import { type ApiEnv, apiError, refuseIfInvoker } from './rest-helpers.js';
import { registerImportRoutes } from './rest-import.js';
import { registerJobRoutes } from './rest-jobs.js';
import { registerOAuthPublicRoutes, registerOAuthRoutes } from './rest-oauth.js';
import { registerObservabilityRoutes } from './rest-observability.js';
import { registerProfileRoutes } from './rest-profiles.js';
import { registerSkillLibraryRoutes } from './rest-skills.js';
import { registerToolRoutes } from './rest-tools.js';
import { touchServiceTenant } from './service-tenants.js';

/**
 * The JSON management API under `/api/v1`. Every route needs a valid Bearer token for this
 * resource with `mcp:manage`, and acts only on the token subject's own rows. Changes (any method
 * but GET) also need a token without `mcp:invoke`. The read-only diagnostics under
 * `/api/v1/observability` have their own `observability:read` gate and are mounted first.
 */
export function registerGatewayRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
  retention: RetentionWindows,
): void {
  const api = new Hono<ApiEnv>();

  api.use('*', async (c, next) => {
    let auth: Awaited<ReturnType<ModuleServices['authenticate']>>;
    try {
      auth = await services.authenticate(c.req.raw);
    } catch (error) {
      if (error instanceof OAuthError) return apiError(c, 401, 'invalid_token', 'The access token is not valid here');
      throw error;
    }
    if (auth instanceof Response) return auth;
    if (!hasScope(auth, SCOPES.mcpManage)) {
      c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${SCOPES.mcpManage}"`);
      return apiError(c, 403, 'insufficient_scope', `This API requires the ${SCOPES.mcpManage} scope`);
    }
    try {
      c.set('gateway', await load(services));
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return apiError(c, 503, 'gateway_unavailable', error.message);
      throw error;
    }
    c.set('principal', auth);
    await touchServiceTenant(c.var.gateway.db, auth, c.var.gateway.now());
    // Separation of duties: any change made with a token that can also invoke tools is refused, so
    // an agent can neither lift controls on its own calls nor undo ones a person set.
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const refused = await refuseIfInvoker(
        c,
        `gateway.api.${c.req.method.toLowerCase()}`,
        new URL(c.req.url).pathname,
      );
      if (refused) return refused;
      const limited = await c.var.gateway.rateLimiter.checkAndConsume(rateLimitKey(auth), 'api_mutation');
      if (!limited.ok) {
        const action = `gateway.api.${c.req.method.toLowerCase()}`;
        await auditRateLimited(c.var.gateway.audit, auth, action, limited, new URL(c.req.url).pathname);
        c.header('Retry-After', String(limited.retryAfter));
        return c.json(
          { error: limited.error, message: rateLimitMessage(limited), retryAfter: limited.retryAfter },
          429,
        );
      }
    }
    await next();
    c.header('Cache-Control', 'no-store');
  });

  registerImportRoutes(api);
  registerConnectionRoutes(api);
  registerOAuthRoutes(api);
  registerToolRoutes(api);
  registerCatalogItemRoutes(api);
  registerApprovalRoutes(api);
  registerProfileRoutes(api);
  registerJobRoutes(api);
  registerArtifactRoutes(api);
  registerSkillLibraryRoutes(api, services);
  if (services.config.ema) registerEmaRoutes(api, services.config.ema);
  // MCP Events stay unmounted (404) unless the operator turns them on.
  if (services.config.mcpEventsEnabled) registerEventRoutes(api);
  api.notFound((c) => apiError(c, 404, 'not_found', 'No such route'));
  api.onError((error, c) => {
    // A change that needs durable audit evidence could not be committed with it (already logged by
    // the audit path). The batch cannot tell which statement failed, so the answer blames neither.
    if (error instanceof AuditWriteError) {
      return apiError(
        c,
        503,
        'audit_unavailable',
        error.applied
          ? 'The change was applied, but its audit record could not be stored; do not repeat it'
          : 'The change and its audit record could not be committed together, so nothing was applied; try again later',
      );
    }
    logFailure('gateway.api', 'api_error', error);
    return apiError(c, 500, 'internal_error', 'Internal error');
  });

  // The OAuth callback and client document are reached without a gateway token, so they are mounted
  // ahead of the authenticated sub-app; the callback is authorized by its single-use state alone.
  registerOAuthPublicRoutes(app, services, load);
  // The artifact transfer routes are authorized by their intent header alone, so they are mounted
  // ahead of the authenticated sub-app too.
  registerArtifactTransferRoutes(app, services, load);
  // The EMA token endpoint authenticates the organization's client and the ID-JAG itself.
  if (services.config.ema) registerEmaTokenRoute(app, services, load);
  // Ahead of the management API, whose gate would otherwise demand mcp:manage for these routes.
  registerObservabilityRoutes(app, services, load, retention);
  app.route('/api/v1', api);
}
