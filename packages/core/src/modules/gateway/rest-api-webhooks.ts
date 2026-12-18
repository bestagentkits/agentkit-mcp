import { type Hono, Hono as HonoApp } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { protocolDisabledMessage } from '../../apivault/protocols/protocol-flags.js';
import { createHookAdmission } from '../../apivault/protocols/webhook-admission.js';
import {
  mediaType,
  type ReceiverConfig,
  ReceiverError,
  ReceiverInput,
  receiverConfig,
  shownDeliveryId,
  verifyDelivery,
  WEBHOOK_LIMITS,
} from '../../apivault/protocols/webhook-receivers.js';
import { createWebhookStore, type DeliveryRow, type ReceiverRow } from '../../apivault/protocols/webhook-store.js';
import { rateLimitNetwork } from '../../net/ip.js';
import { logFailure } from '../../observability/log-line.js';
import { scrubDecodedContent } from '../../upstream/upstream-error.js';
import type { ModuleServices } from '../module.js';
import { dryRunAnswer, dryRunParam } from './api-vault-dry-run.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { rateLimitMessage } from './rate-limit.js';
import { refuse, restConnection } from './rest-api-vault.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, parseBody } from './rest-helpers.js';

/**
 * Inbound webhooks of REST collections (ADR 0044): transport only.
 *
 * Management (behind the management API's gate, `mcp:manage`, separation of duties):
 * - `GET  /connections/{id}/webhooks` lists receivers (paginated), `GET .../{hook}` reads one;
 * - `POST /connections/{id}/webhooks` creates one and answers its public URL and, only for a
 *   generated `standard_webhooks` secret, the secret once; `DELETE .../{hook}` removes it and its
 *   deliveries;
 * - `GET .../{hook}/deliveries` lists stored deliveries (paginated, metadata only) and
 *   `GET .../{hook}/deliveries/{delivery}` reads one payload, scrubbed of the receiver's secret.
 *
 * The public receiver `POST /api/v1/api-hooks/{hook}` takes no token: the signature authorizes it.
 * In order: the declared length and the read body are capped (1 MiB) before any lookup; an id found
 * unknown recently is 404 without a lookup, and a network asking for too many unknown ids is 429
 * (see `webhook-admission.ts`); the receiver is read (one query; unknown or disabled is 404); the
 * client network's own pre-verification allowance for the receiver is charged (in memory, 429); the
 * signature, timestamp and delivery id are verified (401); only then is the receiver's rate limit
 * charged (429), so unsigned junk never blocks the real sender; the receiver's own body cap applies (413);
 * then one insert stores the sealed payload, or finds the delivery id stored and answers it as a
 * duplicate (200, `duplicate: true`) so the sender stops retrying. Nothing else runs on a delivery.
 */
export const WEBHOOK_PUBLIC_PATH = '/api/v1/api-hooks';

function receiverView(receiver: ReceiverRow, origin: string) {
  const config = receiver.config as ReceiverConfig;
  return {
    id: receiver.id,
    name: receiver.name,
    url: `${origin}${WEBHOOK_PUBLIC_PATH}/${receiver.id}`,
    scheme: config.scheme,
    signatureHeader: config.signatureHeader,
    signaturePrefix: config.signaturePrefix,
    encoding: config.encoding,
    signedContent: config.signedContent,
    deliveryIdHeader: config.deliveryIdHeader,
    timestampHeader: config.timestampHeader,
    toleranceSeconds: config.toleranceSeconds,
    retentionDays: config.retentionDays,
    maxBodyBytes: config.maxBodyBytes,
    enabled: receiver.enabled,
    createdAt: new Date(receiver.createdAt).toISOString(),
  };
}

/** Metadata only; the sender-chosen id and content type are shown only as a short token and a media type. */
function deliveryView(delivery: DeliveryRow) {
  return {
    deliveryId: shownDeliveryId(delivery.deliveryId),
    receivedAt: new Date(delivery.receivedAt).toISOString(),
    expiresAt: new Date(delivery.expiresAt).toISOString(),
    bytes: delivery.bytes,
    contentType: mediaType(delivery.contentType),
  };
}

const originOf = (c: ApiContext) => new URL(c.var.gateway.config.resourceUrl).origin;
const storeOf = (c: ApiContext) => createWebhookStore(c.var.gateway.db, c.var.gateway.vault, c.var.gateway.now);

