import { assertPublicDestination, type DestinationPolicy } from './destination-policy.js';
import { describeTarget, SafeFetchError } from './errors.js';

export interface SafeFetchPolicy extends DestinationPolicy {
  /** Redirects followed before `too_many_redirects`. Default 3; 0 refuses every redirect. */
  maxRedirects?: number;
  /**
   * Total budget in ms for every hop plus reading the body. Streaming (SSE) responses are cut with
   * `timeout` when it elapses, so callers should reconnect. Default 60000.
   */
  timeoutMs?: number;
  /** Maximum response body bytes, counted as they stream. Default 10 MiB. */
  maxResponseBytes?: number;
  /**
   * Extra request header names that carry credentials. Every header outside a small allowlist of
   * protocol headers already counts as one (fail closed), so this only matters for names on that
   * allowlist. A request carrying a credential never follows a cross-origin redirect.
   */
  credentialHeaders?: readonly string[];
  /** Underlying fetch. Default: the global `fetch`, looked up at call time. */
  fetch?: typeof fetch;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/**
 * Headers that never carry credentials. Any other header (for example an upstream's `X-API-Key`)
 * is treated as a credential, so an unknown secret header can never ride a cross-origin redirect.
 */
const NON_CREDENTIAL_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-length',
  'content-type',
  'last-event-id',
  'mcp-method',
  'mcp-name',
  'mcp-protocol-version',
  'pragma',
  'user-agent',
]);

function positive(value: number | undefined, fallback: number, name: string, allowZero = false): number {
  const n = value ?? fallback;
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0))
    throw new RangeError(`${name} must be a positive number`);
  return n;
}

function carriesCredentials(headers: Headers, extra: readonly string[]): boolean {
  for (const [name] of headers) if (!NON_CREDENTIAL_HEADERS.has(name) || extra.includes(name)) return true;
  return false;
}

function discard(res: Response): void {
  res.body?.cancel().catch(() => undefined);
}

/**
 * Wrap a body so it errors with `response_too_large` past `maxBytes` and with the abort reason when
 * `signal` fires. Bytes are counted chunk by chunk as they flow; nothing is buffered.
 */
function limitBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
  done: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  let finished = false;
  const finish = () => {
    if (finished) return false;
    finished = true;
    signal.removeEventListener('abort', onAbort);
    done();
    return true;
  };
  let onAbort = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        if (!finish()) return;
        controller.error(signal.reason);
        reader.cancel(signal.reason).catch(() => undefined);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const { done: eof, value } = await reader.read();
        if (finished) return;
        if (eof) {
          finish();
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          finish();
          const error = new SafeFetchError('response_too_large', `response exceeded ${maxBytes} bytes`);
          controller.error(error);
          await reader.cancel(error).catch(() => undefined);
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        if (finish()) controller.error(error);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
}

/**
 * A `fetch` that refuses SSRF destinations. Every hop is checked with `assertPublicDestination`,
 * redirects are followed manually (at most `maxRedirects`, never cross-origin while the request
 * carries credentials), the whole exchange shares one timeout composed with the caller's signal, and
 * the body is capped by `Content-Length` and by a streaming byte counter. The answer's `redirected`
 * says whether a redirect led to it. Usable as the `fetch`
 * option of the MCP SDK's `StreamableHTTPClientTransport`; SSE bodies keep streaming.
 *
 * A request body is buffered once so that 307/308 redirects can resend it.
 */
export function createSafeFetch(policy: SafeFetchPolicy = {}): typeof fetch {
  const maxRedirects = Math.floor(positive(policy.maxRedirects, 3, 'maxRedirects', true));
  const timeoutMs = positive(policy.timeoutMs, 60_000, 'timeoutMs');
  const maxBytes = positive(policy.maxResponseBytes, 10 * 1024 * 1024, 'maxResponseBytes');
  const extraCredentialHeaders = (policy.credentialHeaders ?? []).map((name) => name.toLowerCase());
  const fetchImpl: typeof fetch = policy.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async (input, init) => {
    let url = await assertPublicDestination(input instanceof Request ? input.url : input, policy);
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    let method = request.method;
    let body: ArrayBuffer | null = request.body ? await request.arrayBuffer() : null;
    const withCredentials = carriesCredentials(headers, extraCredentialHeaders);

    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new SafeFetchError('timeout', `request to ${describeTarget(url)} timed out`)),
      timeoutMs,
    );
    const signal = AbortSignal.any([request.signal, deadline.signal]);
    const stopTimer = () => clearTimeout(timer);

    try {
      for (let hops = 0; ; hops++) {
        signal.throwIfAborted();
        const res = await fetchImpl(url.href, { method, headers, body, signal, redirect: 'manual' });
        const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get('location') : null;
        if (location === null) return markRedirected(capResponse(res, url, signal, stopTimer), hops > 0);
        discard(res);
        if (hops >= maxRedirects) {
          throw new SafeFetchError(
            'too_many_redirects',
            `more than ${maxRedirects} redirects from ${describeTarget(url)}`,
          );
        }
        const next = await nextHop(location, url);
        if (next.origin !== url.origin && withCredentials) {
          throw new SafeFetchError(
            'cross_origin_redirect',
            `refused credentialed redirect from ${describeTarget(url)} to ${describeTarget(next)}`,
          );
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          if (method !== 'HEAD') method = 'GET';
          body = null;
          for (const name of ['content-type', 'content-length', 'content-encoding']) headers.delete(name);
        }
        url = next;
      }
    } catch (error) {
      stopTimer();
      if (deadline.signal.aborted && !(error instanceof SafeFetchError)) throw deadline.signal.reason;
      throw error;
    }
  };

  /** Report on the answer whether a redirect led to it, as `fetch` itself does. */
  function markRedirected(res: Response, redirected: boolean): Response {
    if (res.redirected !== redirected) Object.defineProperty(res, 'redirected', { value: redirected });
    return res;
  }

  async function nextHop(location: string, base: URL): Promise<URL> {
    let next: URL;
    try {
      next = new URL(location, base);
    } catch {
      throw new SafeFetchError('blocked_destination', `invalid redirect target from ${describeTarget(base)}`);
    }
    return assertPublicDestination(next, policy);
  }

  function capResponse(res: Response, url: URL, signal: AbortSignal, stopTimer: () => void): Response {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      discard(res);
      throw new SafeFetchError('response_too_large', `${describeTarget(url)} declared ${declared} bytes`);
    }
    if (!res.body) {
      stopTimer();
      return res;
    }
    const capped = new Response(limitBody(res.body, maxBytes, signal, stopTimer), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    Object.defineProperty(capped, 'url', { value: res.url || url.href });
    return capped;
  }
}
