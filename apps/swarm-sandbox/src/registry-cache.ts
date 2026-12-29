/** Only the broker writes this cache. No directory, install script output or guest-provided bytes are accepted. */
export interface RegistryCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, value: Response): Promise<void>;
}

export const LOCKED_NPM = 'npm-ci-v1';
export const npmTarball =
  /^https:\/\/registry\.npmjs\.org\/(?:@[a-zA-Z0-9._~-]+\/)?[a-zA-Z0-9._~-]+\/-\/[a-zA-Z0-9._~-]+\.tgz$/;
const validPin = /^sha512-[A-Za-z0-9+/]{86}==$/;
const MAX_BYTES = 2 * 1024 * 1024;

/** Fails closed even on a corrupt cache hit, a short response or a lying Content-Length. */
async function checked(response: Response, pin: string) {
  const size = Number(response.headers.get('content-length'));
  if (
    response.status !== 200 ||
    !Number.isSafeInteger(size) ||
    !(size > 0 && size <= MAX_BYTES) ||
    !response.body ||
    response.headers.has('set-cookie') ||
    response.headers.has('content-encoding') ||
    /private|no-store|no-cache/i.test(response.headers.get('cache-control') ?? '')
  ) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  const reader = response.body.getReader();
  const body = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (offset + part.value.byteLength > size) {
        void reader.cancel().catch(() => {});
        return;
      }
      body.set(part.value, offset);
      offset += part.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== size) return;
  const digest = await crypto.subtle.digest('SHA-512', body);
  if (pin !== 'sha512-' + btoa(String.fromCharCode(...new Uint8Array(digest)))) return;
  return new Response(body, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(size),
      'cache-control': 'public, max-age=900',
    },
  });
}

/** Called only after the broker accepted this request. An unpinned legacy install skips reuse. */
export async function registryRead(
  request: Request,
  scope: string | undefined,
  download: (request: Request) => Promise<Response>,
  store: () => Promise<RegistryCache>,
  pin?: string,
) {
  if (pin === undefined) return download(request);
  const rejected = () => new Response('Registry download refused', { status: 403 });
  if (request.method !== 'GET' || request.headers.has('range') || !npmTarball.test(request.url) || !validPin.test(pin))
    return rejected();
  const cache = scope && /^[a-f0-9]{64}$/.test(scope) ? await store().catch(() => null) : null;
  const key = new Request(request.url + '?ak-scope=' + scope);
  const cached = await cache?.match(key).catch(() => undefined);
  if (cached) {
    const hit = await checked(cached, pin).catch(() => undefined);
    if (hit) return hit;
  }
  if (request.signal.aborted) return rejected();
  const response = await download(new Request(request.url, { redirect: 'manual', signal: request.signal }));
  const safe = await checked(response, pin);
  if (!safe || request.signal.aborted) return rejected();
  if (cache) await cache.put(key, safe.clone()).catch(() => {});
  return safe;
}
