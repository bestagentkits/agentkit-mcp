import type { Capability, Result, Sandbox } from '@agentkit-mcp/swarm';
import type { createRegistry } from '@earendil-works/pi-durable';
import { num, obj, str } from '@earendil-works/pi-schema';
import { cutOff } from './model-gate.js';

/** Public web access. No provider ships with the runtime, so its tools answer with a refusal. */
export interface WebProvider {
  search(query: string, signal: AbortSignal): Promise<string>;
  fetch(url: string, signal: AbortSignal): Promise<string>;
}

/** What the tools may ask of the attempt that runs them. */
export interface ToolHost {
  web: WebProvider | null;
  /** Whether the attempt is ending, so that no further effect may start. */
  stopped(): boolean;
  /** Ask the run for permission and note the use. False when the attempt has to end. */
  allow(tool: string, capability: Capability): Promise<Result<object> | 'stopped'>;
  workspace(): Promise<Sandbox>;
  /**
   * Note that a call may change the workspace from now on, for `limitMs` at most. It can go on after
   * the tool was stopped, and until it ends no checkpoint counts as complete. A call can run twice, so
   * `written` takes the mark of the one execution that ended.
   */
  writing(limitMs: number): string;
  written(mark: string): void;
  /** Notes when the workspace holds nothing that the last checkpoint lacks. Never fails. */
  compare(sandbox: Sandbox, signal: AbortSignal): Promise<void>;
  /** The call ran to its end, so the agent goes on with the next one of its answer. */
  completed(callId: string): void;
  /** Opens the workspace again after a failed call. False when that failed, which ends the attempt. */
  recover(): Promise<boolean>;
  /**
   * What the agent must be told about a lost workspace, until it has read it; null otherwise. When
   * unsaved work is `gone`, it may neither change the workspace nor end the work before that, as it
   * counts on what is gone. When that is `unsure`, it may still look and repair with a command.
   */
  loss(): { text: string; work: 'gone' | 'unsure' | 'saved' } | null;
  checkpoint(summary: string, signal: AbortSignal): Promise<Result<object>>;
  /** Why the owner was not asked, as text for the agent; null when the attempt now waits. */
  askOwner(callId: string, action: string): Promise<string | null>;
  /** Why the work is not over, as text for the agent; null when the attempt now ends. */
  finish(summary: string, completed: string): string | null;
}

type Registry = ReturnType<typeof createRegistry>;
type Tool = NonNullable<Parameters<Registry['install']>[0]['tools']>[number];
type Schema = Tool['parameters'];
interface Reply {
  text: string;
  isError?: boolean;
  /** End the turn: the attempt has recorded why it stops. */
  end?: boolean;
}

const MAX_OUTPUT = 50_000;
const DEFAULT_COMMAND_S = 120;
const MAX_COMMAND_S = 600;
const IO_TIMEOUT_MS = 120_000;
/** What a sandbox gets on top of a command's own limit to report that it timed out. */
const SLACK_MS = 15_000;
const STOPPED: Reply = { text: 'Stopped by the runtime', isError: true, end: true };
const MAY_HAVE_RUN = 'It is unknown whether this ran. Inspect the workspace before you repeat it.';

