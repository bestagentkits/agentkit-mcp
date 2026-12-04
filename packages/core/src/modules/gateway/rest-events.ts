import type { Hono } from 'hono';
import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import {
  checkWebhookUrl,
  DELIVERY_STATUSES,
  type DeliveryStatus,
  EVENT_TYPE_NAMES,
  type EventsService,
  eventCatalog,
  MAX_SUBSCRIPTIONS_PER_OWNER,
  MAX_WEBHOOK_URL_LENGTH,
  subscriptionView,
  WebhookUrlRefusedError,
} from '../../events/index.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, readBody } from './rest-helpers.js';

export const NewSubscriptionBody = z
  .object({
    url: z.string().min(1).max(MAX_WEBHOOK_URL_LENGTH).describe('https endpoint that receives signed deliveries'),
    types: z
      .array(z.enum(EVENT_TYPE_NAMES))
      .min(1)
      .max(EVENT_TYPE_NAMES.length)
      .describe('Event types to deliver; see GET /events/types'),
  })
  .strict();

/** Failures of `POST /events/subscriptions/{id}/verify` and subscription creation, by status. */
export const EVENT_ROUTE_FAILURES = {
  human_principal_required: 403,
  limit_reached: 409,
  challenge_failed: 422,
} as const;

/**
 * Whether the token acts for a person. A client credentials token carries its client id as the
 * subject (RFC 9068), so a principal whose subject is its client id is a service or an agent acting
 * for itself and may not register webhooks. Tightened to the principal kind once service
 * principals reach this branch (ADR 0015).
 */
export function isHumanUserPrincipal(principal: Principal): boolean {
  return principal.subject !== principal.clientId;
}

function eventsOf(c: ApiContext): EventsService | Response {
  return c.var.gateway.events ?? apiError(c, 404, 'not_found', 'No such route');
}

/**
 * Webhook subscriptions of MCP Events, mounted behind the `mcp:manage` gate only with
 * `MCP_EVENTS_ENABLED`. Creating needs a token of a person (not a service client) without
 * `mcp:invoke` (the shared separation-of-duties gate); the secret is answered once and never logged
 * or audited. A subscription delivers nothing until its endpoint passes the verification challenge.
 */
export function registerEventRoutes(api: Hono<ApiEnv>): void {
  api.get('/events/types', (c) => c.json({ items: eventCatalog() }));

  api.get('/events/subscriptions', async (c) => {
    const events = eventsOf(c);
    if (events instanceof Response) return events;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    return c.json(await events.subscriptions.list(c.var.principal.subject, page));
  });

  api.post('/events/subscriptions', async (c) => {
    const events = eventsOf(c);
    if (events instanceof Response) return events;
    const { gateway, principal } = c.var;
    if (!isHumanUserPrincipal(principal)) {
      await gateway.audit.record(principal, {
        action: 'gateway.events.subscription.create',
        outcome: 'denied',
        detail: { reason: 'human_principal_required' },
      });
      return apiError(
        c,
        403,
        'human_principal_required',
        'Webhook subscriptions are created by a person: use a management client signed in as a user, not a service or client credentials token',
      );
    }
    const body = await readBody(c, NewSubscriptionBody);
    if (body instanceof Response) return body;
    let url: string;
    try {
      url = await checkWebhookUrl(body.url, events.policy);
    } catch (error) {
      if (!(error instanceof WebhookUrlRefusedError)) throw error;
      await gateway.audit.record(principal, {
        action: 'gateway.events.subscription.create',
        outcome: 'denied',
        detail: { reason: error.code },
      });
      return apiError(c, 400, error.code, error.message);
    }
    const created = await events.subscriptions.create(principal.subject, principal.clientId, url, body.types);
    if (!created) {
      return apiError(
        c,
        409,
        'limit_reached',
        `You already have ${MAX_SUBSCRIPTIONS_PER_OWNER} webhook subscriptions, the most allowed; delete one first`,
      );
    }
    // Host only: a URL path or query may carry the receiver's own token. The secret is never recorded.
    await gateway.audit.record(principal, {
      action: 'gateway.events.subscription.create',
      outcome: 'success',
      target: created.row.id,
      detail: { host: new URL(url).host, types: body.types.join(',') },
    });
    return c.json(
      {
        subscription: subscriptionView(created.row),
        secret: created.secret,
        next: `Store the secret in your receiver, then POST /api/v1/events/subscriptions/${created.row.id}/verify`,
      },
      201,
    );
  });

  api.get('/events/subscriptions/:id', async (c) => {
    const events = eventsOf(c);
    if (events instanceof Response) return events;
    const row = await events.subscriptions.get(c.var.principal.subject, c.req.param('id'));
    if (!row) return apiError(c, 404, 'not_found', 'No such subscription');
    return c.json({ subscription: subscriptionView(row) });
  });

  api.post('/events/subscriptions/:id/verify', async (c) => {
    const events = eventsOf(c);
    if (events instanceof Response) return events;
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    const row = await events.subscriptions.get(principal.subject, id);
    if (!row) return apiError(c, 404, 'not_found', 'No such subscription');
    if (row.status === 'active') return c.json({ subscription: subscriptionView(row) });
    const result = await events.verify(row);
    await gateway.audit.record(principal, {
      action: 'gateway.events.subscription.verify',
      outcome: result.ok ? 'success' : 'denied',
      target: id,
      ...(result.ok ? {} : { detail: { reason: result.code } }),
    });
    if (!result.ok) {
      await events.subscriptions.recordVerificationFailure(principal.subject, id, result.code);
      return apiError(c, 422, 'challenge_failed', `${result.message}; then verify again`);
    }
    const active = await events.subscriptions.activate(principal.subject, id);
    const current = active ?? (await events.subscriptions.get(principal.subject, id));
    if (!current) return apiError(c, 404, 'not_found', 'No such subscription');
    return c.json({ subscription: subscriptionView(current) });
  });

  api.delete('/events/subscriptions/:id', async (c) => {
    const events = eventsOf(c);
    if (events instanceof Response) return events;
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    if (!(await events.subscriptions.remove(principal.subject, id))) {
      return apiError(c, 404, 'not_found', 'No such subscription');
    }
    await gateway.audit.record(principal, {
      action: 'gateway.events.subscription.remove',
      outcome: 'success',
      target: id,
    });
    return c.body(null, 204);
  });

  api.get('/events/subscriptions/:id/deliveries', async (c) => {
    const events = eventsOf(c);
    if (events instanceof Response) return events;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const status = c.req.query('status');
    if (status !== undefined && !DELIVERY_STATUSES.includes(status as DeliveryStatus)) {
      return apiError(c, 400, 'invalid_request', `status must be one of ${DELIVERY_STATUSES.join(', ')}`);
    }
    const owner = c.var.principal.subject;
    const id = c.req.param('id');
    if (!(await events.subscriptions.get(owner, id))) return apiError(c, 404, 'not_found', 'No such subscription');
    return c.json(await events.subscriptions.deliveries(owner, id, status as DeliveryStatus | undefined, page));
  });
}
