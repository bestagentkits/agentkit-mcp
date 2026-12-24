// A stand-in runtime behind a service binding: every session is good, and the app is a local HTTP server.
import { WorkerEntrypoint } from 'cloudflare:workers';

export class PreviewGate extends WorkerEntrypoint<{ UPSTREAM: string }> {
  async checkSession() {
    return { port: 5173, capability: 'c'.repeat(32) };
  }
  async reserveTraffic() {
    return true;
  }
  async exchangeGrant() {
    return null;
  }
  fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    return fetch(new Request(`${this.env.UPSTREAM}${url.pathname}${url.search}`, request));
  }
}

export default {
  fetch: () => new Response(null, { status: 404 }),
};
