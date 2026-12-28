// Every request to an app's address, in order: what kind it is, whether its source may make it, whether the
// session holds, and only then the app.
import { type Access, inTime } from './access.js';
import { requestHeaders, responseHeaders, SESSION_COOKIE, sessionCookie, TOKEN } from './headers.js';
import { enter, foreignRedirect, limited, own, refused, unreachable } from './pages.js';
import { PREVIEW_HEADERS, type PreviewAddress, type PreviewRuntime, type PreviewSession } from './runtime.js';
import { guarded } from './stream.js';
import type { Traffic } from './traffic.js';
import { join, RECHECK_MS, type Socket } from './websocket.js';

/** The encodings that the Workers runtime decodes by itself. */
const DECODED = new Set(['gzip', 'br']);

/** How long the app has to answer with its headers. */
export const FORWARD_MS = 30_000;

/** What only the Workers runtime can do, so that tests can stand in for it. */
export interface Platform {
  pair(): [client: unknown, server: Socket];
  upgrade(client: unknown, headers: Headers): Response;
}

export interface Parts {
  runtime: PreviewRuntime;
  access: Access;
  traffic: Traffic;
  platform: Platform;
}

interface Visit {
  request: Request;
  url: URL;
  preview: PreviewAddress;
  frameOrigin: string;
}

export async function serveApp(parts: Parts, visit: Visit): Promise<Response> {
  const { request, url, frameOrigin } = visit;
  // A service worker would outlive the preview and answer for it.
  if (request.headers.has('service-worker') || request.headers.get('sec-fetch-dest') === 'serviceworker') {
    return refused(frameOrigin);
  }
  if (url.pathname === '/.preview' || url.pathname.startsWith('/.preview/')) return reserved(parts, visit);
  if (request.headers.has('upgrade')) return webSocket(parts, visit);

  const site = request.headers.get('sec-fetch-site');
  const destination = request.headers.get('sec-fetch-dest');
  if (site !== 'same-origin' || !destination || ['document', 'object', 'embed'].includes(destination)) {
    return refused(frameOrigin);
  }
  // A page load has to be inside a frame, never a tab of its own.
  if (request.headers.get('sec-fetch-mode') === 'navigate' && !['iframe', 'frame'].includes(destination)) {
    return refused(frameOrigin);
  }
  return forward(parts, visit);
}

/** A visitor who goes away frees the place at once, whatever the app still does. */
function freeOnAbort(signal: AbortSignal, release: () => void): void {
  signal.addEventListener('abort', release, { once: true });
  if (signal.aborted) release();
}

/** The session of this request, asked about only when the cookie has the right shape. */
async function authorise(parts: Parts, { request, preview }: Visit) {
  const session = sessionCookie(request.headers.get('cookie'));
  const found = session ? await parts.access.check(preview, session) : null;
  return session && found ? { session, found } : null;
}

/** The only things the frame page may do here: hand over the grant, ask whether open, and load the app. */
async function reserved(parts: Parts, visit: Visit): Promise<Response> {
  const { request, url, preview, frameOrigin } = visit;
  const header = (name: string) => request.headers.get(name);
  if (header('sec-fetch-site') !== 'same-site') return refused(frameOrigin);

  if (url.pathname === '/.preview/enter') {
    // Another preview is same-site too and can send its own frame here. Only our page has this referrer.
    if (request.method !== 'GET' || header('sec-fetch-dest') !== 'iframe') return refused(frameOrigin);
    if (header('referer') !== `${frameOrigin}/` || !(await authorise(parts, visit))) return refused(frameOrigin);
    return enter(frameOrigin);
  }

  if (header('origin') !== frameOrigin || header('sec-fetch-dest') !== 'empty') return refused(frameOrigin);
  const cors = {
    'access-control-allow-origin': frameOrigin,
    'access-control-allow-credentials': 'true',
    vary: 'Origin',
  };
  if (url.pathname === '/.preview/status' && request.method === 'GET') {
    const open = (await authorise(parts, visit)) !== null;
    return own(JSON.stringify({ open }), 200, 'application/json', cors);
  }
  if (url.pathname === '/.preview/session' && request.method === 'POST') {
    const grant = await shortText(request.body);
    if (!grant || !TOKEN.test(grant)) return refused(frameOrigin);
    const answer = await inTime(() => parts.runtime.exchangeGrant(preview, grant));
    if (!answer || !TOKEN.test(answer.session)) return refused(frameOrigin);
    return own(null, 204, undefined, {
      ...cors,
      'set-cookie': `${SESSION_COOKIE}=${answer.session}; Path=/; Secure; HttpOnly; SameSite=Strict`,
    });
  }
  return refused(frameOrigin);
}

/** A body of at most 128 bytes, the longest grant. Nothing longer is read into memory. */
async function shortText(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (!body) return null;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > 128) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