export function registerWebhookRoutes(api: Hono<ApiEnv>): void {
  /** The collection, refused (404 `protocol_disabled` for reads too) unless `webhooks` is staged. */
  const collection = async (c: ApiContext, action: string) => {
    if (!c.var.gateway.config.apiVaultProtocols.includes('webhooks')) {
      return apiError(c, 404, 'protocol_disabled', protocolDisabledMessage('webhooks'));
    }
    return restConnection(c, action);
  };
  const receiverOf = async (c: ApiContext, action: string) => {
    const connection = await collection(c, action);
    if (connection instanceof Response) return connection;
    const receiver = await storeOf(c).get(connection.owner, connection.id, c.req.param('hook') ?? '');
    if (!receiver) return apiError(c, 404, 'not_found', 'No such webhook receiver');
    return { connection, receiver };
  };

  api.get('/connections/:id/webhooks', async (c) => {
    const connection = await collection(c, 'gateway.api_vault.webhook.list');
    if (connection instanceof Response) return connection;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const { items, total } = await storeOf(c).list(connection.owner, connection.id, page.limit, page.offset);
    return c.json({
      items: items.map((receiver) => receiverView(receiver, originOf(c))),
      total,
      limit: page.limit,
      offset: page.offset,
      nextOffset: page.offset + items.length < total ? page.offset + items.length : null,
    });
  });

  api.post('/connections/:id/webhooks', async (c) => {
    const action = 'gateway.api_vault.webhook.create';
    const connection = await collection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await parseBody(c, ReceiverInput);
    if (!body.ok) return refuse(c, action, body, connection.id);
    let planned: ReturnType<typeof receiverConfig>;
    try {
      planned = receiverConfig(body.data);
    } catch (error) {
      if (!(error instanceof ReceiverError)) throw error;
      return refuse(c, action, { status: 400, error: 'invalid_webhook', message: error.message }, connection.id);
    }
    if (dryRun) {
      return dryRunAnswer(c, {
        action,
        effects: ['webhook_receiver_created', 'credential_sealed'],
        preview: { name: body.data.name, scheme: planned.config.scheme },
      });
    }
    const created = await storeOf(c).create(
      connection.owner,
      connection.id,
      body.data.name,
      planned.config,
      planned.secret,
      WEBHOOK_LIMITS.maxReceiversPerCollection,
    );
    if (created === 'name_taken') {
      return refuse(
        c,
        action,
        { status: 409, error: 'name_taken', message: 'The collection has a webhook receiver of that name' },
        connection.id,
      );
    }
    if (created === 'limit') {
      return refuse(
        c,
        action,
        {
          status: 409,
          error: 'limit_reached',
          message: `A collection holds at most ${WEBHOOK_LIMITS.maxReceiversPerCollection} webhook receivers`,
        },
        connection.id,
      );
    }
    await c.var.gateway.audit.record(c.var.principal, {
      action,
      outcome: 'success',
      target: connection.id,
      detail: {
        receiver: created.id,
        scheme: created.config.scheme,
        secret: planned.generated ? 'generated' : 'given',
      },
    });
    return c.json(
      {
        receiver: receiverView(created, originOf(c)),
        // Answered once, never stored in clear or shown again: configure it at the sender now.
        ...(planned.generated ? { secret: planned.secret } : {}),
      },
      201,
    );
  });

  api.get('/connections/:id/webhooks/:hook', async (c) => {
    const found = await receiverOf(c, 'gateway.api_vault.webhook.read');
    if (found instanceof Response) return found;
    return c.json({ receiver: receiverView(found.receiver, originOf(c)) });
  });

  api.delete('/connections/:id/webhooks/:hook', async (c) => {
    const action = 'gateway.api_vault.webhook.delete';
    const found = await receiverOf(c, action);
    if (found instanceof Response) return found;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    if (dryRun) {
      return dryRunAnswer(c, {
        action,
        effects: ['webhook_receiver_deleted', 'deliveries_deleted'],
        preview: { receiver: found.receiver.id },
      });
    }
    await storeOf(c).remove(found.connection.owner, found.connection.id, found.receiver.id);
    await c.var.gateway.audit.record(c.var.principal, {
      action,
      outcome: 'success',
      target: found.connection.id,
      detail: { receiver: found.receiver.id },
    });
    return c.body(null, 204);
  });

  api.get('/connections/:id/webhooks/:hook/deliveries', async (c) => {
    const found = await receiverOf(c, 'gateway.api_vault.webhook.deliveries');
    if (found instanceof Response) return found;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const { items, total } = await storeOf(c).listDeliveries(found.receiver, page.limit, page.offset);
    return c.json({
      items: items.map(deliveryView),
      total,
      limit: page.limit,
      offset: page.offset,
      nextOffset: page.offset + items.length < total ? page.offset + items.length : null,
    });
  });

  api.get('/connections/:id/webhooks/:hook/deliveries/:delivery', async (c) => {
    const found = await receiverOf(c, 'gateway.api_vault.webhook.delivery');
    if (found instanceof Response) return found;
    const store = storeOf(c);
    const delivery = await store.getDelivery(found.receiver, c.req.param('delivery') ?? '');
    if (!delivery) return apiError(c, 404, 'not_found', 'No such delivery (deliveries expire after the retention)');
    const opened = await store.open(found.receiver.id);
    const secrets = opened ? [opened.secret] : [];
    const scrubbed = scrubDecodedContent(delivery.payload, secrets);
    let payload: unknown = scrubbed;
    if (scrubbed !== null && /json/i.test(delivery.contentType ?? '')) {
      try {
        payload = JSON.parse(scrubbed);
      } catch {
        payload = scrubbed;
      }
    }
    const { payload: _raw, ...meta } = delivery;
    return c.json({
      delivery: deliveryView(meta),
      payload: scrubbed === null ? null : payload,
      ...(scrubbed === null ? { payloadOmitted: 'redacted' } : {}),
    });
  });
}

