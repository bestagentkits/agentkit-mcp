import { OAuthError } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { logFailure } from '../../observability/log-line.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { apiError, auditUnavailable, readBody, refuseIfMutationLimited } from './rest-helpers.js';
import { registerGatewaySourceRoutes } from './rest-subscription-gateway-source.js';
import { registerOwnerSubscriptionRoutes } from './rest-subscription-owner.js';
import { parseQuery, reply, type SubscriptionEnv } from './rest-subscription-reply.js';
import { SubscriptionScheduleInput, scheduleSubscriptions } from './subscription-schedule.js';
import {
  AccountId,
  DisconnectBody,
  diagnoseAccount,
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
} from './subscription-surface.js';

/**
 * The subscription API under `/api/v1/subscriptions`, the REST twin of the six subscription tools,
 * mounted ahead of the management API with its own gate. It is mounted only with
 * `SUBSCRIPTIONS_ENABLED`; otherwise every path answers `404 subscriptions_disabled` without touching
 * the token. Every route needs a bearer token for this resource and calls the subscription access
 * service, which checks the scope, the principal kind and the owner's grant on each call; reads come
 * from stored snapshots only. Asking for access or a disconnect creates an intent the owner decides
 * on the console (`confirmationUrl`); only the owner's routes under `/owner` (the decider gate) decide
 * one. The POST routes count against the owner's `api_mutation` limit, as every other change route does.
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

  // The owner's trusted decision surface (the console) under `/owner`, ahead of the per-account routes.
  registerOwnerSubscriptionRoutes(api);
  registerGatewaySourceRoutes(api);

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

  // Advisory scheduling (ADR 0028): `404 scheduling_disabled` from the service while its flag is off.
  api.get('/schedule', async (c) => {
    const input = parseQuery(c, SubscriptionScheduleInput);
    if (input instanceof Response) return input;
    return reply(c, await scheduleSubscriptions(c.var.gateway, c.var.principal, input));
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
