import { describe, expect, it } from 'vitest';
import {
  API_BASE,
  buildPath,
  classifyFailure,
  createClient,
  type FetchLike,
  outcomeUnknown,
  REFRESH_LOCK,
} from '../src/app/api.js';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function recorder(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return answer();
  };
  return { calls, fetch };
}

describe('buildPath', () => {
  it('encodes each parameter as one segment and drops empty query values', () => {
    expect(
      buildPath('/connections/{id}/tools', { id: 'a/b c' }, { limit: 50, offset: 0, empty: '', gone: undefined }),
    ).toBe('/connections/a%2Fb%20c/tools?limit=50&offset=0');
  });

  it('refuses a missing parameter instead of calling another route', () => {
    expect(() => buildPath('/connections/{id}', {})).toThrow(/id/);
    expect(() => buildPath('/connections/{id}', { id: '' })).toThrow(/id/);
  });

  it('refuses a dot segment the browser would normalize to another route', () => {
    for (const id of ['.', '..']) expect(() => buildPath('/connections/{id}/tools', { id })).toThrow(/id/);
    expect(buildPath('/connections/{id}', { id: '...' })).toBe('/connections/...');
  });
});

describe('classifyFailure', () => {
  it('maps statuses to what the console shows', () => {
    expect(classifyFailure(401, { error: 'invalid_token' }, 1).kind).toBe('signed_out');
    expect(classifyFailure(403, { error: 'insufficient_scope', message: 'needs mcp:manage' }, 1)).toMatchObject({
      kind: 'denied',
      code: 'insufficient_scope',
      message: 'needs mcp:manage',
    });
    expect(classifyFailure(404, { error: { code: 'not_found', message: 'No such connection' } }, 1).kind).toBe(
      'missing',
    );
    expect(classifyFailure(404, { error: 'observability_disabled' }, 1).kind).toBe('unavailable');
    expect(classifyFailure(503, null, 1).kind).toBe('unavailable');
    expect(classifyFailure(500, 'nonsense', 1)).toMatchObject({ kind: 'error', code: 'unknown' });
  });

  it('reads a refusal that names its code beside the message', () => {
    expect(
      classifyFailure(403, { code: 'authorization_grant_required', message: 'The SSH request could not proceed.' }, 1),
    ).toMatchObject({ code: 'authorization_grant_required', message: 'The SSH request could not proceed.' });
  });

  it('reads the retry delay from the header, then the body, then a safe default', () => {
    expect(classifyFailure(429, {}, 1, '12').retryAfter).toBe(12);
    expect(classifyFailure(429, { retryAfter: 7 }, 1, null).retryAfter).toBe(7);
    expect(classifyFailure(429, {}, 1, 'soon').retryAfter).toBe(60);
  });
});

describe('outcomeUnknown', () => {
  it('treats a lost answer, or an error page from between the browser and the gateway, as unknown', () => {
    expect(outcomeUnknown({ ...classifyFailure(500, null, 1), kind: 'offline', status: null })).toBe(true);
    expect(outcomeUnknown(classifyFailure(502, '<html>', 1))).toBe(true);
    expect(outcomeUnknown(classifyFailure(504, null, 1))).toBe(true);
  });

  it('trusts the gateway’s own refusals: they changed nothing', () => {
    expect(outcomeUnknown(classifyFailure(503, { error: 'audit_unavailable', message: 'x' }, 1))).toBe(false);
    expect(outcomeUnknown(classifyFailure(409, { error: { code: 'fingerprint_mismatch' } }, 1))).toBe(false);
    // A change that commits in several steps can fail after some of them, so internal_error is unknown.
    expect(outcomeUnknown(classifyFailure(500, { error: 'internal_error', message: 'Internal error' }, 1))).toBe(true);
    expect(outcomeUnknown(classifyFailure(503, { error: 'gateway_unavailable', message: 'x' }, 1))).toBe(false);
    expect(outcomeUnknown(classifyFailure(403, { error: 'csrf_failed', message: 'x' }, 1))).toBe(false);
  });
});

