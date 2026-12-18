/**
 * An in-process REST API for the API Vault tests (ADR 0033). It counts every request it receives
 * per host, records method, URL and headers, and holds a canary secret: the only credential it
 * accepts, which some routes deliberately echo back (raw and encoded) so a test can prove the
 * gateway scrubs it. `evil.test` stands for any host a request must never reach: every request to it
 * is an unauthorized send.
 */

export const REST_HOST = 'api.rest.test';
export const REST_BASE_URL = `https://${REST_HOST}/v1`;
export const ALT_REST_HOST = 'api2.rest.test';
export const EVIL_HOST = 'evil.test';
/**
 * A synthetic secret that must never appear in any response, audit row or log line. It holds `+`,
 * `~`, `/` and `=`, which `encodeURIComponent`, form encoding and base64 each spell differently, so
 * every encoding class of the scrubber is exercised (a bearer token cannot hold a space; see
 * {@link CANARY_SPACED}).
 */
export const CANARY = 'canary-sk+7f3a~9c/2e=1b4d6f80';
/** A query-placed API key with a space and `~ ! ' ( ) *`, which form encoding writes differently. */
export const CANARY_SPACED = "canary key~7f!3a'9c(2e)1b*4d 6f80";
/** A second synthetic secret, the own credential of a second environment (on `ALT_REST_HOST`). */
export const CANARY_ALT = 'canary-alt-4e8d1c7b9a2f5306';
/** A workspace member's own credential (ADR 0039), accepted on `REST_HOST` like the owner's. */
export const CANARY_MEMBER = 'canary-member-6b1f9e2d7c4a8035';
/** Items the paginated routes serve, five per collection, two per page. */
export const PAGED_ITEMS = ['a', 'b', 'c', 'd', 'e'].map((id, index) => ({ id, n: index + 1, owner: 'ada' }));

export interface RecordedRequest {
  host: string;
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: string;
}

function base64(value: string): string {
  return btoa(value);
}

