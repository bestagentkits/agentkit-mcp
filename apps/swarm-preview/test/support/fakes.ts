import type { Platform } from '../../src/app.js';
import { createPreviewHandler, type PreviewEnv } from '../../src/handler.js';
import { mintLabel } from '../../src/label.js';
import type { PreviewAddress, PreviewRuntime, PreviewSession } from '../../src/runtime.js';
import type { Socket, SocketEvent } from '../../src/websocket.js';

export const DOMAIN = 'devpocket.app';
export const KEY = 'test-'.repeat(8);
export const RUN = '0123456789abcdef'.repeat(2);
export const GRANT = 'g'.repeat(43);
export const SESSION = 's'.repeat(43);
export const CAPABILITY = 'c'.repeat(32);
export const FRAME = `https://open.${DOMAIN}`;

export class FakeSocket implements Socket {
  binaryType?: string;
  accepted = false;
  sent: (string | ArrayBuffer)[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private listeners = new Map<string, ((event: SocketEvent) => void)[]>();
  accept() {
    this.accepted = true;
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  addEventListener(type: string, listener: (event: SocketEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: Partial<SocketEvent>) {
    for (const listener of this.listeners.get(type) ?? []) listener(event as SocketEvent);
  }
}

export class FakeRuntime implements PreviewRuntime {
  open = true;
  grants = new Set([GRANT]);
  checks: PreviewAddress[] = [];
  exchanges: string[] = [];
  forwarded: Request[] = [];
  reserved = 0;
  budget = Number.POSITIVE_INFINITY;
  port = 5173;
  silent = false;
  app: (request: Request) => Response | Promise<Response> = () =>
    new Response('hello', { headers: { 'content-type': 'text/plain' } });

  async exchangeGrant(_: PreviewAddress, grant: string) {
    this.exchanges.push(grant);
    return this.grants.delete(grant) ? { session: SESSION } : null;
  }
  checkSession(preview: PreviewAddress, session: string): Promise<PreviewSession | null> {
    this.checks.push(preview);
    if (this.silent) return new Promise(() => {});
    const ok = this.open && session === SESSION;
    return Promise.resolve(ok ? { port: this.port, capability: CAPABILITY } : null);
  }
  async reserveTraffic(_: PreviewAddress, __: string, bytes: number) {
    if (this.reserved + bytes > this.budget) return false;
    this.reserved += bytes;
    return true;
  }
  async fetch(request: Request) {
    this.forwarded.push(request);
    return this.app(request);
  }
}

export function setup(env: Partial<PreviewEnv> = {}) {
  const runtime = new FakeRuntime();
  const sockets: FakeSocket[] = [];
  const platform: Platform = {
    pair() {
      const server = new FakeSocket();
      sockets.push(server);
      return ['client', server];
    },
    // Node refuses to build a 101 response.
    upgrade: (_, headers) => ({ status: 101, headers }) as Response,
  };
  const clock = { now: 1_000_000 };
  const handle = createPreviewHandler(
    { PREVIEW_DOMAIN: DOMAIN, PREVIEW_LABEL_KEY: KEY, RUNTIME: runtime, ...env },
    platform,
    () => clock.now,
  );
  return { runtime, handle, sockets, clock };
}

export async function appOrigin(seed = 1): Promise<string> {
  return `https://${await mintLabel(RUN, new Uint8Array(7).fill(seed), KEY)}.${DOMAIN}`;
}

export const cookie = `__Host-preview-session=${SESSION}`;

/** A request as a page of the app itself makes it. */
export function own(url: string, init: RequestInit & { headers?: Record<string, string> } = {}): Request {
  return new Request(url, {
    ...init,
    headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty', cookie, ...init.headers },
  });
}