function outgoing(
  visit: Visit,
  found: PreviewSession,
  body: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal,
): Request {
  const { request, url, preview } = visit;
  const headers = requestHeaders(request.headers, url.origin, found.port);
  headers.set(PREVIEW_HEADERS.runId, preview.runId);
  headers.set(PREVIEW_HEADERS.label, preview.label);
  headers.set(PREVIEW_HEADERS.domain, preview.domain);
  headers.set(PREVIEW_HEADERS.capability, found.capability);
  const init: RequestInit & { duplex: 'half' } = {
    method: request.method,
    headers,
    body,
    redirect: 'manual',
    duplex: 'half',
    ...(signal ? { signal } : {}),
  };
  return new Request(`http://localhost:${found.port}${url.pathname}${url.search}`, init);
}

async function forward(parts: Parts, visit: Visit): Promise<Response> {
  const { request, url, preview, frameOrigin } = visit;
  let allowed = await authorise(parts, visit);
  if (!allowed) return refused(frameOrigin);
  let release = parts.traffic.open(preview.label, 'requests');
  if (!release) {
    release = await parts.traffic.whenFree(preview.label, 'requests', request.signal);
    if (!release) return limited(frameOrigin);
    freeOnAbort(request.signal, release);
    // The wait may have outlasted the preview.
    allowed = await authorise(parts, visit);
    if (!allowed) {
      release();
      return refused(frameOrigin);
    }
  } else freeOnAbort(request.signal, release);
  const { session, found } = allowed;
  const rules = {
    take: (bytes: number) => parts.traffic.take(preview, found.capability, bytes),
    stillOpen: async () => (await parts.access.check(preview, session)) !== null,
    everyMs: RECHECK_MS,
  };

  let body = request.body;
  const declared = request.headers.get('content-length');
  if (body && declared !== null) {
    if (!(await rules.take(Number(declared) || 0))) {
      release();
      return limited(frameOrigin);
    }
  } else if (body) body = guarded(body, { ...rules, done: () => {} });

  const upstream = await inTime(() => parts.runtime.fetch(outgoing(visit, found, body, request.signal)), FORWARD_MS);
  const drop = () => {
    release();
    void upstream?.body?.cancel().catch(() => {});
  };
  if (!upstream || upstream.status < 200) {
    drop();
    return unreachable(frameOrigin);
  }
  const headers = responseHeaders(upstream, { host: url.host, path: url.pathname, frameOrigin, port: found.port });
  if (!headers) {
    drop();
    return foreignRedirect(frameOrigin);
  }
  // The runtime has decoded these by the time the body is read, so it must label and measure what it sends.
  if (DECODED.has(headers.get('content-encoding') ?? '')) {
    headers.delete('content-encoding');
    headers.delete('content-length');
  }
  // It passes any other encoding through, and `manual` keeps it from encoding such a body again.
  const init: ResponseInit & { encodeBody?: 'manual' } = { status: upstream.status, headers };
  if (headers.has('content-encoding')) init.encodeBody = 'manual';
  if (request.method === 'HEAD' || [204, 205, 304].includes(upstream.status) || !upstream.body) {
    drop();
    return new Response(null, init);
  }
  return new Response(guarded(upstream.body, { ...rules, done: release }), init);
}

/** Decided by the session and an `Origin` that is exactly this address, which page script cannot forge. */
async function webSocket(parts: Parts, visit: Visit): Promise<Response> {
  const { request, url, preview, frameOrigin } = visit;
  if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
    return refused(frameOrigin);
  if (request.headers.get('origin') !== url.origin) return refused(frameOrigin);
  const allowed = await authorise(parts, visit);
  if (!allowed) return refused(frameOrigin);
  const { session, found } = allowed;
  const release = parts.traffic.open(preview.label, 'webSockets');
  if (!release) return limited(frameOrigin);
  // The visitor's signal reaches the app only until the sockets are joined.
  const handshake = new AbortController();
  const giveUp = () => {
    release();
    handshake.abort();
  };
  freeOnAbort(request.signal, giveUp);

  const upstream = await inTime(() => parts.runtime.fetch(outgoing(visit, found, null, handshake.signal)), FORWARD_MS);
  const app = (upstream as (Response & { webSocket?: Socket | null }) | null)?.webSocket;
  if (upstream?.status !== 101 || !app) {
    giveUp();
    void upstream?.body?.cancel().catch(() => {});
    return unreachable(frameOrigin);
  }
  if (request.signal.aborted) {
    app.accept();
    app.close(1000);
    release();
    return unreachable(frameOrigin);
  }
  // From here on the joined sockets hold the place, until they close.
  request.signal.removeEventListener('abort', giveUp);
  const [client, server] = parts.platform.pair();
  join(server, app, {
    take: (bytes) => parts.traffic.take(preview, found.capability, bytes),
    stillOpen: async () => (await parts.access.check(preview, session)) !== null,
    done: release,
  });
  const headers = new Headers();
  const protocol = upstream.headers.get('sec-websocket-protocol');
  if (protocol) headers.set('sec-websocket-protocol', protocol);
  return parts.platform.upgrade(client, headers);
}
