import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import {
  createGatewaySource,
  deleteGatewaySource,
  GATEWAY_READ_RESULTS,
  GATEWAY_SOURCE_PROVIDERS,
  type GatewaySourceContext,
  type GatewaySourceResult,
  listGatewaySources,
  refreshGatewaySource,
  rotateGatewaySource,
} from '../../subscriptions/gateway-source.js';
import { OPAQUE_REF } from '../../subscriptions/snapshot.js';
import { MAX_PAGE } from '../../subscriptions/subscription-store.js';
import type { GatewayContext } from './context.js';
import { apiError, readBody, refuseIfMutationLimited } from './rest-helpers.js';
import { parseQuery, reply, type SubscriptionEnv } from './rest-subscription-reply.js';
import { AccountId, failure, subscriptionAccessFor } from './subscription-surface.js';

/**
 * The owner's gateway-managed subscription sources under `/api/v1/subscriptions/owner/gateway-sources`
 * (#79, ADR 0029): an OpenCode Go API key the gateway seals and reads quota with, on the owner's own
 * request. Every route passes the decider gate (the console), exactly as the other owner routes do.
 * Creating, rotating and refreshing also need `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`
 * (`404 gateway_source_disabled` otherwise); listing and deleting work whenever subscriptions are on,
 * so a stored key can always be removed. The key is write-only: no answer, record or log carries it.
 */

const Timestamp = z.string().describe('RFC 3339 UTC timestamp');
const ApiKey = z
  .string()
  .min(16)
  .max(512)
  .regex(/^[\x21-\x7e]+$/)
  .meta({
    description:
      'The OpenCode Go API key (from the OpenCode console). Write-only: sealed at rest and never returned, logged or audited',
    writeOnly: true,
  });

export const GatewaySourceView = z
  .object({
    id: z.string(),
    provider: z.enum(GATEWAY_SOURCE_PROVIDERS),
    bindingId: z.string().describe('The binding its readings are recorded under (source kind `gateway`)'),
    accountId: z
      .string()
      .describe(
        'The account the key was stored for; it stays the same when the binding is unlinked, so the source stays listed and deletable',
      ),
    bindingStatus: z
      .enum(['pending', 'linked', 'unlinked'])
      .nullable()
      .describe(
        '`linked` while readings are recorded for `accountId`; otherwise a refresh answers `device_not_linked`',
      ),
    state: z
      .enum(['active', 'deleting'])
      .describe('`deleting`: the key is already wiped but its cleanup did not finish; delete again to finish it'),
    lastRefreshAt: Timestamp.nullable(),
    lastResult: z.enum(GATEWAY_READ_RESULTS).nullable().describe('The outcome of the last provider read'),
    createdAt: Timestamp,
    rotatedAt: Timestamp.nullable(),
    updatedAt: Timestamp,
  })
  .describe('A gateway-managed source: never its key');

export const GatewaySourceList = z.object({
  enabled: z
    .boolean()
    .describe(
      'Whether this instance may create, rotate and refresh sources (SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED)',
    ),
  sources: z.array(GatewaySourceView),
  nextOffset: z.number().int().nullable().describe('Offset of the next page, or null on the last one'),
});
export const GatewaySourceReadResult = z.object({
  source: GatewaySourceView,
  result: z.enum(GATEWAY_READ_RESULTS).describe('`ok` when the reading was stored, else why it was not'),
});
export const GatewaySourceDeleteResult = z.object({
  deleted: z.literal(true),
  providerRevoked: z
    .literal(false)
    .describe('OpenCode documents no key revocation API: revoke the key in the OpenCode console yourself'),
});

export const GatewaySourceCreateBody = z
  .object({
    provider: z.enum(GATEWAY_SOURCE_PROVIDERS),
    accountId: AccountId.describe("One of the owner's accounts of this provider; readings are recorded for it"),
    apiKey: ApiKey,
  })
  .strict();
export const GatewaySourceRotateBody = z.object({ apiKey: ApiKey }).strict();
export const GatewaySourceEmptyBody = z.object({}).strict();
export const GatewaySourcePageInput = z
  .object({
    limit: z.number().int().min(1).max(MAX_PAGE).optional(),
    offset: z.number().int().min(0).max(1_000_000_000).optional(),
  })
  .strict();