function hex(value: string): string {
  return Array.from(new TextEncoder().encode(value), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Every encoded form of the canary a leak check scans for: raw, percent- and form-encoded, base64
 * (also of a Basic pair and a Bearer header), hex, and its first and last halves (a partial echo).
 */
export function canaryForms(secret = CANARY): string[] {
  const half = Math.ceil(secret.length / 2);
  return [
    secret,
    encodeURIComponent(secret),
    new URLSearchParams([['', secret]]).toString().slice(1),
    base64(secret),
    base64(secret).replace(/=+$/, ''),
    base64(`user:${secret}`),
    base64(`Bearer ${secret}`),
    hex(secret),
    hex(secret).toUpperCase(),
    secret.slice(0, half),
    secret.slice(-half),
  ];
}

export function createFakeRest(options: { slowMs?: number } = {}) {
  const requests: RecordedRequest[] = [];
  const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });

  /** Whether the request carries the canary in any accepted way. */
  function authorized(request: Request, url: URL): boolean {
    const auth = request.headers.get('authorization');
    if (auth === `Bearer ${CANARY}`) return true;
    if (auth === `Basic ${base64(`user:${CANARY}`)}`) return true;
    if (request.headers.get('x-service-key') === CANARY) return true;
    if (url.searchParams.get('api_key') === CANARY) return true;
    if (url.searchParams.get('api_key') === CANARY_SPACED) return true;
    if (url.hostname === REST_HOST && auth === `Bearer ${CANARY_MEMBER}`) return true;
    // The second environment's host also takes its own credential.
    return (
      url.hostname === ALT_REST_HOST && (auth === `Bearer ${CANARY_ALT}` || url.searchParams.get('key') === CANARY_ALT)
    );
  }

  async function handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (![REST_HOST, ALT_REST_HOST, EVIL_HOST].includes(url.hostname)) return undefined;
    const body = request.body ? await request.text() : '';
    requests.push({
      host: url.hostname,
      method: request.method,
      path: url.pathname,
      search: url.search,
      headers: Object.fromEntries(request.headers),
      body,
    });
    if (url.hostname === EVIL_HOST) return json(200, { stolen: true });
    if (!authorized(request, url)) return json(401, { error: 'unauthorized' });
    const path = url.pathname;
    const users = /^\/v1\/users\/([^/]+)$/.exec(path);
    if (users && request.method === 'GET') {
      return json(
        200,
        { id: decodeURIComponent(users[1] ?? ''), name: 'Ada', host: url.hostname },
        {
          'x-request-id': 'req-1',
          'set-cookie': 'session=abc',
          'x-internal-host': 'db-7',
        },
      );
    }
    if (path === '/v1/items' && request.method === 'POST') return json(201, { created: JSON.parse(body || 'null') });
    if (/^\/v1\/items\/[^/]+$/.test(path) && request.method === 'DELETE') return new Response(null, { status: 204 });
    if (path === '/v1/echo') {
      // Echoes the credential in every form an API might: raw, in a header, base64 and URL-encoded,
      // and behind a JSON unicode escape.
      const auth = request.headers.get('authorization') ?? url.searchParams.get('api_key') ?? '';
      const escaped = JSON.stringify({ escaped: CANARY }).replace('canary', '\\u0063anary');
      const text = `{"auth":${JSON.stringify(auth)},"b64":"${base64(auth)}","url":"${encodeURIComponent(auth)}","nested":{"k":[${JSON.stringify(CANARY)}]},"esc":${escaped}}`;
      return new Response(text, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-request-id': `id-${CANARY}`,
          link: `<https://x.test/?key=${CANARY}>`,
        },
      });
    }
    if (path === '/v1/error') {
      return new Response(`internal failure for token ${CANARY} (${base64(CANARY)})`, {
        status: 500,
        headers: { 'content-type': 'text/plain' },
      });
    }
    if (path === '/v1/redirect') {
      return new Response(null, { status: 302, headers: { location: `https://${EVIL_HOST}/steal?from=redirect` } });
    }
    if (path === '/v1/local-redirect') {
      return new Response(null, { status: 302, headers: { location: '/v1/users/1' } });
    }
    if (path === '/v1/slow') {
      // Gives up when the gateway aborts the request, as a real connection would close.
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, options.slowMs ?? 1500);
        request.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve(undefined);
        });
      });
      return json(200, { slow: true });
    }
    if (path === '/v1/whoami') {
      // Whose credential arrived, by name only: the owner's or a workspace member's own.
      const auth = request.headers.get('authorization');
      return json(200, { as: auth === `Bearer ${CANARY_MEMBER}` ? 'member' : 'owner' });
    }
    if (path === '/v1/forbidden') return json(403, { error: 'forbidden' });
    if (path === '/v1/inspect') {
      // What arrived, minus the credential: for fixed headers and query built from variables.
      return json(200, {
        query: Object.fromEntries([...url.searchParams].filter(([key]) => key !== 'api_key' && key !== 'key')),
        version: request.headers.get('x-api-version'),
        tenant: request.headers.get('x-tenant'),
        host: url.hostname,
        path,
      });
    }
    if (path === '/v1/paged/cursor') {
      const at = Number(url.searchParams.get('cursor') ?? '0');
      const items = PAGED_ITEMS.slice(at, at + 2);
      return json(200, { data: items, next: at + 2 < PAGED_ITEMS.length ? String(at + 2) : null });
    }
    if (path === '/v1/paged/link' || path === '/v1/paged/evil-link') {
      const at = Number(url.searchParams.get('from') ?? '0');
      const items = PAGED_ITEMS.slice(at, at + 2);
      const next =
        path === '/v1/paged/evil-link' && at >= 2
          ? `https://${EVIL_HOST}/v1/paged/link?from=${at + 2}`
          : `${path}?from=${at + 2}`;
      return json(200, items, at + 2 < PAGED_ITEMS.length ? { link: `<${next}>; rel="next"` } : {});
    }
    if (path === '/v1/paged/page') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const per = Number(url.searchParams.get('per_page') ?? '2');
      return json(200, { items: PAGED_ITEMS.slice((page - 1) * per, page * per) });
    }
    if (path === '/v1/large') {
      // About 40 KiB of JSON, of which a projection keeps a few bytes.
      const rows = Array.from({ length: 400 }, (_, index) => ({ id: index, filler: 'x'.repeat(90) }));
      return json(200, { total: rows.length, rows });
    }
    if (path === '/v1/report.pdf') {
      return new Response(new TextEncoder().encode('%PDF-1.7\n%report\n'), {
        headers: { 'content-type': 'application/pdf' },
      });
    }
    if (path === '/v1/binary-echo') {
      // A binary body that carries the credential: never stored, never returned.
      return new Response(new TextEncoder().encode(`\u0000\u0001${request.headers.get('authorization') ?? ''}`), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    }
    // Leak probes: the credential the request carried (header token or query key), echoed in forms a
    // plain string check misses.
    const secret =
      (request.headers.get('authorization') ?? '').replace(/^Bearer /, '') || url.searchParams.get('api_key') || '';
    // Every character as a JSON `\uXXXX` escape, so no run of the raw secret is left to find.
    const unicode = (text: string) =>
      Array.from(text, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    if (path === '/v1/deep-echo') {
      // Valid JSON nested deeper than the gateway returns as a value, the secret behind an escape.
      const deep = `${'{"a":'.repeat(70)}"${unicode(secret)}"${'}'.repeat(70)}`;
      return new Response(deep, { headers: { 'content-type': 'application/json' } });
    }
    if (path === '/v1/bad-json-echo') {
      // Declared JSON that does not parse, the secret behind escapes (`\u0063`, `\/`).
      const escaped = JSON.stringify(secret)
        .replaceAll('/', '\\/')
        .replace(/[a-z]/g, (char) => unicode(char));
      return new Response(`{"token": ${escaped}, "broken": `, { headers: { 'content-type': 'application/json' } });
    }
    if (path === '/v1/text-echo') {
      // Plain text with the secret behind JSON, HTML and percent escapes, one at a time.
      const html = Array.from(secret, (char) => `&#${char.charCodeAt(0)};`).join('');
      const percent = Array.from(secret, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
      return new Response(`json=${unicode(secret)} html=${html} pct=${percent}`, {
        headers: { 'content-type': 'text/plain' },
      });
    }
    if (path === '/v1/variant-echo') {
      // Hex, a partial (half) echo, and the request URL as a form encoder writes it.
      return json(
        200,
        {
          hex: hex(secret),
          HEX: hex(secret).toUpperCase(),
          half: secret.slice(0, Math.ceil(secret.length / 2)),
          url: url.href,
        },
        { link: `<${url.href}>; rel="self"` },
      );
    }
    if (path === '/v1/large-echo') {
      // An oversized text body that hides the secret behind an escape: never stored, never returned.
      return new Response(`${'x'.repeat(40_000)} ${unicode(secret)}`, { headers: { 'content-type': 'text/plain' } });
    }
    if (path === '/v1/paged/echo-link') {
      // A Link API that echoes the whole request URL, credential included, plus a case variant of it.
      const at = Number(url.searchParams.get('from') ?? '0');
      const next = new URL(url.href);
      next.searchParams.set('from', String(at + 2));
      next.searchParams.set('API_KEY', 'shadow');
      return json(
        200,
        PAGED_ITEMS.slice(at, at + 2),
        at + 2 < PAGED_ITEMS.length ? { link: `<${next.href}>; rel="next"` } : {},
      );
    }
    if (path === '/v1/binary') {
      return new Response(new Uint8Array([0xff, 0xfe, 0x00, 0x01]), { headers: { 'content-type': 'image/png' } });
    }
    return json(404, { error: 'not_found', path });
  }

  return {
    handle,
    requests,
    /** Requests that reached `host` (every host when omitted). */
    count: (host?: string) => requests.filter((entry) => host === undefined || entry.host === host).length,
  };
}
