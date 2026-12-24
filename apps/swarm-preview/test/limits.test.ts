import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FORWARD_MS } from '../src/app.js';
import { PREVIEW_LIMITS } from '../src/runtime.js';
import { Traffic } from '../src/traffic.js';
import { appOrigin, CAPABILITY, cookie, DOMAIN, FakeSocket, own, RUN, setup } from './support/fakes.js';

// Taken before the timers are faked. Checking an address is real cryptography and takes real turns.
const turn = globalThis.setImmediate;
const nextTurn = () => new Promise((resolve) => turn(resolve));

/** Lets time pass until the work is done. */
async function elapse<T>(work: Promise<T>): Promise<T> {
  let done = false;
  void work.finally(() => {
    done = true;
  });
  while (!done) {
    await nextTurn();
    await vi.advanceTimersByTimeAsync(20);
  }
  return work;
}

/** Lets requests get as far as they can without any time passing. */
async function arrive(times = 50) {
  for (let i = 0; i < times; i++) await nextTurn();
}

/** As `arrive`, for as many turns as it takes. Bounded, so that a failure shows and does not hang. */
async function until(done: () => boolean) {
  for (let i = 0; i < 10_000 && !done(); i++) await nextTurn();
}

const endless = () => new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }));

const handshake = (url: string, headers: Record<string, string> = {}) =>
  new Request(`${url}/hmr`, {
    headers: { upgrade: 'websocket', origin: url, cookie, 'sec-websocket-protocol': 'vite-hmr', ...headers },
  });

