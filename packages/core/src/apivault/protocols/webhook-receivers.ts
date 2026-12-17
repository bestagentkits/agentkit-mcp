import * as z from 'zod/v4';
import { constantTimeEqual, generateWebhookSecret, signWebhook } from '../../events/webhook-signature.js';
import { hmacBytes, sha256Hex, toHex } from './hmac-signing.js';

/**
 * Inbound webhook receivers of a REST collection (ADR 0044). Transport only: a receiver is a public
 * URL (`/api/v1/api-hooks/{id}`, an unguessable id) that verifies each delivery's signature with its
 * sealed secret, refuses a timestamp outside its tolerance, suppresses a delivery id it already
 * stored, and keeps the payload sealed for its retention. Deliveries are read back as history by a
 * manager; nothing reacts to them, calls an operation or reaches an agent on its own.
 *
 * Two schemes:
 * - `standard_webhooks`: `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>` over
 *   `id.timestamp.body` with a `whsec_` secret (the scheme the gateway's own events use);
 * - `hmac_sha256`: a declared signature header (with an optional prefix such as `sha256=`, hex or
 *   base64) over a declared content template of `{body}`, `{timestamp}` and `{id}`, with optional
 *   delivery id and timestamp headers (GitHub-, Slack- and Shopify-style senders).
 */
export const WEBHOOK_SCHEMES = ['standard_webhooks', 'hmac_sha256'] as const;
export type WebhookScheme = (typeof WEBHOOK_SCHEMES)[number];

export const WEBHOOK_LIMITS = {
  maxReceiversPerCollection: 10,
  /** The largest body any receiver accepts; checked before the receiver is looked up. */
  maxBodyBytes: 1024 * 1024,
  defaultBodyBytes: 256 * 1024,
  defaultToleranceSeconds: 300,
  defaultRetentionDays: 7,
  maxRetentionDays: 30,
  maxDeliveryIdChars: 200,
} as const;

const HEADER = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/, 'must be an HTTP header name');

export const ReceiverInput = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, 'must match ^[a-z][a-z0-9_-]{0,31}$'),
    scheme: z.enum(WEBHOOK_SCHEMES).default('standard_webhooks'),
    // Kept opaque here so a schema error never echoes it; checked by receiverSecret.
    secret: z.unknown().optional(),
    signatureHeader: HEADER.optional(),
    signaturePrefix: z
      .string()
      .max(32)
      .regex(/^[\x21-\x7e]*$/)
      .optional(),
    encoding: z.enum(['hex', 'base64']).optional(),
    signedContent: z.string().min(1).max(256).optional(),
    deliveryIdHeader: HEADER.optional(),
    timestampHeader: HEADER.optional(),
    toleranceSeconds: z.number().int().min(30).max(3600).optional(),
    retentionDays: z.number().int().min(1).max(WEBHOOK_LIMITS.maxRetentionDays).optional(),
    maxBodyBytes: z.number().int().min(1024).max(WEBHOOK_LIMITS.maxBodyBytes).optional(),
  })
  .strict();
export type ReceiverInput = z.infer<typeof ReceiverInput>;

/** A receiver's non-secret verification config (stored in clear, shown to its managers). */
export interface ReceiverConfig {
  scheme: WebhookScheme;
  signatureHeader: string;
  signaturePrefix: string;
  encoding: 'hex' | 'base64';
  signedContent: string;
  deliveryIdHeader: string | null;
  timestampHeader: string | null;
  toleranceSeconds: number;
  retentionDays: number;
  maxBodyBytes: number;
}

export class ReceiverError extends Error {
  override name = 'ReceiverError';
}

