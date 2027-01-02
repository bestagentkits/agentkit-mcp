import { OAuthError } from '@modelcontextprotocol/server';
import { type Context, Hono, type MiddlewareHandler, type Next } from 'hono';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { logFailure } from '../../observability/log-line.js';
import { stoppedAt } from '../../policy/owner-stop.js';
import { withStructuredError } from '../../tools/error-envelope.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { registerToolListingRoutes } from './listed-tools.js';
import type { RetentionWindows } from './observability-tools.js';
import { mayStop } from './owner-stop.js';
import { registerCredentialRequestRoutes } from './rest-api-credential-requests.js';
import { registerDeviceRuntimeRoutes } from './rest-api-device-runtime.js';
import { registerDeviceRoutes } from './rest-api-devices.js';
import { registerApiDraftRoutes } from './rest-api-drafts.js';
import { registerApiHistoryRoutes } from './rest-api-history.js';
import { registerShareRoutes } from './rest-api-shares.js';
import { registerApiSyncRoutes } from './rest-api-sync.js';
import { registerApiVaultRoutes } from './rest-api-vault.js';
import { registerImportVersionRoutes } from './rest-api-vault-import.js';
import { registerWebhookPublicRoutes, registerWebhookRoutes } from './rest-api-webhooks.js';
import { registerWorkspaceReviewRoutes } from './rest-api-workspace-review.js';
import { registerWorkspaceRoutes } from './rest-api-workspaces.js';
import { registerApprovalRoutes } from './rest-approvals.js';
import { registerArtifactRoutes, registerArtifactTransferRoutes } from './rest-artifacts.js';
import { registerCatalogItemRoutes } from './rest-catalog-items.js';
import { registerConnectionRoutes } from './rest-connections.js';
import { registerDatabaseRoutes } from './rest-databases.js';
import { registerDecisionRoutes } from './rest-decisions.js';
import { registerEmaRoutes } from './rest-ema.js';
import { registerEmaTokenRoute } from './rest-ema-token.js';
import { registerEventRoutes } from './rest-events.js';
import { registerFunctionRoutes } from './rest-functions.js';
import { type ApiEnv, apiError, auditUnavailable, refuseIfInvoker, refuseIfMutationLimited } from './rest-helpers.js';
import { registerImportRoutes } from './rest-import.js';
import { registerJobRoutes } from './rest-jobs.js';
import { registerMemoryRoutes } from './rest-memory.js';
import { registerMonitoringRoutes } from './rest-monitoring.js';
import { registerOAuthPublicRoutes, registerOAuthRoutes } from './rest-oauth.js';
import { registerObservabilityRoutes } from './rest-observability.js';
import { registerPermissionRoutes, STOP_PATH } from './rest-permissions.js';
import { registerProfileRoutes } from './rest-profiles.js';
import { purgeAfterManagementChange, registerResponseCacheRoutes } from './rest-response-cache.js';
import { registerSendRoute } from './rest-send.js';
import { registerSetupRoutes } from './rest-setup.js';
import { registerSkillUploadRoutes } from './rest-skill-uploads.js';
import { registerSkillLibraryRoutes } from './rest-skills.js';
import { registerSubscriptionDeviceRoutes } from './rest-subscription-devices.js';
import { registerSubscriptionRoutes } from './rest-subscriptions.js';
import { registerToolRoutes } from './rest-tools.js';
import { registerWorkflowRoutes } from './rest-workflows.js';
import { serviceScopedContext } from './service-access.js';
import { touchServiceTenant } from './service-tenants.js';

/** Add the shared error envelope's fields to an error answer of the management API. */
export const structuredErrors: MiddlewareHandler<ApiEnv> = async (c, next) => {
  await next();
  c.res = await withStructuredError(c.res);
};

/** Stopping every agent works whatever was changed before; only a repeated stop is charged. */
async function isFirstStop(c: Context<ApiEnv>): Promise<boolean> {
  const { gateway, principal } = c.var;
  if (!mayStop(principal) || !new URL(c.req.url).pathname.endsWith(STOP_PATH)) return false;
  return (await stoppedAt(gateway.db, principal)) === null;
}

/**
 * The part of the management API's gate that follows authentication, shared with the MCP management
 * tools (api-vault-manage-tools.ts), which reach the same routes in process: the service tenant is
 * touched; any change (a method other than GET or HEAD) is refused to a token that can also invoke
 * tools (separation of duties) and charged to the owner's `api_mutation` limit; every answer is
 * `no-store`, and with the response cache on, a change purges the cached reads it made stale.
 * `c.var.gateway` and `c.var.principal` are set by the caller.
 */
export async function managementGate(c: Context<ApiEnv>, next: Next): Promise<Response | undefined> {
  await touchServiceTenant(c.var.gateway.db, c.var.principal, c.var.gateway.now());
  // Separation of duties: any change made with a token that can also invoke tools is refused, so
  // an agent can neither lift controls on its own calls nor undo ones a person set.
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    if (!isImportIntake(c)) {
      const refused = await refuseIfInvoker(
        c,
        `gateway.api.${c.req.method.toLowerCase()}`,
        new URL(c.req.url).pathname,
      );
      if (refused) return refused;
    }
    if (!(await isFirstStop(c))) {
      const limited = await refuseIfMutationLimited(c);
      if (limited) return limited;
    }
  }
  await next();
  c.header('Cache-Control', 'no-store');
  // Stale cached reads go with the management change that made them stale (ADR 0032).
  if (c.var.gateway.config.gatewayResponseCacheEnabled) await purgeAfterManagementChange(c);
  return undefined;
}

