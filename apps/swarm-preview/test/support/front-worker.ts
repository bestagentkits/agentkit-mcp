// Stands where the route would: gives a local request the public address that a test names, then hands it
// to the Worker as it is deployed.
import type { PreviewEnv } from '../../src/handler.js';
import worker from '../../src/index.js';

export default {
  fetch(request: Request, bindings: PreviewEnv): Response | Promise<Response> {
    const url = request.headers.get('x-test-url');
    if (!url) return new Response('ready');
    let visit = new Request(url, request);
    // A visitor who goes away. `wrangler dev` does not pass a closed connection on, so the signal is made here.
    const after = request.headers.get('x-test-leaves-after');
    if (after) {
      const visitor = new AbortController();
      setTimeout(() => visitor.abort(), Number(after));
      visit = new Request(visit, { signal: visitor.signal });
    }
    return worker.fetch(visit, bindings);
  },
};