function withSockets() {
  const parts = setup();
  const apps: FakeSocket[] = [];
  parts.runtime.app = () => {
    const app = new FakeSocket();
    apps.push(app);
    return { status: 101, webSocket: app, headers: new Headers({ 'sec-websocket-protocol': 'vite-hmr' }) } as never;
  };
  return { ...parts, apps };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('limits', () => {
  it('serves 60 requests that arrive together, 20 at a time', async () => {
    const { handle, runtime } = setup();
    const url = `${await appOrigin()}/`;
    let running = 0;
    let most = 0;
    runtime.app = async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 500));
      running--;
      return new Response(null, { status: 204 });
    };
    const answers = Promise.all(Array.from({ length: 60 }, () => handle(own(url))));
    expect((await elapse(answers)).map((answer) => answer.status)).toEqual(Array(60).fill(204));
    expect(most).toBe(PREVIEW_LIMITS.requests);
  });

  it('lets no more than 100 requests wait for a place', async () => {
    const { handle, runtime } = setup();
    const url = `${await appOrigin()}/`;
    runtime.app = endless;
    for (let i = 0; i < PREVIEW_LIMITS.requests; i++) await handle(own(url));
    let answered = 0;
    const waiting = Array.from({ length: 101 }, () =>
      handle(own(url)).then((r) => {
        answered++;
        return r.status;
      }),
    );
    await until(() => answered === 1);
    expect(answered).toBe(1);
    expect(await elapse(Promise.all(waiting))).toEqual(Array(101).fill(429));
  });

  it('asks again about the preview after a wait', async () => {
    const { handle, runtime, clock } = setup();
    const url = `${await appOrigin()}/`;
    runtime.app = endless;
    const open = [];
    for (let i = 0; i < PREVIEW_LIMITS.requests; i++) open.push(await handle(own(url)));
    const waiting = handle(own(url));
    await arrive();
    runtime.open = false;
    clock.now += 5_000;
    await open[0]?.body?.cancel();
    expect((await elapse(waiting)).status).toBe(404);
    expect(runtime.forwarded).toHaveLength(PREVIEW_LIMITS.requests);
  });

  it('frees the place of a request that the visitor gave up, and tells the app', async () => {
    const { handle, runtime } = setup();
    const url = `${await appOrigin()}/`;
    runtime.app = () => new Promise(() => {});
    const visitors = Array.from({ length: PREVIEW_LIMITS.requests }, () => new AbortController());
    for (const visitor of visitors) void handle(own(url, { signal: visitor.signal }));
    await until(() => runtime.forwarded.length === PREVIEW_LIMITS.requests);
    expect(runtime.forwarded).toHaveLength(PREVIEW_LIMITS.requests);
    for (const visitor of visitors) visitor.abort();
    expect(runtime.forwarded.every((request) => request.signal.aborted)).toBe(true);
    runtime.app = () => new Response(null, { status: 204 });
    expect((await elapse(handle(own(url)))).status).toBe(204);
  });

  it('frees the place of a visitor who leaves while the preview is asked about again', async () => {
    const { handle, runtime, clock } = setup();
    const url = `${await appOrigin()}/`;
    runtime.app = endless;
    const open = [];
    for (let i = 0; i < PREVIEW_LIMITS.requests; i++) open.push(await handle(own(url)));
    const visitor = new AbortController();
    void handle(own(url, { signal: visitor.signal }));
    await arrive();
    clock.now += 5_000;
    runtime.silent = true;
    const asked = runtime.checks.length;
    await open[0]?.body?.cancel();
    await vi.advanceTimersByTimeAsync(50);
    await until(() => runtime.checks.length > asked);
    visitor.abort();
    runtime.silent = false;
    // No time passes, so the unanswered question cannot have run out.
    let status = 0;
    void handle(own(url)).then((response) => {
      status = response.status;
    });
    await until(() => status !== 0);
    expect(status).toBe(200);
  });

  it('does not let a lost reservation of another request block the next one', async () => {
    const { runtime } = setup();
    let lateGrant: (granted: boolean) => void = () => {};
    let newGrant: (granted: boolean) => void = () => {};
    let asked = 0;
    runtime.reserveTraffic = () =>
      new Promise((resolve) => {
        if (++asked === 1) lateGrant = resolve;
        else newGrant = resolve;
      });
    const traffic = new Traffic(runtime, () => 0);
    const preview = { runId: RUN, label: 'label', domain: DOMAIN };
    void traffic.take(preview, CAPABILITY, 1);
    // As when the first request is cancelled: its timers never run.
    vi.clearAllTimers();
    const next = traffic.take(preview, CAPABILITY, 1);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(asked).toBe(2);
    // The old answer comes after all. It counts, once, and leaves the newer reservation in place.
    lateGrant(true);
    await arrive();
    const third = traffic.take(preview, CAPABILITY, PREVIEW_LIMITS.portionBytes + 1);
    await arrive();
    expect(asked).toBe(2);
    newGrant(true);
    expect([await next, await third]).toEqual([true, true]);
    // Two portions were granted, so another whole one has to be asked for.
    const rest = traffic.take(preview, CAPABILITY, PREVIEW_LIMITS.portionBytes);
    expect(asked).toBe(3);
    newGrant(false);
    expect(await rest).toBe(false);
  });

  it('refuses after a second reservation that never settles', async () => {
    const { runtime } = setup();
    let asked = 0;
    runtime.reserveTraffic = () => {
      asked++;
      return new Promise(() => {});
    };
    const traffic = new Traffic(runtime, () => 0);
    const preview = { runId: RUN, label: 'label', domain: DOMAIN };
    expect(await elapse(traffic.take(preview, CAPABILITY, 1))).toBe(false);
    void traffic.take(preview, CAPABILITY, 1);
    vi.clearAllTimers();
    expect(await elapse(traffic.take(preview, CAPABILITY, 1))).toBe(false);
    expect(asked).toBe(3);
  });

  it('allows 20 requests at once and frees a place when one ends', async () => {
    const { handle, runtime } = setup();
    const url = `${await appOrigin()}/`;
    runtime.app = endless;
    const open = [];
    for (let i = 0; i < PREVIEW_LIMITS.requests; i++) open.push(await handle(own(url)));
    expect((await elapse(handle(own(url)))).status).toBe(429);
    await open[0]?.body?.cancel();
    expect((await handle(own(url))).status).toBe(200);
  });

  it('stops at the traffic the runtime grants, in both directions', async () => {
    const { handle, runtime } = setup();
    const url = `${await appOrigin()}/`;
    runtime.budget = 0;
    const response = await handle(own(url));
    await expect(response.text()).rejects.toThrow();
    const upload = await handle(own(url, { method: 'POST', body: 'x', headers: { 'content-length': '1' } }));
    expect(upload.status).toBe(429);
    expect(runtime.forwarded).toHaveLength(1);
  });

  it('never passes more than 200 MB for one preview', async () => {
    const { handle, runtime } = setup();
    const url = `${await appOrigin()}/`;
    const headers = { 'content-length': String(PREVIEW_LIMITS.totalBytes + 1) };
    expect((await handle(own(url, { method: 'POST', body: 'x', headers }))).status).toBe(429);
    expect(runtime.reserved).toBe(0);
  });

  it('ends a long response soon after a close', async () => {
    const { handle, runtime, clock } = setup();
    runtime.app = endless;
    const response = await handle(own(`${await appOrigin()}/events`));
    const read = expect(response.text()).rejects.toThrow('closed');
    runtime.open = false;
    clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    await read;
  });
});

