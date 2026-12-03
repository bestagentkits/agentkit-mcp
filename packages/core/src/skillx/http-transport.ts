/**
 * One SkillX GET under the source contract HTTP rules (section 5) and status mapping (section 7):
 * HTTPS to the configured origin only, no redirect followed, byte caps enforced while reading, a
 * per-attempt timeout, and retries only on 429, 5xx and network faults. The bearer token, when
 * present, is sent only as `Authorization` to the configured origin and never appears in an error.
 */
import { SkillxError } from './errors.js';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
export type SleepLike = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface TransportConfig {
  fetch: FetchLike;
  origin: string;
  sleep: SleepLike;
  random: () => number;
}

export interface GetRequest {
  path: string;
  /** Body cap in bytes. */
  limit: number;
  attempts: number;
  timeoutMs: number;
  token: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface HttpAnswer {
  body: Uint8Array;
  headers: Headers;
}

export const ERROR_BODY_CAP = 64 * 1024;
const MAX_RETRY_AFTER_S = 10;
const BASE_BACKOFF_MS = 250;
const SKILLX_HEADER = /^x-skillx-/i;
const ERROR_CODE_PATTERN = /^[a-z0-9._-]{1,64}$/;
const TLS_FAILURE = /CERT|TLS|SSL|ALTNAME|SELF_SIGNED|VERIFY|ISSUER|^EPROTO$/i;

interface Outcome {
  answer?: HttpAnswer;
  error?: SkillxError;
  retry?: boolean;
  afterMs?: number;
}

export async function skillxGet(config: TransportConfig, rq: GetRequest): Promise<HttpAnswer> {
  for (let attempt = 1; ; attempt++) {
    const outcome = await attemptOnce(config, rq);
    if (outcome.answer) return outcome.answer;
    const error = outcome.error ?? new SkillxError('source.untrusted', 'no answer');
    if (!outcome.retry || attempt >= rq.attempts) throw error;
    const backoff = BASE_BACKOFF_MS * 2 ** (attempt - 1);
    await config.sleep(outcome.afterMs ?? backoff / 2 + config.random() * (backoff / 2), rq.signal);
  }
}

function redact(text: string, token: string | undefined): string {
  return token ? text.split(token).join('[redacted]') : text;
}

async function attemptOnce(config: TransportConfig, rq: GetRequest): Promise<Outcome> {
  rq.signal?.throwIfAborted();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, rq.timeoutMs);
  const onAbort = () => controller.abort(rq.signal?.reason);
  rq.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const headers: Record<string, string> = { accept: '*/*', 'accept-encoding': 'identity' };
    if (rq.token) headers.authorization = `Bearer ${rq.token}`;
    let response: Response;
    try {
      response = await config.fetch(config.origin + rq.path, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (err) {
      return transportFailure(err, rq, timedOut);
    }
    try {
      return await readResponse(response, rq);
    } catch (err) {
      if (err instanceof SkillxError) return { error: err };
      return transportFailure(err, rq, timedOut);
    }
  } finally {
    clearTimeout(timer);
    rq.signal?.removeEventListener('abort', onAbort);
  }
}

function transportFailure(err: unknown, rq: GetRequest, timedOut: boolean): Outcome {
  // A caller cancellation is not a source answer: it carries no contract code and never falls back.
  if (rq.signal?.aborted) throw rq.signal.reason;
  if (timedOut) return { error: new SkillxError('source.offline', 'SkillX request timed out'), retry: true };
  const cause = (err as { cause?: { code?: unknown } } | undefined)?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  if (TLS_FAILURE.test(code) && !/TIMEOUT/i.test(code)) {
    return { error: new SkillxError('source.untrusted', `TLS verification failed (${code})`) };
  }
  const detail = redact(err instanceof Error ? err.message : String(err), rq.token);
  return {
    error: new SkillxError('source.offline', `network failure: ${detail}${code ? ` (${code})` : ''}`),
    retry: true,
  };
}

async function readResponse(response: Response, rq: GetRequest): Promise<Outcome> {
  const status = response.status;
  if (response.type === 'opaqueredirect' || status === 0 || (status >= 300 && status < 400 && status !== 304)) {
    await response.body?.cancel();
    return { error: new SkillxError('source.untrusted', `SkillX answered a redirect (${status}); none is followed`) };
  }
  const conflict = conflictingHeader(response.headers);
  if (conflict) {
    await response.body?.cancel();
    return { error: new SkillxError('source.untrusted', `header ${conflict} is repeated with differing values`) };
  }
  if (status !== 200) return statusFailure(response, rq);
  return { answer: { body: await readCapped(response, rq.limit), headers: response.headers } };
}

/** The first X-SkillX-* header that a server repeated with differing values (fetch joins repeats with ", "). */
export function conflictingHeader(headers: Headers): string | undefined {
  for (const [name, value] of headers) {
    if (!SKILLX_HEADER.test(name)) continue;
    const parts = value.split(/,\s*/);
    if (parts.some((p) => p !== parts[0])) return name;
  }
  return undefined;
}

/** Read a body under `limit` bytes; over the cap or shorter than declared is `source.untrusted`. */
export async function readCapped(response: Response, limit: number): Promise<Uint8Array> {
  const declared = response.headers.get('content-length');
  const declaredSize = declared !== null && /^\d+$/.test(declared) ? Number(declared) : undefined;
  if (declaredSize !== undefined && declaredSize > limit) {
    await response.body?.cancel();
    throw new SkillxError('source.untrusted', 'response body exceeds its size cap');
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel();
        throw new SkillxError('source.untrusted', 'response body exceeds its size cap');
      }
      chunks.push(value);
    }
  }
  const identityEncoded = !response.headers.get('content-encoding');
  if (identityEncoded && declaredSize !== undefined && total !== declaredSize) {
    throw new SkillxError('source.untrusted', 'response body is shorter than declared');
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

async function statusFailure(response: Response, rq: GetRequest): Promise<Outcome> {
  const status = response.status;
  let code = '';
  try {
    const body = await readCapped(response, ERROR_BODY_CAP);
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { error?: { code?: unknown } };
    if (typeof parsed?.error?.code === 'string') code = parsed.error.code;
  } catch (err) {
    const overCap = err instanceof SkillxError && err.code === 'source.untrusted';
    if (overCap && status !== 403) {
      return {
        error: new SkillxError('source.untrusted', `SkillX answered ${status} with an error body over its cap`),
      };
    }
  }
  const detail = `SkillX answered ${status}${ERROR_CODE_PATTERN.test(code) ? ` ${code}` : ''}`;
  if (status === 401)
    return { error: new SkillxError('source.unauthorized', `${detail}: the configured token was refused`) };
  if (status === 403 && (code === 'release_quarantined' || code === 'publisher_revoked')) {
    return { error: new SkillxError('source.revoked', detail) };
  }
  if (status === 403) {
    const hint = rq.token ? '' : '; no SkillX credential was sent';
    return { error: new SkillxError('source.unauthorized', `${detail}${hint}`) };
  }
  if (status === 404) {
    const hint = rq.token ? '; it may be outside the token entitlements' : '; a private release needs a SkillX token';
    return { error: new SkillxError('source.not_found', `${detail}: no such release is visible${hint}`) };
  }
  if (status === 410) return { error: new SkillxError('source.revoked', detail) };
  if (status === 429 || (status >= 500 && status <= 599)) return retryable(response, detail);
  return { error: new SkillxError('source.untrusted', `${detail}: unexpected status`) };
}

function retryable(response: Response, detail: string): Outcome {
  const hint = response.headers.get('retry-after');
  if (hint === null) return { error: new SkillxError('source.offline', detail), retry: true };
  const secs = /^\d+$/.test(hint) ? Number(hint) : Number.NaN;
  if (!(secs <= MAX_RETRY_AFTER_S)) {
    const error = new SkillxError('source.offline', `${detail}: retry hint exceeds the ${MAX_RETRY_AFTER_S}s cap`, {
      retryAfter: hint,
    });
    return { error };
  }
  return { error: new SkillxError('source.offline', detail, { retryAfter: hint }), retry: true, afterMs: secs * 1000 };
}

/** Default sleep that honors a caller cancellation. */
export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