const DeliveryParams = z.object({ hook: z.string().regex(/^whr_[0-9a-f]{32}$/) });

/** Read at most `cap` bytes of a request body; null when it is longer. */
async function readCapped(request: Request, cap: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** The public receiver route; with the flag or protocol off every path answers 404. */
export function registerWebhookPublicRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
): void {
  const api = new HonoApp();
  const json = (status: ContentfulStatusCode, body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  const fail = (status: ContentfulStatusCode, error: string, message: string) => json(status, { error, message });
  if (!services.config.apiVaultEnabled || !services.config.apiVaultProtocols.includes('webhooks')) {
    api.all('*', () => fail(404, 'not_found', 'No such route'));
    app.route(WEBHOOK_PUBLIC_PATH, api);
    return;
  }
  // One per app, so per isolate; it reads the gateway's clock once the gateway is loaded.
  let clock: () => number = Date.now;
  const admission = createHookAdmission(() => clock());
  api.post('/:hook', async (c) => {
    const params = DeliveryParams.safeParse({ hook: c.req.param('hook') });
    if (!params.success) return fail(404, 'not_found', 'No such webhook receiver');
    const declared = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > WEBHOOK_LIMITS.maxBodyBytes) {
      return fail(413, 'payload_too_large', `A delivery may carry at most ${WEBHOOK_LIMITS.maxBodyBytes} bytes`);
    }
    const bytes = await readCapped(c.req.raw, WEBHOOK_LIMITS.maxBodyBytes);
    if (!bytes)
      return fail(413, 'payload_too_large', `A delivery may carry at most ${WEBHOOK_LIMITS.maxBodyBytes} bytes`);
    let gateway: GatewayContext;
    try {
      gateway = await load(services);
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return fail(503, 'gateway_unavailable', error.message);
      throw error;
    }
    clock = gateway.now;
    const hook = params.data.hook;
    const network = rateLimitNetwork(gateway.clientAddress(c.req.raw) ?? '') ?? 'unknown';
    const tooMany = () => {
      const response = fail(429, 'rate_limited', 'Too many webhook deliveries from this network; retry in a minute');
      response.headers.set('retry-after', '60');
      return response;
    };
    if (admission.knownUnknown(hook)) return fail(404, 'not_found', 'No such webhook receiver');
    if (!admission.mayLookUp(network)) return tooMany();
    const store = createWebhookStore(gateway.db, gateway.vault, gateway.now);
    const opened = await store.open(hook);
    if (!opened) {
      admission.noteUnknown(hook, network);
      return fail(404, 'not_found', 'No such webhook receiver');
    }
    const { receiver, secret } = opened;
    // Before verification only this network's own allowance is spent, never the receiver's.
    if (!admission.admitUnverified(receiver.id, network)) return tooMany();
    let body: string;
    try {
      body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return fail(415, 'unsupported_payload', 'A delivery must be UTF-8 text');
    }
    const verified = await verifyDelivery(receiver.config, secret, c.req.raw.headers, body, gateway.now());
    if (!verified.ok) return fail(401, verified.reason, 'The delivery could not be verified and was not stored');
    const limited = await gateway.rateLimiter.checkAndConsume(`hook:${receiver.id}`, 'api_webhook');
    if (!limited.ok) {
      const response = fail(429, limited.error, rateLimitMessage(limited));
      response.headers.set('retry-after', String(limited.retryAfter));
      return response;
    }
    if (bytes.byteLength > receiver.config.maxBodyBytes) {
      return fail(413, 'payload_too_large', `This receiver takes at most ${receiver.config.maxBodyBytes} bytes`);
    }
    try {
      const stored = await store.insertDelivery(
        receiver,
        verified.deliveryId,
        body,
        mediaType(c.req.header('content-type')),
      );
      return json(stored ? 202 : 200, { received: true, duplicate: !stored });
    } catch (error) {
      logFailure('gateway.apivault', 'webhook_store_failed', error, { connectionId: receiver.connectionId });
      return fail(503, 'store_unavailable', 'The delivery could not be stored; retry later');
    }
  });
  api.all('*', () => fail(404, 'not_found', 'No such route'));
  app.route(WEBHOOK_PUBLIC_PATH, api);
}