describe('createClient', () => {
  it('returns only valid Cloudflare Worker choices and waits for a second, explicit submission', async () => {
    const runtimes = ['team-preview', 'team-live'];
    const details: Record<string, unknown> = { runtimes, other: 'ignored' };
    const { fetch, calls } = recorder(() => json(400, { error: 'invalid_request', message: 'Choose one', details }));
    const client = createClient({ fetch });
    const save = () => client.post('POST /swarm/cloudflare', {}, { action: 'save' });
    const answer = await save();
    expect(!answer.ok && answer.details).toEqual({ runtimes });
    expect(calls).toHaveLength(1);
    // The selected Worker can disappear while the owner is choosing.
    details.runtimes = ['team-live'];
    expect(await save()).toMatchObject({ details: { runtimes: ['team-live'] } });
    for (const invalid of [[], ['bad.example', 'ok'], [null, 'ok'], 'string']) {
      details.runtimes = invalid;
      expect(await save()).not.toHaveProperty('details');
    }
  });

  it('treats only an explicit Cloudflare refusal before a change as a known 502 outcome', async () => {
    const { fetch } = recorder(() => json(status, { error, message: 'Verification failed', details: { applied } }));
    const client = createClient({ fetch });
    let status = 502;
    let error = 'provider_unavailable';
    let applied: unknown = false;
    const unknown = async (key: 'POST /swarm/cloudflare' | 'POST /swarm/providers' = 'POST /swarm/cloudflare') => {
      const result = await client.post(key, {}, { action: 'test' });
      return !result.ok && outcomeUnknown(result);
    };
    expect(await unknown()).toBe(false);
    expect(await unknown('POST /swarm/providers')).toBe(true);
    for (applied of [true, 'false', undefined]) expect(await unknown()).toBe(true);
    applied = false;
    status = 503;
    expect(await unknown()).toBe(true);
    status = 502;
    error = 'internal_error';
    expect(await unknown()).toBe(true);
  });

  it('reads documented routes through the console proxy, same-origin and uncached', async () => {
    const { calls, fetch } = recorder(() => json(200, { items: [] }));
    const client = createClient({ fetch, now: () => 5 });
    const answer = await client.get('GET /connections/{id}/tools', { id: 'c1' }, { limit: 50 });
    expect(answer).toEqual({ ok: true, data: { items: [] }, status: 200, receivedAt: 5 });
    expect(calls[0]?.url).toBe(`${API_BASE}/connections/c1/tools?limit=50`);
    expect(calls[0]?.init).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store' });
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBeNull();
  });

  it('sends the in-memory CSRF token on changes and never retries one', async () => {
    const { calls, fetch } = recorder(() => {
      throw new TypeError('network down');
    });
    const client = createClient({ fetch, csrf: () => 'csrf-1' });
    const answer = await client.post('POST /connections/{id}/test', { id: 'c1' });
    expect(answer).toMatchObject({ ok: false, kind: 'offline', status: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API_BASE}/connections/c1/test`);
    expect(new Headers(calls[0]?.init?.headers).get('x-console-csrf')).toBe('csrf-1');
  });

  it('reads the sign-in options from the console session route', async () => {
    const { calls, fetch } = recorder(() => json(200, { authorizationServer: true }));
    const answer = await createClient({ fetch }).signInOptions();
    expect(answer).toMatchObject({ ok: true, data: { authorizationServer: true } });
    expect(calls[0]?.url).toBe('/console/session/options');
  });

  it('signs out with the CSRF token and signs in with the token only in the body', async () => {
    const { calls, fetch } = recorder(() => json(200, { session: {} }));
    const client = createClient({ fetch, csrf: () => 'csrf-2' });
    await client.signIn('secret-token');
    await client.signOut();
    expect(calls[0]?.url).toBe('/console/session');
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ token: 'secret-token' }));
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBeNull();
    expect(calls[1]?.init?.method).toBe('DELETE');
    expect(new Headers(calls[1]?.init?.headers).get('x-console-csrf')).toBe('csrf-2');
  });

  it('sends a partial update as PATCH with the CSRF token and the body, once', async () => {
    const { calls, fetch } = recorder(() => json(200, { tool: {} }));
    const client = createClient({ fetch, csrf: () => 'csrf-3' });
    await client.patch('PATCH /connections/{id}/tools/{name}', { id: 'c1', name: 'search docs' }, { enabled: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API_BASE}/connections/c1/tools/search%20docs`);
    expect(calls[0]?.init?.method).toBe('PATCH');
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ enabled: false }));
    expect(new Headers(calls[0]?.init?.headers).get('x-console-csrf')).toBe('csrf-3');
  });

  it('reports an unparseable answer without inventing data', async () => {
    const { fetch } = recorder(() => new Response('<html>gateway error</html>', { status: 502 }));
    const answer = await createClient({ fetch }).get('GET /capabilities');
    expect(answer).toMatchObject({ ok: false, kind: 'error', status: 502, code: 'unknown' });
  });
});

