import {
  createRuntimeHandler,
  NO_LIVE_OUTPUT,
  type RunFiles,
  type RunLive,
  type SwarmRuntime,
  swarmError,
} from '@agentkit-mcp/swarm';
import type { Env } from './env.js';
import { webProvider } from './web/provider.js';

export { SwarmAgent } from './agent-object.js';
export { SwarmRun } from './run-object.js';

/** The run's object as the runtime port. */
function runtimeOf(env: Env, runId: string): SwarmRuntime {
  const run = env.SWARM_RUN.getByName(runId) as unknown as SwarmRuntime & RunFiles & RunLive;
  return {
    submit: (request) => run.submit(request),
    inspect: (access, id) => run.inspect(access, id),
    events: (access, id, page) => run.events(access, id, page),
    command: (access, id, command) => run.command(access, id, command),
    files: {
      putInput: (principal, id, input, content) => run.putInput(principal, id, input, content),
      readFile: (access, id, artifactId) => run.readFile(access, id, artifactId),
      purge: (access, id) => run.purge(access, id),
    },
    live: {
      output: (access, id, assignmentId, cursor) => run.output(access, id, assignmentId, cursor).catch(ofOlderRun),
    },
  };
}

/** A busy run keeps the code of the release before for hours, and that code may not have the method. */
function ofOlderRun(error: unknown): typeof NO_LIVE_OUTPUT {
  if (error instanceof Error && error.message.startsWith('The RPC receiver does not implement ')) return NO_LIVE_OUTPUT;
  throw error;
}

export default {
  async fetch(request, env): Promise<Response> {
    let handle: (request: Request) => Promise<Response>;
    try {
      handle = createRuntimeHandler({
        key: env.SWARM_RUNTIME_KEY ?? '',
        runtime: (runId) => runtimeOf(env, runId),
        web: () => ({ search: webProvider(env)?.name ?? null }),
      });
    } catch {
      const error = swarmError('runtime_unavailable', 'This runtime has no valid SWARM_RUNTIME_KEY');
      return Response.json({ ok: false, error }, { status: 503 });
    }
    return handle(request);
  },
} satisfies ExportedHandler<Env>;
