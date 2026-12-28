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
/**
 * The runtime takes six reads a second for a whole run, shared by every section, tab and device. A page
 * starts fewer than two, so that three pages go at full pace.
 */
const GAP_MS = 600;
/**
 * After a refused read the page pauses, longer the second time and never the same, so that no reader always
 * loses. A runtime of an earlier release takes only two reads a second and refuses more often.
 */
const PAUSE_MS = 500;
const PAUSE_MAX_MS = 2_000;
/** So many refusals in a row, and the person is told that updates are slower. */
const SLOWER_AFTER = 3;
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
  /** How long, at the last answer, this browser had seen nothing new. The sandbox's clock may differ. */
  quietMs: number;
  /** Reads were refused several times in a row. */
  slower: boolean;
  failure: Failure | null;
}

export interface PagePorts {
  visible: () => boolean;
  now: () => number;
  random: () => number;
}

export type ReadOutput = (cursor: Cursor | null, signal: AbortSignal) => Promise<ApiResult<SwarmOutputView>>;

export interface LivePage {
  /** Reads the output of one agent until the returned function is called. */
  follow: (read: ReadOutput, onChange: (view: LiveView) => void) => () => void;
  /** Read again soon: the tab is shown or the network is back. */
  poke: () => void;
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

/**
 * `announce` changes only with the connection and at the end, so it can be read aloud. `lines` is what the
 * commands are doing, which changes too often for that.
 */
export function liveStatus({ link, state, command, quietMs, slower }: LiveView): { announce: string; lines: string[] } {
  const slow = slower ? ['Updates are slower: this output is being read a lot.'] : [];
  const only = (announce: string) => ({ announce, lines: [] });
  if (link === 'loading') return { announce: 'Loading the output…', lines: slow };
  if (link === 'reconnecting') return only('Reconnecting.');
  if (link === 'unsupported') return only('Not available for this run.');
  if (link === 'gone') return only('This output is not available any more.');
  if (link === 'denied') return only('Sign in again to see this output.');
  if (state === 'ended') return only('This workspace has ended.');
  const says = (...lines: string[]) => ({ announce: 'Connected.', lines: [...lines, ...slow] });
  if (state === 'none') return says('Nothing has run yet.');
  if (state === 'waiting') return says('The agent is waiting. No command is running.');
  if (state === 'unavailable') return says('The output cannot be read right now.');
  if (!command || command.endedAt !== null) return says('No command is running.');
  if (quietMs < QUIET_MS) return says('A command is running.');
  return says('Still running.', `No output for ${Math.floor(quietMs / 1_000)} seconds.`);
}

interface Follower {
  read: ReadOutput;
  onChange: (view: LiveView) => void;
  view: LiveView;
  cursor: Cursor | null;
  /** When this one wants to read again. The longest waiting goes first. */
  dueAt: number;
  /** Gives up the read that is under way. */
  request: AbortController | null;
  /** The last thing the latest command was seen to have printed, and since when in this browser. */
  printed: string;
  since: number;
}

/**
 * Takes the open sections of one page in turns: one read at a time, never faster than `GAP_MS`, and
 * nothing at all while the tab is hidden.
 */
export function createLivePage(ports: PagePorts): LivePage {
  const followers = new Set<Follower>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  let notBefore = 0;
  let refusals = 0;
  /** Reads that failed in a row. The whole page waits, so that more open sections do not ask more in an outage. */
  let failures = 0;
  let offUntil = 0;
  /** The sections that failed since the last answer. More than one means that the page is cut off. */
  const failing = new Set<Follower>();
  /** Poked during a read, whose failure then says nothing about now. */
  let poked = false;

  const show = (one: Follower, next: Partial<LiveView>) => {
    one.view = { ...one.view, ...next };
    one.onChange(one.view);
  };

  const refused = (times: number) => {
    const slower = times >= SLOWER_AFTER;
    refusals = times;
    for (const one of followers) if (one.view.slower !== slower) show(one, { slower });
  };

  async function read(one: Follower): Promise<void> {
    one.request = new AbortController();
    const answer = await inTime((signal) => one.read(one.cursor, signal), ports.now, one.request.signal);
    if (!followers.has(one)) return;
    if (!answer.ok && answer.code === 'limit_reached') {
      // It keeps its turn; the whole page waits.
      failures = 0;
      refused(refusals + 1);
      const pause = Math.min(PAUSE_MAX_MS, PAUSE_MS * 2 ** refusals) * (0.5 + ports.random());
      notBefore = Math.max(notBefore, ports.now() + pause);
      return;
    }
    if (!answer.ok) {
      const end = endOf(answer);
      if (end) {
        followers.delete(one);
        failing.delete(one);
      } else {
        if (!poked) {
          failures += 1;
          offUntil = ports.now() + backoffMs(failures, answer);
        }
        // Another section tries next, also one that wanted to wait: only a second one shows that the page is cut off.
        one.dueAt = ports.now();
        for (const other of followers) if (other !== one) other.dueAt = Math.min(other.dueAt, one.dueAt - 1);
        failing.add(one);
        if (failing.size > 1) for (const other of followers) if (other !== one) show(other, { link: 'reconnecting' });
      }
      show(one, { link: end ?? 'reconnecting', failure: answer });
      return;
    }
    failures = 0;
    failing.clear();
    refused(0);
    const { state, output } = answer.data;
    const parts = output ? withOutput(one.view.parts, output, one.cursor !== null) : one.view.parts;
    if (output) one.cursor = { epoch: output.epoch, after: output.next };
    const command = output ? output.command : null;
    const at = ports.now();
    const printed = command ? `${command.number}:${command.lastOutputAt}` : '';
    if (printed !== one.printed) {
      one.printed = printed;
      one.since = at;
    }
    const busy = state === 'running' && command && command.endedAt === null;
    one.dueAt = at + (output?.more ? 0 : busy ? RUNNING_MS : IDLE_MS);
    if (state === 'ended') followers.delete(one);
    show(one, { parts, state, command, link: 'connected', quietMs: at - one.since, failure: null });
  }

  function turn(): void {
    clearTimeout(timer);
    if (reading || !ports.visible()) return;
    let first: Follower | undefined;
    for (const one of followers) if (!first || one.dueAt < first.dueAt) first = one;
    if (!first) return;
    const wait = Math.max(first.dueAt, notBefore, offUntil) - ports.now();
    if (wait > 0) {
      timer = setTimeout(turn, wait);
      return;
    }
    reading = true;
    poked = false;
    notBefore = ports.now() + GAP_MS;
    void read(first).finally(() => {
      reading = false;
      turn();
    });
  }

  return {
    follow(read, onChange) {
      const one: Follower = {
        read,
        onChange,
        view: {
          parts: [],
          state: null,
          command: null,
          link: 'loading',
          quietMs: 0,
          slower: refusals >= SLOWER_AFTER,
          failure: null,
        },
        cursor: null,
        dueAt: ports.now(),
        request: null,
        printed: '',
        since: ports.now(),
      };
      followers.add(one);
      turn();
      return () => {
        followers.delete(one);
        failing.delete(one);
        // The next section does not wait for an answer that nobody shows. Its turn comes once this read has
        // ended, by when a page that closes as a whole has no section left.
        one.request?.abort();
      };
    },
    poke() {
      offUntil = 0;
      failures = 0;
      poked = reading;
      for (const one of followers) one.dueAt = Math.min(one.dueAt, ports.now());
      turn();
    },
  };
}
