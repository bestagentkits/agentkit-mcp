import { createRuntimeHandler, type SwarmRuntime, swarmError } from '@agentkit-mcp/swarm';
import type { Env } from './env.js';

export { SwarmAgent } from './agent-object.js';
export { SwarmRun } from './run-object.js';

/**
 * The run's object as the runtime port. A stub answers for any name, so only what the object has is
 * passed on: this runtime moves no files, and a caller has to hear that instead of a broken call.
 */
function runtimeOf(env: Env, runId: string): SwarmRuntime {
  const run = env.SWARM_RUN.getByName(runId) as unknown as SwarmRuntime;
  return {
    submit: (request) => run.submit(request),
    inspect: (access, id) => run.inspect(access, id),
    events: (access, id, page) => run.events(access, id, page),
    command: (access, id, command) => run.command(access, id, command),
  };
}

export default {
  async fetch(request, env): Promise<Response> {
    let handle: (request: Request) => Promise<Response>;
    try {
      handle = createRuntimeHandler({
        key: env.SWARM_RUNTIME_KEY ?? '',
        runtime: (runId) => runtimeOf(env, runId),
      });
    } catch {
      const error = swarmError('runtime_unavailable', 'This runtime has no valid SWARM_RUNTIME_KEY');
      return Response.json({ ok: false, error }, { status: 503 });
    }
    return handle(request);
  },
} satisfies ExportedHandler<Env>;
