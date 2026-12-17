import * as z from 'zod/v4';
import { WEBHOOK_SCHEMES } from '../../apivault/protocols/webhook-receivers.js';

/**
 * Response shapes of the inbound webhook routes of REST collections (ADR 0044), for the OpenAPI
 * document. A receiver view never holds its secret; a delivery view never holds its payload.
 */

export const WebhookReceiverView = z
  .object({
    id: z.string().describe('`whr_` and 32 hex digits'),
    name: z.string(),
    url: z.string().describe('The public URL to configure at the sender'),
    scheme: z.enum(WEBHOOK_SCHEMES),
    signatureHeader: z.string(),
    signaturePrefix: z.string(),
    encoding: z.enum(['hex', 'base64']),
    signedContent: z
      .string()
      .describe(
        'What is signed: `{body}`, with `{timestamp}` and `{id}`; a declared timestamp or id header is always signed',
      ),
    deliveryIdHeader: z.string().nullable(),
    timestampHeader: z.string().nullable(),
    toleranceSeconds: z.number().int(),
    retentionDays: z.number().int(),
    maxBodyBytes: z.number().int(),
    enabled: z.boolean(),
    createdAt: z.string(),
  })
  .describe('An inbound webhook receiver of a REST collection; its signing secret is sealed and never shown');

export const WebhookReceiverEnvelope = z.object({ receiver: WebhookReceiverView });

export const WebhookReceiverCreated = z.object({
  receiver: WebhookReceiverView,
  secret: z
    .string()
    .optional()
    .describe('Only for a generated `standard_webhooks` secret, answered once: configure it at the sender now'),
});

const page = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    total: z.number().int(),
    limit: z.number().int(),
    offset: z.number().int(),
    nextOffset: z.number().int().nullable(),
  });

export const WebhookReceiverPage = page(WebhookReceiverView);

export const WebhookDeliveryView = z
  .object({
    deliveryId: z
      .string()
      .nullable()
      .describe(
        'The sender’s signed delivery id when it is a short token (`[A-Za-z0-9._:-]`, at most 128), otherwise `sha256:` of it; with no signed id, `sha256:` of the signed content. Null for a stored id that is neither',
      ),
    receivedAt: z.string(),
    expiresAt: z.string(),
    bytes: z.number().int(),
    contentType: z.string().nullable().describe('The media type only (`type/subtype`), parameters dropped'),
  })
  .describe('A stored delivery: metadata only; no sender-chosen text beyond a short id and a media type');

export const WebhookDeliveryPage = page(WebhookDeliveryView);

export const WebhookDeliveryEnvelope = z.object({
  delivery: WebhookDeliveryView,
  payload: z.unknown().describe('The payload (parsed JSON for a JSON content type), with the receiver secret scrubbed'),
  payloadOmitted: z.literal('redacted').optional(),
});

export const WebhookDeliveryAck = z.object({
  received: z.literal(true),
  duplicate: z.boolean().describe('True when this delivery id was already stored (answered 200, nothing stored)'),
});
