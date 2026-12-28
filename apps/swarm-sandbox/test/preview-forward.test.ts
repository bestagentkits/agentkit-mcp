import { describe, expect, it } from 'vitest';
import { FORWARD_LIMITS, PreviewForwarder, type Socket, type VisitTarget } from '../src/preview-forward.js';

const quick = { ...FORWARD_LIMITS, waitMs: 300, pausedMs: 250, answerMs: 300, recheckMs: 50 };

class FakeSocket implements Socket {
  readonly sent: (string | ArrayBuffer)[] = [];
  closed: number | null = null;
  private readonly listeners = new Map<string, (event: { data: string; code: number }) => void>();
  accept() {}
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close(code = 1000) {
    this.closed = code;
  }
  addEventListener(type: string, listener: (event: { data: string; code: number }) => void) {
    this.listeners.set(type, listener);
  }
  say(data: string) {
    this.listeners.get('message')?.({ data, code: 0 });
  }
}

function forwarder(reply: (url: string) => Promise<Response & { webSocket?: Socket }> | Response) {
  const urls: string[] = [];
  const servers: FakeSocket[] = [];
  const state: { target: VisitTarget } = { target: 5173 };
  const made = new PreviewForwarder(
    {
      connect: async (_port, url, init) => {
        urls.push(url);
        const answer = reply(url);
        const late = new Promise<never>((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
        return Promise.race([answer, late]);
      },
      pair: () => {
        const server = new FakeSocket();
        servers.push(server);
        // The real answer is a 101, which this runtime cannot build.
        return { server, answer: () => new Response(null, { status: 200 }) };
      },
    },
    () => quick,
  );
  const visit = (path = '/', init?: RequestInit) => {
    const request = new Request(`https://preview.invalid${path}`, init);
    return made.fetch(request, new Headers(request.headers), async () => state.target);
  };
  return { visit, urls, servers, state };
}

const open = () => new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }));

describe('visits to a preview server', () => {
  it('reach only the port of the server, with path and query', async () => {
    const { visit, urls } = forwarder(() => new Response('hello'));
    const answer = await visit('/a/b?c=1');
    expect(await answer.text()).toBe('hello');
    expect(urls).toEqual(['http://localhost:5173/a/b?c=1']);
  });

  it('are refused once the server is closed, and held back while it is saved', async () => {
    const { visit, state, urls } = forwarder(() => new Response('hello'));
    state.target = null;
    expect((await visit()).status).toBe(410);
    state.target = 'paused';
    const kept = await visit();
    expect(kept.status).toBe(503);
    expect(kept.headers.get('retry-after')).toBe('2');
    setTimeout(() => {
      state.target = 5173;
    }, 100);
    expect((await visit()).status).toBe(200);
    expect(urls).toHaveLength(1);
  });

  it('wait for one of the places and get one that was given back', async () => {
    const { visit } = forwarder(() => open());
    const taken = await Promise.all(Array.from({ length: quick.requests }, () => visit()));
    const refused = await visit();
    expect(refused.status).toBe(429);
    const waiting = visit();
    await taken[0]?.body?.cancel();
    expect((await waiting).status).toBe(200);
  });

  it('give the place back when the body was read, or the server did not answer', async () => {
    let fail = false;
    const { visit } = forwarder(() => (fail ? Promise.reject(new Error('refused')) : new Response('done')));
    for (let i = 0; i < quick.requests + 5; i += 1) expect(await (await visit()).text()).toBe('done');
    fail = true;
    for (let i = 0; i < quick.requests + 5; i += 1) expect((await visit()).status).toBe(502);
  });

  it('give up on a server that does not start its answer in time', async () => {
    const { visit } = forwarder(() => new Promise<Response>(() => {}));
    expect((await visit()).status).toBe(502);
  });

  it('keep a few sockets, pass both directions and close them with the preview', async () => {
    const apps: FakeSocket[] = [];
    const { visit, servers, state } = forwarder(() => {
      const app = new FakeSocket();
      apps.push(app);
      return Object.assign(new Response(null), { webSocket: app });
    });
    const upgrade = { headers: { upgrade: 'websocket' } };
    for (let i = 0; i < quick.webSockets; i += 1) expect((await visit('/', upgrade)).status).toBe(200);
    expect((await visit('/', upgrade)).status).toBe(429);
    servers[0]?.say('from the visitor');
    apps[0]?.say('from the server');
    expect(apps[0]?.sent).toEqual(['from the visitor']);
    expect(servers[0]?.sent).toEqual(['from the server']);
    state.target = null;
    await new Promise((done) => setTimeout(done, 150));
    expect([...servers, ...apps].map((socket) => socket.closed)).not.toContain(null);
    state.target = 5173;
    expect((await visit('/', upgrade)).status).toBe(200);
  });
});
