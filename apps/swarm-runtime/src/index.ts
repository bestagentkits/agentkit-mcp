import {
  createRuntimeHandler,
  NO_LIVE_OUTPUT,
  NO_MESSAGES,
  NO_PREVIEWS,
  NO_TRANSCRIPT,
  type RunFiles,
  type RunLive,
  type RunMail,
  type RunPreviews,
  type RunTranscripts,
  type SwarmRuntime,
  swarmError,
} from '@agentkit-mcp/swarm';
import type { Env } from './env.js';
import { webProvider } from './web/provider.js';

export { SwarmAgent } from './agent-object.js';
export { PreviewGate } from './preview-gate.js';
export { SwarmRun } from './run-object.js';

/** The run's object as the runtime port. */
function runtimeOf(env: Env, runId: string): SwarmRuntime {
  const run = env.SWARM_RUN.getByName(runId) as unknown as SwarmRuntime &
    RunFiles &
    RunLive &
    RunPreviews & { messagesOf: RunMail['messages']; transcriptOf: RunTranscripts['read'] };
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
      output: (access, id, assignmentId, cursor) =>
        run.output(access, id, assignmentId, cursor).catch(ofOlderRun(NO_LIVE_OUTPUT)),
    },
    mail: {
      messages: (access, id, assignmentId, after) =>
        run.messagesOf(access, id, assignmentId, after).catch(ofOlderRun(NO_MESSAGES)),
    },
    transcripts: {
      read: (access, id, after) => run.transcriptOf(access, id, after).catch(ofOlderRun(NO_TRANSCRIPT)),
    },
    previews: {
      act: (access, id, assignmentId, command) =>
        run.act(access, id, assignmentId, command).catch(ofOlderRun(NO_PREVIEWS)),
    },
  };
}

/** A busy run keeps the code of the release before for hours, and that code may not have the method. */
function ofOlderRun<T>(answer: T): (error: unknown) => T {
  return (error) => {
    if (error instanceof Error && error.message.startsWith('The RPC receiver does not implement ')) return answer;
    throw error;
  };
}

export default {
  async fetch(request, env): Promise<Response> {
    let handle: (request: Request) => Promise<Response>;
    try {
      handle = createRuntimeHandler({
        key: env.SWARM_RUNTIME_KEY ?? '',
        runtime: (runId) => runtimeOf(env, runId),
        web: () => ({
          ...(env.SANDBOX &&
            env.SWARM_WORKSPACE_IMAGE &&
            /^sha256:[a-f0-9]{64}$/.test(env.SWARM_WORKSPACE_IMAGE) && { workspaceImage: env.SWARM_WORKSPACE_IMAGE }),
          ...(env.GATEWAY && env.SWARM_EXTENDED_READS === 'on' && { extendedReads: true as const }),
          ...(env.GATEWAY && env.SWARM_DOCUMENTS === 'on' && { documentReader: 'text-v1' as const }),
          directModelConfigured: Boolean(env.DEEPSEEK_API_KEY?.trim()),
          ...(env.GATEWAY && { personalModels: true, agentkitMcp: true as const }),
          search: webProvider(env)?.name ?? null,
          ...(env.GITHUB && { reviewFeedback: true as const }),
        }),
      });
    } catch {
      const error = swarmError('runtime_unavailable', 'This runtime has no valid SWARM_RUNTIME_KEY');
      return Response.json({ ok: false, error }, { status: 503 });
    }
    return handle(request);
  },
} satisfies ExportedHandler<Env>;
