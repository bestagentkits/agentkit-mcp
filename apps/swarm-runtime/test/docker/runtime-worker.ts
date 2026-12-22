/** The real runtime Worker with a scripted model, and with routes that let a test look inside a run. */
import type { SandboxServiceRpc } from '@agentkit-mcp/swarm-sandbox/client';
import type { AssistantMessage, Provider, TranscriptContext } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { SwarmAgent } from '../../src/agent-object.js';
import { SqlArtifactStore } from '../../src/artifacts.js';
import type { Env } from '../../src/env.js';
import runtime from '../../src/index.js';
import type { CatalogModel } from '../../src/models.js';
import { SwarmRun } from '../../src/run-object.js';

export class DemoRun extends SwarmRun {
  /** The files of the last checkpoint, which this runtime does not hand out itself. */
  async patch(): Promise<Uint8Array | null> {
    const [row] = this.ctx.storage.sql
      .exec<{ ref: string }>(`SELECT ref FROM swarm_artifact WHERE ref LIKE '%"patch"%' ORDER BY at DESC LIMIT 1`)
      .toArray();
    return row ? new SqlArtifactStore(this.ctx.storage).get({ runId: '' }, JSON.parse(row.ref)) : null;
  }
  lastAttempt(): string {
    return this.ctx.storage.sql
      .exec<{ attempt_id: string }>('SELECT attempt_id FROM swarm_attempt ORDER BY fence DESC LIMIT 1')
      .one().attempt_id;
  }
}

export class DemoAgent extends SwarmAgent {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, Object.create(env, { SANDBOX: { value: env.SANDBOX && logged(env.SANDBOX) } }) as Env);
  }
  /** Loses everything in memory, as when the platform restarts the object. */
  reset(): void {
    this.ctx.abort('Reset by the demo');
  }
  protected override provider(entry: CatalogModel): Provider {
    const faux = fauxProvider({ provider: entry.model.provider, models: [{ id: entry.model.id }] });
    faux.setResponses(Array.from({ length: 100 }, () => nextStep));
    return faux.provider;
  }
}

/** Writes to the log of `wrangler dev` where each opened workspace came from. */
function logged(service: SandboxServiceRpc): SandboxServiceRpc {
  return new Proxy(service, {
    get(target, name: keyof SandboxServiceRpc) {
      const call = (...args: unknown[]) => (target[name] as (...args: unknown[]) => Promise<unknown>)(...args);
      if (name !== 'open') return call;
      return async (...args: Parameters<SandboxServiceRpc['open']>) => {
        const result = await target.open(...args);
        console.log(`[workspace ${args[0]}] ${result.ok ? result.origin : result.error.code}`);
        return result;
      };
    },
  });
}

/**
 * Repairs the fixture the way a model would: only from what the transcript shows, so it also goes on
 * correctly after a reset, a lost workspace or a new attempt. The assignment may ask for one more
 * command after the work is saved, which gives a test the time to interfere.
 */
function nextStep(context: TranscriptContext): AssistantMessage {
  const text = (content: unknown) => (typeof content === 'string' ? content : JSON.stringify(content));
  const said = context.messages.map((message) => ('content' in message ? text(message.content) : ''));
  const calls = context.messages.flatMap((message) =>
    message.role === 'assistant' ? message.content.flatMap((part) => (part.type === 'toolCall' ? [part] : [])) : [],
  );
  const last = context.messages.findLast((message) => message.role === 'toolResult');
  const lastCall = last && calls.find((call) => call.id === last.toolCallId);
  const output = last ? last.content.map((part) => (part.type === 'text' ? part.text : '')).join('') : '';
  const use = (name: string, args: Record<string, string | number>) =>
    fauxAssistantMessage([fauxText(`Next: ${name}`), fauxToolCall(name, args)], { stopReason: 'toolUse' });
  const test = () => use('shell', { command: 'npm test', timeoutSeconds: 60 });

  const extra = said.join('\n').match(/run `([^`]+)` for (\d+) seconds at most/);
  const didExtra = calls.some((call) => call.arguments.command === extra?.[1]);
  switch (lastCall?.name) {
    case 'shell':
      if (lastCall.arguments.command !== 'npm test') return test();
      if (output.startsWith('exit code 0')) {
        return use('finish', { summary: 'add() subtracted. It adds now, and npm test passes.', completed: 'yes' });
      }
      return output.includes('exit code 1') ? use('read_file', { path: 'src/add.js', offset: 0 }) : test();
    case 'read_file':
      if (!output.includes('a - b')) return test();
      return use('write_file', { path: 'src/add.js', content: output.replace('a - b', 'a + b') });
    case 'write_file':
      return last?.isError ? test() : use('checkpoint', { summary: 'add() adds' });
    case 'checkpoint':
      if (extra && !didExtra) return use('shell', { command: extra[1] ?? '', timeoutSeconds: Number(extra[2]) });
      return test();
    default:
      return test();
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const [, scope, runId = '', action] = new URL(request.url).pathname.split('/');
    if (scope !== 'demo') return scope === '' ? new Response('ready') : runtime.fetch(request, env);
    const run = env.SWARM_RUN.getByName(runId) as unknown as DemoRun;
    if (action === 'patch') return new Response((await run.patch()) as BodyInit | null);
    const agent = env.SWARM_AGENT.getByName(await run.lastAttempt()) as unknown as DemoAgent;
    // The reset ends this very call.
    await Promise.resolve(agent.reset()).catch(() => {});
    return new Response('reset');
  },
} satisfies ExportedHandler<Env>;
