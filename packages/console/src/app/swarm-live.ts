import type { SwarmOutputView } from '@agentkit-mcp/core/console-api';
import type { ApiResult, Failure } from './api.js';
import { backoffMs, inTime } from './swarm-feed.js';

/**
 * Follows what the commands of one agent print, only while somebody looks. The text is untrusted and
 * stays on this page: it is shown as text and stored nowhere.
 */

/** The most text one page keeps; older text goes. */
export const KEPT_CHARS = 256 * 1024;
const RUNNING_MS = 1_000;
const IDLE_MS = 5_000;
/** The runtime takes two reads a second and run, so the rest of a long answer is not asked for at once. */
const MORE_MS = 500;
const QUIET_MS = 10_000;

type Output = NonNullable<SwarmOutputView['output']>;
export type Cursor = { epoch: string; after: number };

export interface LiveView {
  /** The text in order. Between two parts, text was lost. */
  parts: string[];
  state: SwarmOutputView['state'] | null;
  command: Output['command'];
  link:
    | 'loading'
    | 'connected'
    | 'reconnecting'
    /** The last three end the reading: this run shows no output, not to this sign-in, or not any more. */
    | 'unsupported'
    | 'denied'
    | 'gone';
  /** When the gateway last answered. */
  checkedAt: number;
  failure: Failure | null;
}

export interface LivePorts {
  read: (cursor: Cursor | null, signal: AbortSignal) => Promise<ApiResult<SwarmOutputView>>;
  visible: () => boolean;
  now: () => number;
  onChange: (view: LiveView) => void;
}

/** The newest `KEPT_CHARS` of the parts, beginning with a whole line where one begins. */
function newest(parts: string[]): string[] {
  const kept = [...parts];
  let over = kept.reduce((sum, part) => sum + part.length, 0) - KEPT_CHARS;
  while (over > 0 && kept[0] !== undefined) {
    const [first] = kept;
    if (first.length <= over) {
      kept.shift();
      over -= first.length;
      continue;
    }
    const line = first.indexOf('\n', over - 1);
    kept[0] = first.slice(line < 0 ? over : line + 1);
    break;
  }
  return kept;
}

function withOutput(parts: string[], output: Output, continued: boolean): string[] {
  if (!output.text) return parts;
  const last = parts.at(-1);
  if (last === undefined || (continued && output.missed)) return newest([...parts, output.text]);
  return newest([...parts.slice(0, -1), last + output.text]);
}

/** Why reading ends for good, or null while asking again can help. */
function endOf({ kind, code }: Failure): LiveView['link'] | null {
  if (code === 'capability_denied') return 'unsupported';
  if (kind === 'signed_out' || kind === 'denied') return 'denied';
  return kind === 'missing' || code === 'content_deleted' || code === 'expired' ? 'gone' : null;
}

export function liveStatus({ link, state, command, checkedAt }: LiveView): { state: string; detail: string | null } {
  const only = (text: string) => ({ state: text, detail: null });
  if (link === 'loading') return only('Loading the output…');
  if (link === 'reconnecting') return only('Reconnecting.');
  if (link === 'unsupported') return only('Not available for this run.');
  if (link === 'gone') return only('This output is not available any more.');
  if (link === 'denied') return only('Sign in again to see this output.');
  if (state === 'none') return only('Nothing has run yet.');
  if (state === 'ended') return only('This workspace has ended.');
  if (state === 'waiting') return only('The agent is waiting. No command is running.');
  if (state === 'unavailable') return only('The output cannot be read right now.');
  if (!command || command.endedAt !== null) return only('No command is running.');
  const quiet = checkedAt - (command.lastOutputAt ?? command.startedAt);
  if (quiet < QUIET_MS) return only('A command is running.');
  return { state: 'Still running.', detail: `No output for ${Math.floor(quiet / 1_000)} seconds.` };
}

/** Reads one answer at a time, never two at once, and nothing at all while the tab is hidden. */
export function followOutput(ports: LivePorts): { poke: () => void; stop: () => void } {
  let view: LiveView = { parts: [], state: null, command: null, link: 'loading', checkedAt: 0, failure: null };
  let cursor: Cursor | null = null;
  let retries = 0;
  let more = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  let stopped = false;

  const show = (next: Partial<LiveView>) => {
    view = { ...view, ...next };
    ports.onChange(view);
  };

  /** How long to wait before the next read, or null when there is nothing left to ask. */
  async function read(): Promise<number | null> {
    const answer = await inTime((signal) => ports.read(cursor, signal), ports.now);
    if (stopped) return null;
    if (!answer.ok) {
      if (answer.code === 'limit_reached') return RUNNING_MS;
      const end = endOf(answer);
      retries += 1;
      show({ link: end ?? 'reconnecting', failure: answer });
      return end ? null : backoffMs(retries, answer);
    }
    const { state, output } = answer.data;
    const parts = output ? withOutput(view.parts, output, cursor !== null) : view.parts;
    if (output) cursor = { epoch: output.epoch, after: output.next };
    retries = 0;
    more = output?.more === true;
    const command = output ? output.command : null;
    show({ parts, state, command, link: 'connected', checkedAt: ports.now(), failure: null });
    if (state === 'ended') return null;
    if (more) return MORE_MS;
    return state === 'running' && command && command.endedAt === null ? RUNNING_MS : IDLE_MS;
  }

  async function next(): Promise<void> {
    clearTimeout(timer);
    if (reading || stopped || !ports.visible()) return;
    reading = true;
    const delay = await read();
    reading = false;
    if (delay === null) stopped = true;
    else if (!stopped && ports.visible()) timer = setTimeout(next, delay);
  }

  void next();
  return {
    poke: () => void next(),
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