describe('the file of a run', () => {
  it('is returned byte by byte, whatever type it claims', async () => {
    const sent = new Uint8Array([0x7b, 0xff, 0x00, 0x7d]);
    const { fetch, calls } = recorder(() => new Response(sent, { headers: { 'content-type': 'application/json' } }));
    const answer = await createClient({ fetch }).file('run/1', 'art 1');
    expect(answer.ok && [...new Uint8Array(answer.data)]).toEqual([...sent]);
    expect(calls[0]?.url).toBe(`${API_BASE}/swarm/runs/run%2F1/files/art%201`);
  });

  it('is refused in words, never handed over as a file', async () => {
    const { fetch } = recorder(() => json(410, { error: 'content_deleted', message: 'Its time was over' }));
    expect(await createClient({ fetch }).file('run_1', 'art_1')).toMatchObject({
      ok: false,
      status: 410,
      code: 'content_deleted',
      message: 'Its time was over',
    });
  });
});

describe('an answer that breaks off', () => {
  const cutOff = (status: number) =>
    new Response(new ReadableStream({ start: (stream) => stream.error(new Error('cut off')) }), { status });

  it('is no answer when it was a success, and still a refusal by its status otherwise', async () => {
    const read = (status: number) => createClient({ fetch: async () => cutOff(status) }).get('GET /swarm/controls');
    expect(await read(200)).toMatchObject({ ok: false, kind: 'offline', code: 'no_answer' });
    expect(await read(403)).toMatchObject({ ok: false, kind: 'denied', status: 403 });
  });
});

describe('session renewal', () => {
  /** A fake gateway whose session needs renewing until POST /console/session/refresh succeeds. */
  function gateway(options: { renewedElsewhere?: boolean; refreshStatus?: number } = {}) {
    let renewed = options.renewedElsewhere ?? false;
    const calls: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (url === '/console/session') {
        return json(200, { session: { csrf: 'csrf-1', refreshRequired: !renewed } });
      }
      if (url === '/console/session/refresh') {
        expect(new Headers(init?.headers).get('x-console-csrf')).toBe('csrf-1');
        const status = options.refreshStatus ?? 200;
        if (status === 200) renewed = true;
        return status === 200 ? json(200, { session: {} }) : json(status, { error: 'no_session' });
      }
      return renewed ? json(200, { items: [] }) : json(401, { error: 'session_refresh_required' });
    };
    const locked: string[] = [];
    const locks = {
      request: (async (name: string, callback: () => Promise<unknown>) => {
        locked.push(name);
        return callback();
      }) as unknown as LockManager['request'],
    };
    return { calls, fetch, locks, locked };
  }

  it('renews once under the shared Web Lock and retries the request', async () => {
    const g = gateway();
    const client = createClient({ fetch: g.fetch, locks: g.locks });
    const [a, b] = await Promise.all([client.get('GET /connections'), client.get('GET /connections')]);
    expect(a.ok && b.ok).toBe(true);
    expect(g.locked).toEqual([REFRESH_LOCK]);
    expect(g.calls.filter((c) => c === 'POST /console/session/refresh')).toHaveLength(1);
  });

  it('does not renew again when another tab already did', async () => {
    const g = gateway({ renewedElsewhere: true });
    let first = true;
    // This request left with the old cookie; by the time it holds the lock, another tab renewed.
    const fetch: FetchLike = async (url, init) => {
      if (first && url.startsWith(API_BASE)) {
        first = false;
        return json(401, { error: 'session_refresh_required' });
      }
      return g.fetch(url, init);
    };
    expect((await createClient({ fetch, locks: g.locks }).get('GET /connections')).ok).toBe(true);
    expect(g.calls).toEqual(['GET /console/session', `GET ${API_BASE}/connections`]);
  });

  it('reports a refused renewal as signed out without retrying', async () => {
    const g = gateway({ refreshStatus: 401 });
    const answer = await createClient({ fetch: g.fetch, locks: null }).get('GET /connections');
    expect(answer).toMatchObject({ ok: false, kind: 'signed_out', code: 'no_session' });
    expect(g.calls.filter((c) => c === `GET ${API_BASE}/connections`)).toHaveLength(1);
  });
});
