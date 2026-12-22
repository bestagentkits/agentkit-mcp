import { createRuntimeHandler, type SwarmRuntime, swarmError } from '@agentkit-mcp/swarm';
import type { Env } from './env.js';

export { SwarmAgent } from './agent-object.js';
export { SwarmRun } from './run-object.js';

export default {
  async fetch(request, env): Promise<Response> {
    let handle: (request: Request) => Promise<Response>;
    try {
      handle = createRuntimeHandler({
        key: env.SWARM_RUNTIME_KEY ?? '',
        runtime: (runId) => env.SWARM_RUN.getByName(runId) as unknown as SwarmRuntime,
      });
    } catch {
      const error = swarmError('runtime_unavailable', 'This runtime has no valid SWARM_RUNTIME_KEY');
      return Response.json({ ok: false, error }, { status: 503 });
    }
    return handle(request);
  },
} satisfies ExportedHandler<Env>;
