import { createRuntimeClient, type SwarmRuntime } from '@agentkit-mcp/swarm';
import type { GatewayConfig } from '../config.js';

/** The host of requests over a service binding. The binding decides where they go, not this name. */
const BINDING_URL = 'https://swarm-runtime.internal';

/** A Cloudflare service binding, as far as this connection uses it. */
export interface ServiceBinding {
  fetch(request: Request): Promise<Response>;
}

function keyOf(config: GatewayConfig): string {
  if (!config.swarmRuntimeKey) throw new Error('SWARM_ENABLED needs SWARM_RUNTIME_KEY');
  return config.swarmRuntimeKey;
}

/** The runtime behind a Worker service binding. */
export function swarmRuntimeOverBinding(config: GatewayConfig, binding: ServiceBinding | undefined): SwarmRuntime {
  if (!binding) throw new Error('SWARM_ENABLED needs the SWARM_RUNTIME service binding');
  return createRuntimeClient({
    url: BINDING_URL,
    key: keyOf(config),
    fetch: (request) => binding.fetch(request),
  });
}

/** The runtime at `SWARM_RUNTIME_URL`, over a fetch that checks the addresses it connects to. */
export function swarmRuntimeOverHttps(config: GatewayConfig, pinnedFetch: typeof fetch): SwarmRuntime {
  if (!config.swarmRuntimeUrl) throw new Error('SWARM_ENABLED needs SWARM_RUNTIME_URL on Node');
  return createRuntimeClient({
    url: config.swarmRuntimeUrl,
    key: keyOf(config),
    // The pinned fetch takes a URL with options rather than a Request.
    fetch: async (request) =>
      pinnedFetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: await request.text(),
        redirect: request.redirect,
        signal: request.signal,
      }),
  });
}