/** The validated config and the secret to seal (generated for `standard_webhooks` when none is given). */
export function receiverConfig(input: ReceiverInput): { config: ReceiverConfig; secret: string; generated: boolean } {
  const common = {
    toleranceSeconds: input.toleranceSeconds ?? WEBHOOK_LIMITS.defaultToleranceSeconds,
    retentionDays: input.retentionDays ?? WEBHOOK_LIMITS.defaultRetentionDays,
    maxBodyBytes: input.maxBodyBytes ?? WEBHOOK_LIMITS.defaultBodyBytes,
  };
  if (input.scheme === 'standard_webhooks') {
    for (const field of [
      'signatureHeader',
      'signaturePrefix',
      'encoding',
      'signedContent',
      'deliveryIdHeader',
      'timestampHeader',
    ] as const) {
      if (input[field] !== undefined) throw new ReceiverError(`${field} does not apply to standard_webhooks`);
    }
    const given = input.secret;
    if (given !== undefined && (typeof given !== 'string' || !/^whsec_[A-Za-z0-9+/=]{32,100}$/.test(given))) {
      throw new ReceiverError(
        'secret must be a whsec_ secret for standard_webhooks (or omit it to have one generated)',
      );
    }
    return {
      config: {
        scheme: 'standard_webhooks',
        signatureHeader: 'webhook-signature',
        signaturePrefix: '',
        encoding: 'base64',
        signedContent: '{id}.{timestamp}.{body}',
        deliveryIdHeader: 'webhook-id',
        timestampHeader: 'webhook-timestamp',
        ...common,
      },
      secret: (given as string | undefined) ?? generateWebhookSecret(),
      generated: given === undefined,
    };
  }
  const secret = input.secret;
  if (typeof secret !== 'string' || secret.length < 16 || secret.length > 512 || !/^[\x21-\x7e]+$/.test(secret)) {
    throw new ReceiverError('secret must be the sender’s signing secret, 16 to 512 visible ASCII characters');
  }
  const signedContent = input.signedContent ?? '{body}';
  const stripped = signedContent.replace(/\{(body|timestamp|id)\}/g, '');
  if (stripped.includes('{') || stripped.includes('}') || !signedContent.includes('{body}')) {
    throw new ReceiverError('signedContent must include {body} and may use only {body}, {timestamp} and {id}');
  }
  if (signedContent.includes('{timestamp}') && !input.timestampHeader) {
    throw new ReceiverError('signedContent uses {timestamp}: declare timestampHeader');
  }
  if (signedContent.includes('{id}') && !input.deliveryIdHeader) {
    throw new ReceiverError('signedContent uses {id}: declare deliveryIdHeader');
  }
  return {
    config: {
      scheme: 'hmac_sha256',
      signatureHeader: (input.signatureHeader ?? 'X-Signature').toLowerCase(),
      signaturePrefix: input.signaturePrefix ?? '',
      encoding: input.encoding ?? 'hex',
      signedContent,
      deliveryIdHeader: input.deliveryIdHeader?.toLowerCase() ?? null,
      timestampHeader: input.timestampHeader?.toLowerCase() ?? null,
      ...common,
    },
    secret,
    generated: false,
  };
}

export type DeliveryVerification =
  | { ok: true; deliveryId: string }
  | { ok: false; reason: 'missing_signature' | 'stale_timestamp' | 'invalid_signature' };

/** A timestamp header in seconds or milliseconds since the epoch (or ISO 8601), as seconds; null if unreadable. */
function timestampSeconds(raw: string): number | null {
  if (/^\d{1,12}$/.test(raw)) return Number(raw);
  if (/^\d{13}$/.test(raw)) return Math.floor(Number(raw) / 1000);
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && raw.length <= 40 ? Math.floor(parsed / 1000) : null;
}

/**
 * Verify one delivery: the signature (constant time), then the timestamp within tolerance either
 * side, and the delivery id (the sender's, or with none declared the SHA-256 of the signature and
 * body, so an exact replay is still suppressed).
 */
export async function verifyDelivery(
  config: ReceiverConfig,
  secret: string,
  headers: Headers,
  body: string,
  nowMs: number,
): Promise<DeliveryVerification> {
  const signature = headers.get(config.signatureHeader);
  const idHeader = config.deliveryIdHeader ? headers.get(config.deliveryIdHeader) : null;
  const timestamp = config.timestampHeader ? headers.get(config.timestampHeader) : null;
  if (!signature || signature.length > 1024) return { ok: false, reason: 'missing_signature' };
  if (config.deliveryIdHeader && (!idHeader || idHeader.length > WEBHOOK_LIMITS.maxDeliveryIdChars)) {
    return { ok: false, reason: 'missing_signature' };
  }
  if (config.timestampHeader && !timestamp) return { ok: false, reason: 'missing_signature' };
  let expected: string;
  if (config.scheme === 'standard_webhooks') {
    if (!/^\d{1,12}$/.test(timestamp ?? '')) return { ok: false, reason: 'missing_signature' };
    try {
      expected = await signWebhook(secret, idHeader as string, Number(timestamp), body);
    } catch {
      return { ok: false, reason: 'invalid_signature' };
    }
    if (!signature.split(' ').some((candidate) => constantTimeEqual(candidate, expected))) {
      return { ok: false, reason: 'invalid_signature' };
    }
  } else {
    const content = config.signedContent.replace(/\{(body|timestamp|id)\}/g, (_match, name: string) =>
      name === 'body' ? body : name === 'timestamp' ? (timestamp ?? '') : (idHeader ?? ''),
    );
    const mac = await hmacBytes(new TextEncoder().encode(secret), content, 'sha256');
    let encoded = toHex(mac);
    if (config.encoding === 'base64') {
      let binary = '';
      for (const byte of mac) binary += String.fromCharCode(byte);
      encoded = btoa(binary);
    }
    expected = `${config.signaturePrefix}${encoded}`;
    const hex = config.encoding === 'hex';
    if (!constantTimeEqual(hex ? signature.toLowerCase() : signature, hex ? expected.toLowerCase() : expected)) {
      return { ok: false, reason: 'invalid_signature' };
    }
  }
  if (timestamp !== null) {
    const seconds = timestampSeconds(timestamp);
    if (seconds === null || Math.abs(Math.floor(nowMs / 1000) - seconds) > config.toleranceSeconds) {
      return { ok: false, reason: 'stale_timestamp' };
    }
  }
  const deliveryId = idHeader ?? `sha256:${await sha256Hex(`${signature}\n${body}`)}`;
  return { ok: true, deliveryId };
}
