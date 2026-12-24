/**
 * Takes visits to the one preview server of a workspace into its container. Who may visit is decided by the
 * caller, which is the run that owns the workspace; this only holds the visits to the server that was started,
 * and keeps their number small. A visit is no use of the workspace: nothing is started, paid for or delayed.
 */

export const FORWARD_LIMITS = {
  /** HTTP requests and WebSockets open at the same time. */
  requests: 20,
  webSockets: 4,
  /** How many requests wait for a free place, and how long. */
  waiting: 50,
  waitMs: 10_000,
  /** How long a visit waits while the server is kept still for saving the work. */
  pausedMs: 5_000,
  /** How long the server may take to start its answer. */
  answerMs: 30_000,
  /** A place that was never given back, such as after a reader that vanished, is free again after this. */
  staleMs: 10 * 60_000,
  /** How often an open socket checks that its server is still the current one. */
  recheckMs: 5_000,
};

const STEP_MS = 100;

/** A port to visit, `paused` while the server is kept still, or null when there is nothing to visit. */
export type VisitTarget = number | 'paused' | null;

export interface Socket {
  accept(): void;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: { data: string | ArrayBuffer; code: number }) => void): void;
}

export interface ForwardHost {
  /** Reaches the port in the container. */
  connect(port: number, url: string, init: RequestInit): Promise<Response & { webSocket?: Socket | null }>;
  /** A pair of sockets, and the answer that hands the first one to the visitor. */
  pair(): { server: Socket; answer: (headers: Headers) => Response };
}

export class PreviewForwarder {
  /** When each open place was taken. */
  private readonly places = { requests: new Set<{ at: number }>(), webSockets: new Set<{ at: number }>() };
  private waiting = 0;

  constructor(
    private readonly host: ForwardHost,
    private readonly limits: () => typeof FORWARD_LIMITS = () => FORWARD_LIMITS,
  ) {}

  /** `target` says where this visit goes, and is asked again while a socket stays open. */
  async fetch(request: Request, headers: Headers, target: () => Promise<VisitTarget>): Promise<Response> {
    const isSocket = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
    const port = await this.port(target, request.signal);
    if (typeof port !== 'number') return port;
    const release = isSocket ? this.take('webSockets') : await this.waitForPlace(request.signal);
    if (!release) return busy();
    try {
      const url = new URL(request.url);
      const answer = await this.answer(
        port,
        `http://localhost:${port}${url.pathname}${url.search}`,
        {
          method: request.method,
          headers,
          body: request.body,
          redirect: 'manual',
        },
        request.signal,
      );
      if (isSocket && answer.webSocket) return this.join(answer.webSocket, answer.headers, port, target, release);
      if (!answer.body) {
        release();
        return new Response(null, answer);
      }
      return new Response(held(answer.body, release), answer);
    } catch {
      release();
      return new Response('The server of the preview did not answer', { status: 502 });
    }
  }

  private async port(target: () => Promise<VisitTarget>, signal: AbortSignal): Promise<number | Response> {
    const until = Date.now() + this.limits().pausedMs;
    for (;;) {
      const found = await target();
      if (typeof found === 'number') return found;
      if (found === null) return new Response('This preview is closed', { status: 410 });
      if (Date.now() >= until || signal.aborted) {
        return new Response('The server is being saved', { status: 503, headers: { 'retry-after': '2' } });
      }
      await sleep(STEP_MS);
    }
  }

  private take(kind: 'requests' | 'webSockets'): (() => void) | null {
    const places = this.places[kind];
    const now = Date.now();
    for (const place of places) if (now - place.at >= this.limits().staleMs) places.delete(place);
    if (places.size >= this.limits()[kind]) return null;
    const place = { at: now };
    places.add(place);
    return () => void places.delete(place);
  }

  /** Looks again instead of waiting for another request, whose end may never be reported here. */
  private async waitForPlace(signal: AbortSignal): Promise<(() => void) | null> {
    const first = this.take('requests');
    if (first) return first;
    if (this.waiting >= this.limits().waiting) return null;
    this.waiting += 1;
    try {
      const until = Date.now() + this.limits().waitMs;
      while (Date.now() < until && !signal.aborted) {
        await sleep(STEP_MS);
        const place = this.take('requests');
        if (place) return place;
      }
      return null;
    } finally {
      this.waiting -= 1;
    }
  }

  private async answer(port: number, url: string, init: RequestInit, signal: AbortSignal) {
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal.addEventListener('abort', stop);
    if (signal.aborted) stop();
    const timer = setTimeout(stop, this.limits().answerMs);
    try {
      return await this.host.connect(port, url, { ...init, signal: abort.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private join(
    app: Socket,
    headers: Headers,
    port: number,
    target: () => Promise<VisitTarget>,
    release: () => void,
  ): Response {
    const { server, answer } = this.host.pair();
    let over = false;
    const close = (code: number) => {
      if (over) return;
      over = true;
      clearInterval(timer);
      for (const socket of [server, app]) {
        try {
          socket.close(code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1000);
        } catch {
          // Closed already.
        }
      }
      release();
    };
    const timer = setInterval(async () => {
      const found = await target().catch(() => null);
      if (found !== port && found !== 'paused') close(1008);
    }, this.limits().recheckMs);
    for (const [from, to] of [
      [server, app],
      [app, server],
    ] as const) {
      from.accept();
      from.addEventListener('message', ({ data }) => {
        try {
          if (!over) to.send(data);
        } catch {
          close(1011);
        }
      });
      from.addEventListener('close', ({ code }) => close(code));
      from.addEventListener('error', () => close(1011));
    }
    return answer(headers);
  }
}

const busy = () =>
  new Response('Too many requests to this preview at once', { status: 429, headers: { 'retry-after': '1' } });

/** The body as it is, which gives its place back once it was read to the end, cancelled or broke. */
function held(body: ReadableStream<Uint8Array>, release: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        release();
        controller.close();
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