/**
 * The one change a token with `mcp:invoke` may make (ADR 0083): bring a document in as a new
 * collection. Its writes start quarantined until a person approves them from another client; its
 * reads run at once, so such a token can call them (an accepted risk, ADR 0084). The create route
 * refuses credentials from such a token. Importing into an existing collection is still refused.
 */
function isImportIntake(c: Context<ApiEnv>): boolean {
  return (
    c.req.method === 'POST' &&
    c.var.principal.kind !== 'service' &&
    /\/connections\/rest-import\/(preview|apply)$/.test(c.req.path)
  );
}

/**
 * The JSON management API under `/api/v1`. Every route needs a valid Bearer token for this
 * resource with `mcp:manage`, and acts only on the token subject's own rows. Changes (any method
 * but GET) also need a token without `mcp:invoke` (except {@link isImportIntake}). The read-only diagnostics under
 * `/api/v1/observability` have their own `observability:read` gate and are mounted first, as are
 * the subscription routes under `/api/v1/subscriptions` (`SUBSCRIPTIONS_ENABLED`).
 */
export function registerGatewayRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
  retention: RetentionWindows,
): void {
  const api = new Hono<ApiEnv>();

  // Every error answer carries the shared envelope's fields (tools/error-envelope.ts).
  api.use('*', structuredErrors);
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
      c.set('gateway', serviceScopedContext(await load(services), auth));
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return apiError(c, 503, 'gateway_unavailable', error.message);
      throw error;
    }
    c.set('principal', auth);
    return managementGate(c, next);
  });

  registerImportRoutes(api);
  registerConnectionRoutes(api);
  registerDatabaseRoutes(api);
  registerOAuthRoutes(api);
  registerToolRoutes(api);
  registerCatalogItemRoutes(api);
  registerApprovalRoutes(api);
  registerPermissionRoutes(api);
  registerSetupRoutes(api);
  registerProfileRoutes(api);
  registerToolListingRoutes(api);
  registerJobRoutes(api);
  registerArtifactRoutes(api);
  registerSkillLibraryRoutes(api, services);
  registerSkillUploadRoutes(api, services);
  registerMemoryRoutes(api, services);
  registerDecisionRoutes(api, services);
  if (services.config.ema) registerEmaRoutes(api, services.config.ema);
  // MCP Events stay unmounted (404) unless the operator turns them on.
  if (services.config.mcpEventsEnabled) registerEventRoutes(api);
  // Saved workflows stay unmounted (404) unless the operator turns them on (ADR 0030).
  if (services.config.gatewayWorkflowsEnabled) registerWorkflowRoutes(api);
  // Reusable functions stay unmounted (404) unless the operator turns them on (ADR 0043).
  if (services.config.gatewayFunctionsEnabled) registerFunctionRoutes(api);
  // Connection monitoring stays unmounted (404) unless the operator turns it on.
  if (services.config.gatewayMonitoringEnabled) registerMonitoringRoutes(api);
  // The response cache stays unmounted (404) unless the operator turns it on (ADR 0032).
  if (services.config.gatewayResponseCacheEnabled) registerResponseCacheRoutes(api);
  // REST connection operations and environments stay unmounted (404) unless turned on (ADR 0033).
  if (services.config.apiVaultEnabled) {
    registerApiVaultRoutes(api);
    registerSendRoute(api);
    // Import, export formats and versions of REST collections (ADR 0035).
    registerImportVersionRoutes(api);
    // Their call history and Auto/Ask/Deny modes (ADR 0036), under the same flag.
    registerApiHistoryRoutes(api);
    // Agent-authored drafts: review, proposal and the save a person makes (ADR 0037).
    registerApiDraftRoutes(api);
    // Credential requests an agent made, answered by a person on the console (ADR 0048).
    registerCredentialRequestRoutes(api);
    // Workspace sharing of REST collections, its roles and limits (ADR 0039).
    if (services.config.apiVaultSharingEnabled) {
      registerWorkspaceRoutes(api);
      registerShareRoutes(api);
      registerWorkspaceReviewRoutes(api);
    }
    // Inbound webhook receivers (ADR 0044): each route answers 404 unless `webhooks` is staged.
    registerWebhookRoutes(api);
    // Devices and the per-connection route of the device runtime (ADR 0041).
    if (services.config.apiVaultDeviceEnabled) registerDeviceRoutes(api);
    // Sync sources, sanitized evidence and reviewable proposals (ADR 0045).
    if (services.config.apiVaultSyncEnabled) registerApiSyncRoutes(api);
  }
  api.notFound((c) => apiError(c, 404, 'not_found', 'No such route'));
  api.onError((error, c) => {
    // A change that needs durable audit evidence could not be committed with it.
    const unavailable = auditUnavailable(c, error);
    if (unavailable) return unavailable;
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
  // Device pairing and snapshot ingestion take a person's device token, not a management token.
  // Registered before the subscription API, whose middleware must not also gate `/devices/*`.
  registerSubscriptionDeviceRoutes(app, services, load);
  // The API Vault device runtime takes a person's device token and a device proof, not a management
  // token (ADR 0041); with the device route off every path answers 404.
  registerDeviceRuntimeRoutes(app, services, load);
  // The subscription API has its own gate too: the access service checks each call's scope and grant.
  registerSubscriptionRoutes(app, services, load);
  // Inbound webhook deliveries of REST collections are authorized by their signature alone (ADR 0044).
  registerWebhookPublicRoutes(app, services, load);
  app.route('/api/v1', api);
}