/** Each refusal of this surface that the access service's table does not cover, with its status. */
export const GATEWAY_SOURCE_ERRORS = {
  gateway_source_disabled: {
    status: 404,
    message: 'Gateway-managed OpenCode Go is not enabled on this instance',
    remediation:
      'Report usage from a device with the ak CLI instead; the operator enables SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED only where OpenCode permits it.',
  },
  limit_reached: {
    status: 409,
    message: 'Too many gateway sources',
    remediation: 'Delete a gateway source you no longer use, then repeat the call.',
  },
  source_exists: {
    status: 409,
    message: 'The account already has a gateway source',
    remediation: 'Rotate its key instead, or delete it first.',
  },
  rate_limited: {
    status: 429,
    message: 'A reading was taken too recently',
    remediation: 'Wait the number of seconds in Retry-After, then ask again.',
  },
  cleanup_incomplete: {
    status: 503,
    message: 'The key was wiped but the cleanup did not finish',
    remediation: 'Delete the source again to finish the cleanup.',
  },
  credential_rejected: {
    status: 422,
    message: 'OpenCode rejected the key (401)',
    remediation: 'Create a new key in the OpenCode console and rotate to it.',
  },
  no_subscription: {
    status: 422,
    message: 'The key is valid but no OpenCode Go subscription covers it (403)',
    remediation: 'Use a key of the account that holds the OpenCode Go subscription.',
  },
  redirect_refused: {
    status: 502,
    message: 'OpenCode answered with a redirect, which is never followed',
    remediation: 'Try again later; the key was not sent anywhere else.',
  },
  provider_rate_limited: {
    status: 502,
    message: 'OpenCode is limiting requests (429)',
    remediation: 'Try again later.',
  },
  provider_unavailable: {
    status: 502,
    message: 'OpenCode could not be read',
    remediation: 'Try again later; the stored figures stay as they are and age to stale.',
  },
} as const satisfies Record<string, { status: number; message: string; remediation: string }>;
export type GatewaySourceErrorCode = keyof typeof GATEWAY_SOURCE_ERRORS;

type Ctx = Context<SubscriptionEnv>;

export function gatewaySourceFor(gateway: GatewayContext): GatewaySourceContext {
  return {
    access: subscriptionAccessFor(gateway),
    vault: gateway.vault,
    enabled: gateway.config.subscriptionsOpenCodeGoGatewayEnabled,
    fetch: gateway.subscriptionProviderFetch,
  };
}

/** The answer of an operation: its value, its own refusal, or the access service's refusal. */
function answer<T extends object>(c: Ctx, result: GatewaySourceResult<T>, status: 200 | 201 = 200) {
  if (result.ok) return c.json(result.value as Record<string, unknown>, status);
  if (result.error in GATEWAY_SOURCE_ERRORS) {
    const info = GATEWAY_SOURCE_ERRORS[result.error as GatewaySourceErrorCode];
    if (result.retryAfterSeconds !== undefined) c.header('Retry-After', String(result.retryAfterSeconds));
    return apiError(c, info.status, result.error, `${info.message}. ${info.remediation}`);
  }
  const { error, scopes, field } = result;
  return reply(
    c,
    failure({
      ok: false,
      error: error as Parameters<typeof failure>[0]['error'],
      ...(scopes ? { scopes: scopes as Parameters<typeof failure>[0]['scopes'] } : {}),
      ...(field ? { field } : {}),
    }),
  );
}

function idOf(c: Ctx): string | null {
  const id = c.req.param('sourceId');
  return id && OPAQUE_REF.test(id) ? id : null;
}

async function changeBody<T extends z.ZodType>(c: Ctx, schema: T): Promise<z.infer<T> | Response> {
  const body = await readBody(c, schema);
  if (body instanceof Response) return body;
  const limited = await refuseIfMutationLimited(c);
  return limited ?? body;
}

export function registerGatewaySourceRoutes(api: Hono<SubscriptionEnv>): void {
  const ctx = (c: Ctx) => gatewaySourceFor(c.var.gateway);
  const notFound = (c: Ctx) => reply(c, { ok: false, code: 'not_found' });

  api.get('/owner/gateway-sources', async (c) => {
    const input = parseQuery(c, GatewaySourcePageInput);
    if (input instanceof Response) return input;
    const listed = await listGatewaySources(ctx(c), c.var.principal, input);
    if (!listed.ok) return answer(c, listed);
    return c.json({
      enabled: c.var.gateway.config.subscriptionsOpenCodeGoGatewayEnabled,
      sources: listed.value.items,
      nextOffset: listed.value.nextOffset,
    });
  });

  api.post('/owner/gateway-sources', async (c) => {
    const body = await changeBody(c, GatewaySourceCreateBody);
    if (body instanceof Response) return body;
    return answer(c, await createGatewaySource(ctx(c), c.var.principal, body), 201);
  });

  api.post('/owner/gateway-sources/:sourceId/rotate', async (c) => {
    const id = idOf(c);
    if (!id) return notFound(c);
    const body = await changeBody(c, GatewaySourceRotateBody);
    if (body instanceof Response) return body;
    return answer(c, await rotateGatewaySource(ctx(c), c.var.principal, id, body.apiKey));
  });

  api.post('/owner/gateway-sources/:sourceId/refresh', async (c) => {
    const id = idOf(c);
    if (!id) return notFound(c);
    const body = await changeBody(c, GatewaySourceEmptyBody);
    if (body instanceof Response) return body;
    return answer(c, await refreshGatewaySource(ctx(c), c.var.principal, id));
  });

  api.post('/owner/gateway-sources/:sourceId/delete', async (c) => {
    const id = idOf(c);
    if (!id) return notFound(c);
    const body = await changeBody(c, GatewaySourceEmptyBody);
    if (body instanceof Response) return body;
    return answer(c, await deleteGatewaySource(ctx(c), c.var.principal, id));
  });
}
