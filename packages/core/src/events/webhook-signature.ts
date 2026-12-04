/**
 * Standard Webhooks signing (https://www.standardwebhooks.com/), the scheme the MCP Events
 * extension (SEP-3415) uses for webhook delivery: `webhook-signature: v1,<base64 HMAC-SHA256>` over
 * `<webhook-id>.<webhook-timestamp>.<raw body>`, keyed by the bytes of a `whsec_<base64>` secret.
 */

export const WEBHOOK_SECRET_PREFIX = 'whsec_';
/** Random bytes in a generated secret (the scheme allows 24 to 64). */
const SECRET_BYTES = 32;
/** Default replay window a receiver applies to `webhook-timestamp`, in seconds. */
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** A fresh `whsec_` secret from the platform CSPRNG. */
export function generateWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${toBase64(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))}`;
}

/** The key bytes of a `whsec_` secret, or null when it is not one (24 to 64 bytes). */
function secretKey(secret: string): Uint8Array<ArrayBuffer> | null {
  if (!secret.startsWith(WEBHOOK_SECRET_PREFIX)) return null;
  const bytes = fromBase64(secret.slice(WEBHOOK_SECRET_PREFIX.length));
  return bytes && bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

async function hmac(secret: string, content: string): Promise<Uint8Array> {
  const key = secretKey(secret);
  if (!key) throw new TypeError('webhook secret must be whsec_ followed by base64 of 24 to 64 bytes');
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(content)));
}

/** The `webhook-signature` header value for one message. */
export async function signWebhook(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  return `v1,${toBase64(await hmac(secret, `${id}.${timestamp}.${body}`))}`;
}

/** Equal-length comparison that does not stop at the first difference. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

export interface WebhookHeaders {
  id: string | null;
  timestamp: string | null;
  signature: string | null;
}

export type WebhookVerification =
  | { ok: true }
  | { ok: false; reason: 'missing_headers' | 'stale_timestamp' | 'invalid_signature' };

/**
 * What a receiver does with a delivery: refuse a timestamp outside the replay window (either side),
 * then accept when any space-separated `v1,` signature matches. Deduplicating on `webhook-id` stays
 * the receiver's job.
 */
export async function verifyWebhook(
  secret: string,
  headers: WebhookHeaders,
  body: string,
  options: { nowSeconds?: number; toleranceSeconds?: number } = {},
): Promise<WebhookVerification> {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'missing_headers' };
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  if (Math.abs(now - Number(timestamp)) > tolerance) return { ok: false, reason: 'stale_timestamp' };
  const expected = await signWebhook(secret, id, Number(timestamp), body);
  const matches = signature.split(' ').filter((candidate) => constantTimeEqual(candidate, expected));
  return matches.length > 0 ? { ok: true } : { ok: false, reason: 'invalid_signature' };
}
