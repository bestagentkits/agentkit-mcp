import { OAuthError } from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import type * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import { logFailure } from '../../observability/log-line.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { apiError, auditUnavailable, readBody, refuseIfMutationLimited } from './rest-helpers.js';
import {
  AccountId,
  DisconnectBody,
  diagnoseAccount,
  failureMessage,
  followIntent,
  listSubscriptions,
  NewSubscriptionIntentBody,
  readSubscriptionUsage,
  refreshSubscriptions,
  requestSubscriptionAccess,
  requestSubscriptionDisconnect,
  SUBSCRIPTION_ERRORS,
  SubscriptionListInput,
  SubscriptionRefreshInput,
  SubscriptionUsageInput,
  type SurfaceResult,
} from './subscription-surface.js';

interface SubscriptionEnv {
  Variables: { principal: Principal; gateway: GatewayContext };
}

/** Query parameters that are integers on the wire, and those that are comma-separated lists. */
const NUMERIC = new Set(['limit', 'offset', 'maxAgeSeconds']);
const LISTS = new Set(['accountIds', 'groups']);

/**
 * The query string validated against the schema the MCP tool takes. Unknown or repeated parameters
 * are refused; messages name fields only.
 */
function parseQuery<T extends z.ZodType>(c: Context, schema: T): z.infer<T> | Response {
  const raw: Record<string, unknown> = {};
  for (const [key, value] of new URL(c.req.url).searchParams) {
    if (key in raw) return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${key}`);
    if (NUMERIC.has(key) && /^\d{1,10}$/.test(value)) raw[key] = Number(value);
    else if (LISTS.has(key)) raw[key] = value.split(',');
    else raw[key] = value;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const fields = [
      ...new Set(
        parsed.error.issues.map(
          (issue) =>
            (issue.path[0] as string | undefined) ??
            (issue.code === 'unrecognized_keys' ? issue.keys.join(', ') : '(query)'),
        ),
      ),
    ];
    return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${fields.join(', ')}`);
  }
  return parsed.data;
}

/** The answer of an operation: its value with `status`, or its refusal with the mapped status. */
function reply<T extends Record<string, unknown>>(c: Context, result: SurfaceResult<T>, status: 200 | 201 = 200) {
  if (result.ok) return c.json(result.value, status);
  if (result.code === 'insufficient_scope' && result.scopes?.length) {
    c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${result.scopes.join(' ')}"`);
  }
  return apiError(c, SUBSCRIPTION_ERRORS[result.code].status, result.code, failureMessage(result));
}

/**
 * The subscription API under `/api/v1/subscriptions`, the REST twin of the six subscription tools,
 * mounted ahead of the management API with its own gate. It is mounted only with
 * `SUBSCRIPTIONS_ENABLED`; otherwise every path answers `404 subscriptions_disabled` without touching
 * the token. Every route needs a bearer token for this resource and calls the subscription access
 * service, which checks the scope, the principal kind and the owner's grant on each call; reads come
 * from stored snapshots only. Asking for access or a disconnect creates an intent the owner decides
 * on the console (`confirmationUrl`); nothing here decides one. The POST routes count against the
 * owner's `api_mutation` limit, as every other change route does.
 */
export function registerSubscriptionRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
): void {
  const api = new Hono<SubscriptionEnv>();

  if (!services.config.subscriptionsEnabled) {
    api.all('*', (c) => {
      c.header('Cache-Control', 'no-store');
      return apiError(c, 404, 'subscriptions_disabled', SUBSCRIPTION_ERRORS.subscriptions_disabled.message);
    });
    app.route('/api/v1/subscriptions', api);
    return;
  }

  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    let auth: Awaited<ReturnType<ModuleServices['authenticate']>>;
    try {
      auth = await services.authenticate(c.req.raw);
    } catch (error) {
      if (error instanceof OAuthError) return apiError(c, 401, 'invalid_token', 'The access token is not valid here');
      throw error;
    }
    if (auth instanceof Response) {
      const headers = new Headers(auth.headers);
      headers.set('Cache-Control', 'no-store');
      return new Response(auth.body, { status: auth.status, statusText: auth.statusText, headers });
    }
    try {
      c.set('gateway', await load(services));
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return apiError(c, 503, 'gateway_unavailable', error.message);
      throw error;
    }
    c.set('principal', auth);
    await next();
  });

  api.get('/', async (c) => {
    const input = parseQuery(c, SubscriptionListInput);
    if (input instanceof Response) return input;
    return reply(c, await listSubscriptions(c.var.gateway, c.var.principal, input));
  });

  api.get('/usage', async (c) => {
    const input = parseQuery(c, SubscriptionUsageInput);
    if (input instanceof Response) return input;
    return reply(c, await readSubscriptionUsage(c.var.gateway, c.var.principal, input));
  });

  api.post('/refresh', async (c) => {
    const body = await readBody(c, SubscriptionRefreshInput);
    if (body instanceof Response) return body;
    const limited = await refuseIfMutationLimited(c);
    if (limited) return limited;
    return reply(c, await refreshSubscriptions(c.var.gateway, c.var.principal, body));
  });

  api.post('/intents', async (c) => {
    const body = await readBody(c, NewSubscriptionIntentBody);
    if (body instanceof Response) return body;
    const limited = await refuseIfMutationLimited(c);
    if (limited) return limited;
    return reply(c, await requestSubscriptionAccess(c.var.gateway, c.var.principal, body), 201);
  });

  api.get('/intents/:intentId', async (c) => {
    return reply(c, await followIntent(c.var.gateway, c.var.principal, c.req.param('intentId')));
  });

  api.get('/:accountId/diagnosis', async (c) => {
    const id = AccountId.safeParse(c.req.param('accountId'));
    if (!id.success) return reply(c, { ok: false, code: 'not_found' });
    return reply(c, await diagnoseAccount(c.var.gateway, c.var.principal, id.data));
  });

  api.post('/:accountId/disconnect', async (c) => {
    const body = await readBody(c, DisconnectBody);
    if (body instanceof Response) return body;
    const id = AccountId.safeParse(c.req.param('accountId'));
    if (!id.success) return reply(c, { ok: false, code: 'not_found' });
    const limited = await refuseIfMutationLimited(c);
    if (limited) return limited;
    return reply(
      c,
      await requestSubscriptionDisconnect(c.var.gateway, c.var.principal, id.data, body.redirectUri),
      201,
    );
  });

  api.notFound((c) => apiError(c, 404, 'not_found', 'No such route'));
  api.onError((error, c) => {
    // Asking for access commits its durable audit record with the intent.
    const unavailable = auditUnavailable(c, error);
    if (unavailable) return unavailable;
    logFailure('gateway.api', 'subscription_api_error', error);
    return apiError(c, 500, 'internal_error', 'Internal error');
  });
  app.route('/api/v1/subscriptions', api);
}