export function installTools(registry: Registry, host: ToolHost, capabilities: readonly Capability[]): void {
  const tool = (
    spec: {
      name: string;
      description: string;
      parameters: Schema;
      capability?: Capability;
      /** Whether running it a second time after a crash changes nothing. */
      repeatable: boolean;
      timeoutMs?: (args: Record<string, unknown>) => number;
    },
    run: (args: Record<string, unknown>, signal: AbortSignal, callId: string) => Promise<Reply>,
  ): Tool =>
    ({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      replay: spec.repeatable ? 'safe' : 'unsafe',
      async execute(args: Record<string, unknown>, api: { callId: string }, context: { abortSignal?: AbortSignal }) {
        const limitMs = spec.timeoutMs?.(args) ?? IO_TIMEOUT_MS;
        const reply = await cutOff(limitMs, context.abortSignal, async (signal): Promise<Reply> => {
          if (spec.capability) {
            const allowed = await host.allow(spec.name, spec.capability);
            if (allowed === 'stopped') return STOPPED;
            if (!allowed.ok) return { text: `${allowed.error.code}: ${allowed.error.message}`, isError: true };
          }
          // An abandoned call goes on in the background, but must not start anything.
          if (signal.aborted) return STOPPED;
          return run(args, signal, api.callId);
        });
        if (reply && !reply.end) host.completed(api.callId);
        const { text, isError, end } = reply ?? {
          text: `The tool was stopped before it answered.${spec.repeatable ? '' : ` ${MAY_HAVE_RUN}`}`,
          isError: true,
        };
        return {
          output: [{ type: 'text' as const, text: clip(text) }],
          ...(isError ? { isError } : {}),
          ...(end ? { control: { terminate: true } } : {}),
        };
      },
    }) as unknown as Tool;

  /** A workspace call. Whatever a sandbox throws stays out of the transcript. */
  const inWorkspace = async (
    signal: AbortSignal,
    work: (sandbox: Sandbox) => Promise<Reply>,
    { failure = 'The workspace could not do this. Check the path or command.', isWrite = false } = {},
  ): Promise<Reply> => {
    const sandbox = await host.workspace();
    if (signal.aborted || host.stopped()) return STOPPED;
    const known = host.loss();
    if (known?.work === 'gone' || (known?.work === 'unsure' && isWrite))
      return { text: `${known.text} This call changed nothing.`, isError: true };
    try {
      const reply = await work(sandbox);
      return known ? { ...reply, text: `${known.text}\n${reply.text}` } : reply;
    } catch {
      if (signal.aborted || host.stopped()) return STOPPED;
      // Without a workspace the call has not run to its end, so nothing after it counts either.
      if (!(await host.recover())) return { text: failure, isError: true, end: true };
      const loss = host.loss();
      if (!loss) return { text: failure, isError: true };
      if (loss.work === 'gone') return { text: `${loss.text} What this call did to it is gone.`, isError: true };
      return { text: `${loss.text} ${known ? failure : 'Repeat this call.'}`, isError: true };
    }
  };

  const tools: Record<Capability, Tool[]> = {
    'web.search': [
      tool(
        {
          name: 'web_search',
          description: 'Search the public web.',
          parameters: obj({ query: str() }),
          capability: 'web.search',
          repeatable: true,
        },
        async ({ query }, signal) => web(host.web?.search(String(query), signal)),
      ),
    ],
    'web.fetch': [
      tool(
        {
          name: 'web_fetch',
          description: 'Read one public web page as text.',
          parameters: obj({ url: str() }),
          capability: 'web.fetch',
          repeatable: true,
        },
        async ({ url }, signal) => web(host.web?.fetch(String(url), signal)),
      ),
    ],
    'sandbox.exec': [
      tool(
        {
          name: 'shell',
          description: `Run a shell command in the workspace. timeoutSeconds: 1 to ${MAX_COMMAND_S}.`,
          parameters: obj({ command: str(), timeoutSeconds: num() }),
          capability: 'sandbox.exec',
          repeatable: false,
          timeoutMs: (args) => commandMs(args) + SLACK_MS,
        },
        async (args, signal) =>
          inWorkspace(
            signal,
            async (sandbox) => {
              const mark = host.writing(commandMs(args) + SLACK_MS);
              const done = await sandbox.exec({
                argv: ['sh', '-c', String(args.command)],
                timeoutMs: commandMs(args),
                maxOutputBytes: MAX_OUTPUT,
                signal,
              });
              // Not reached when the connection broke: the command may still be running then.
              host.written(mark);
              // Many commands only look or test, and some undo what was done. Those leave nothing that could be
              // lost. One that used up its time leaves none for this.
              if (!done.timedOut) await host.compare(sandbox, signal);
              const state = done.timedOut ? 'timed out' : `exit code ${done.exitCode}`;
              return {
                text: `${state}${done.truncated ? ', output cut' : ''}\n${done.output}`,
                isError: done.timedOut || done.exitCode !== 0,
              };
            },
            { failure: MAY_HAVE_RUN },
          ),
      ),
      tool(
        {
          name: 'write_file',
          description: 'Write a whole text file in the workspace.',
          parameters: obj({ path: str(), content: str() }),
          capability: 'sandbox.exec',
          repeatable: true,
        },
        async ({ path, content }, signal) =>
          inWorkspace(
            signal,
            async (sandbox) => {
              const mark = host.writing(IO_TIMEOUT_MS);
              await sandbox.writeFile(String(path), new TextEncoder().encode(String(content)));
              // Not reached when the connection broke: the file may still be written then.
              host.written(mark);
              return { text: 'Written' };
            },
            { isWrite: true },
          ),
      ),
    ],
    'sandbox.packages': [],
    'repo.read': [
      tool(
        {
          name: 'read_file',
          description: `Read a text file in the workspace from a character offset, ${MAX_OUTPUT} characters at most.`,
          parameters: obj({ path: str(), offset: num() }),
          capability: 'repo.read',
          repeatable: true,
        },
        async ({ path, offset }, signal) =>
          inWorkspace(signal, async (sandbox) => {
            const text = new TextDecoder().decode(await sandbox.readFile(String(path)));
            return { text: text.slice(Math.max(0, Number(offset) || 0)) };
          }),
      ),
      tool(
        {
          name: 'diff',
          description: 'Show every change made in the workspace so far.',
          parameters: obj({}),
          capability: 'repo.read',
          repeatable: true,
        },
        async (_args, signal) =>
          inWorkspace(signal, async (sandbox) => ({
            text: new TextDecoder().decode(await sandbox.diff()) || 'No changes',
          })),
      ),
      tool(
        {
          name: 'checkpoint',
          description: 'Save the work so far, so it survives the loss of the workspace.',
          parameters: obj({ summary: str() }),
          capability: 'repo.read',
          repeatable: true,
        },
        async ({ summary }, signal) => {
          const saved = await host.checkpoint(String(summary), signal);
          const loss = host.loss();
          if (loss?.work === 'gone') return { text: loss.text, isError: true };
          const text = saved.ok ? 'Saved' : saved.error.message;
          return { text: loss ? `${loss.text}\n${text}` : text, isError: !saved.ok };
        },
      ),
    ],
    'repo.publish_draft': [],
  };

  registry.install({
    name: 'swarm',
    hooks: [],
    sections: [],
    tools: [
      ...capabilities.flatMap((capability) => tools[capability]),
      tool(
        {
          name: 'request_approval',
          description: 'Ask the owner to decide on one exact action, then wait for the decision.',
          parameters: obj({ action: str() }),
          repeatable: true,
        },
        async ({ action }, _signal, callId) => {
          const problem = await host.askOwner(callId, String(action));
          if (problem) return { text: problem, isError: true, end: host.stopped() };
          return { text: 'Waiting for the owner', end: true };
        },
      ),
      tool(
        {
          name: 'finish',
          description: 'End the assignment with a summary. Set completed to "no" when it could not be done.',
          parameters: obj({ summary: str(), completed: str() }),
          repeatable: true,
        },
        async ({ summary, completed }) => {
          const problem = host.finish(String(summary), String(completed));
          if (problem) return { text: problem, isError: true };
          return { text: 'Finished', end: true };
        },
      ),
    ],
  });
}

async function web(answer: Promise<string> | undefined): Promise<Reply> {
  if (!answer) return { text: 'capability_denied: This runtime has no web provider configured', isError: true };
  try {
    return { text: await answer };
  } catch {
    return { text: 'provider_unavailable: The web provider did not answer', isError: true };
  }
}

function commandMs(args: Record<string, unknown>): number {
  const seconds = Number(args.timeoutSeconds) || DEFAULT_COMMAND_S;
  return Math.min(Math.max(1, seconds), MAX_COMMAND_S) * 1_000;
}

function clip(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[cut]` : text;
}
