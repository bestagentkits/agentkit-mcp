import type { Context } from 'hono';
import { logFailure } from '../../observability/log-line.js';
import { type AccessLoss, parseAccessLoss } from '../github-installation.js';
import {
  isSignatureHeader,
  MAX_DELIVERY_BYTES,
  parseGitHubDelivery,
  verifyGitHubSignature,
} from './github-delivery.js';
import type { TriggerService } from './service.js';

/** The webhook is on and this deployment cannot act on it. */
export class TriggersUnavailable extends Error {}

export const GITHUB_WEBHOOK_PATH = '/webhooks/github/swarm';

/** The bytes of the body, or null when it is longer than `max`; nothing above that is read. */
async function boundedBody(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get('content-length') ?? 0) > max) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength;
    if (size > max) {
      await reader?.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

/**
 * The public receiver. The signature over the exact bytes is the only credential, and nothing is
 * read from storage before it holds. The answer names an outcome and never a run or a rule: the
 * delivery log on GitHub is read by whoever manages the App, who need not be the owner of the rule.
 */
export async function receiveGitHubWebhook(
  c: Context,
  secret: string,
  receiver: Pick<TriggerService, 'deliver'> & {
    revoke(loss: AccessLoss, body: Uint8Array): Promise<void>;
  },
): Promise<Response> {
  const signature = c.req.header('x-hub-signature-256') ?? null;
  if (!isSignatureHeader(signature)) return c.json({ error: 'invalid_signature' }, 401);
  const body = await boundedBody(c.req.raw, MAX_DELIVERY_BYTES);
  if (!body) return c.json({ error: 'payload_too_large' }, 413);
  if (!(await verifyGitHubSignature(secret, signature, body))) {
    return c.json({ error: 'invalid_signature' }, 401);
  }
  let parsed: ReturnType<typeof parseGitHubDelivery> | { ok: true; loss: AccessLoss };
  try {
    const event = c.req.header('x-github-event') ?? null;
    const text = new TextDecoder().decode(body);
    if (event === 'installation' || event === 'installation_repositories') {
      const loss = parseAccessLoss(event, text);
      if (!loss) return c.json({ outcome: 'ignored', reason: 'unsupported_action' }, 202);
      parsed = { ok: true, loss };
    } else parsed = parseGitHubDelivery(event, text);
  } catch {
    // Not logged: the error would quote the payload.
    return c.json({ error: 'invalid_payload' }, 400);
  }
  if (!parsed.ok) return c.json({ outcome: 'ignored', reason: parsed.ignored }, 202);
  try {
    const work =
      'loss' in parsed
        ? receiver.revoke(parsed.loss, body).then(() => ({ outcome: 'received' as const }))
        : receiver.deliver(parsed.delivery, body);
    // A caller that hangs up does not cut the start off where the runtime keeps work alive.
    try {
      c.executionCtx.waitUntil(work.catch(() => {}));
    } catch {
      // Node: the process outlives the request.
    }
    const result = await work;
    const reason = 'reason' in result ? { reason: result.reason } : {};
    return c.json({ outcome: result.outcome, ...reason }, result.outcome === 'refused' && result.retryable ? 503 : 202);
  } catch (error) {
    if (error instanceof TriggersUnavailable) return c.json({ error: 'not_configured', reason: error.message }, 503);
    logFailure('gateway.swarm', 'trigger_failed', error);
    return c.json({ error: 'temporarily_unavailable' }, 503);
  }
}