describe('WebSockets', () => {
  it('refuses a handshake without this exact origin or without a session', async () => {
    const { handle, runtime } = withSockets();
    const url = await appOrigin();
    const wrong: Record<string, string>[] = [
      { origin: await appOrigin(2) },
      { origin: `${url}.evil.example` },
      { origin: 'null' },
      { cookie: '' },
      { upgrade: 'h2c' },
    ];
    for (const headers of wrong) {
      expect((await handle(handshake(url, headers))).status, JSON.stringify(headers)).toBe(404);
    }
    expect(runtime.forwarded).toEqual([]);
  });

  it('decides by origin and session, without Sec-Fetch-Site, and passes messages in order', async () => {
    const { handle, runtime, apps, sockets } = withSockets();
    const response = await handle(handshake(await appOrigin()));
    expect([response.status, response.headers.get('sec-websocket-protocol')]).toEqual([101, 'vite-hmr']);
    expect(runtime.forwarded[0]?.headers.get('origin')).toBe('http://localhost:5173');
    const [visitor = new FakeSocket(), app = new FakeSocket()] = [sockets[0], apps[0]];
    visitor.emit('message', { data: 'one' });
    visitor.emit('message', { data: 'two' });
    app.emit('message', { data: 'three' });
    await vi.advanceTimersByTimeAsync(0);
    expect([app.sent, visitor.sent]).toEqual([['one', 'two'], ['three']]);
  });

  it('closes both sides within 30 seconds of a close', async () => {
    const { handle, runtime, apps, sockets, clock } = withSockets();
    await handle(handshake(await appOrigin()));
    await vi.advanceTimersByTimeAsync(19_000);
    runtime.open = false;
    expect(sockets[0]?.closed).toBeNull();
    clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect([sockets[0]?.closed?.code, apps[0]?.closed?.code]).toEqual([1008, 1008]);
  });

  it('closes both sides when the runtime stops answering', async () => {
    const { handle, runtime, sockets, clock } = withSockets();
    await handle(handshake(await appOrigin()));
    runtime.silent = true;
    clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets[0]?.closed?.code).toBe(1008);
  });

  it('closes when no traffic is left', async () => {
    const { handle, runtime, apps, sockets } = withSockets();
    await handle(handshake(await appOrigin()));
    runtime.budget = 0;
    sockets[0]?.emit('message', { data: 'x' });
    await vi.advanceTimersByTimeAsync(0);
    expect([apps[0]?.sent, apps[0]?.closed?.code]).toEqual([[], 1008]);
  });

  it('frees the places of handshakes that the visitor gave up, and tells the app', async () => {
    const { handle, runtime } = withSockets();
    const url = await appOrigin();
    const answering = runtime.app;
    runtime.app = () => new Promise(() => {});
    const visitors = Array.from({ length: PREVIEW_LIMITS.webSockets }, () => new AbortController());
    for (const visitor of visitors) void handle(new Request(handshake(url), { signal: visitor.signal }));
    await until(() => runtime.forwarded.length === PREVIEW_LIMITS.webSockets);
    for (const visitor of visitors) visitor.abort();
    expect(runtime.forwarded.map((request) => request.signal.aborted)).toEqual([true, true, true, true]);
    runtime.app = answering;
    expect((await handle(handshake(url))).status).toBe(101);
  });

  it('closes the socket of an app that answers after the visitor left', async () => {
    const { handle, runtime, apps, sockets } = withSockets();
    const url = await appOrigin();
    const answering = runtime.app;
    const visitor = new AbortController();
    runtime.app = (request) => {
      visitor.abort();
      return answering(request);
    };
    const response = await handle(new Request(handshake(url), { signal: visitor.signal }));
    expect(response.status).toBe(502);
    expect([apps[0]?.accepted, apps[0]?.closed?.code, sockets.length]).toEqual([true, 1000, 0]);
    runtime.app = answering;
    for (let i = 0; i < PREVIEW_LIMITS.webSockets; i++) {
      expect((await handle(handshake(url))).status).toBe(101);
    }
  });

  it('keeps the place of a joined socket until it closes, whatever the handshake signal does', async () => {
    const { handle } = withSockets();
    const url = await appOrigin();
    const visitor = new AbortController();
    for (let i = 0; i < PREVIEW_LIMITS.webSockets; i++) {
      await handle(new Request(handshake(url), { signal: visitor.signal }));
    }
    visitor.abort();
    expect((await handle(handshake(url))).status).toBe(429);
  });

  it('no longer cancels the request to the app when the signal aborts after the join', async () => {
    const { handle, runtime } = withSockets();
    const visitor = new AbortController();
    const response = await handle(new Request(handshake(await appOrigin()), { signal: visitor.signal }));
    expect(response.status).toBe(101);
    visitor.abort();
    expect(runtime.forwarded[0]?.signal.aborted).toBe(false);
  });

  it('cancels the request to the app when the handshake is given up after 30 seconds', async () => {
    const { handle, runtime } = withSockets();
    runtime.app = () => new Promise(() => {});
    const response = handle(handshake(await appOrigin()));
    await until(() => runtime.forwarded.length === 1);
    await vi.advanceTimersByTimeAsync(FORWARD_MS - 1);
    expect(runtime.forwarded[0]?.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await response).status).toBe(502);
    expect(runtime.forwarded[0]?.signal.aborted).toBe(true);
  });

  it('allows 4 at once and frees a place on close', async () => {
    const { handle, sockets } = withSockets();
    const url = await appOrigin();
    for (let i = 0; i < PREVIEW_LIMITS.webSockets; i++) await handle(handshake(url));
    expect((await handle(handshake(url))).status).toBe(429);
    sockets[0]?.emit('close', { code: 1005, reason: '' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[0]?.closed?.code).toBe(1000);
    expect((await handle(handshake(url))).status).toBe(101);
  });
});
