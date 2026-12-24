import type { SwarmOutputView } from '@agentkit-mcp/core/console-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiResult, Failure } from '../src/app/api.js';
import { createLivePage, KEPT_CHARS, type LiveView, liveStatus } from '../src/app/swarm-live.js';

type Output = NonNullable<SwarmOutputView['output']>;
type Command = NonNullable<Output['command']>;

const running: Command = { number: 1, startedAt: 0, lastOutputAt: null, endedAt: null, exitCode: null };
const done: Command = { ...running, endedAt: 5, exitCode: 0 };
const output = (text: string, from: number, more: Partial<Output> = {}): Output => ({
  epoch: 'one',
  from,
  next: from + text.length,
  text,
  missed: false,
  more: false,
  command: running,
  ...more,
});
const answer = (data: SwarmOutputView): ApiResult<SwarmOutputView> => ({ ok: true, data, status: 200, receivedAt: 0 });
const found = (text: string, from: number, more: Partial<Output> = {}) =>
  answer({ state: 'running', output: output(text, from, more) });
const failure = (kind: Failure['kind'], more: Partial<Failure> = {}): Failure => ({
  ok: false,
  kind,
  status: null,
  code: kind,
  message: kind,
  receivedAt: 0,
  ...more,
});

/** A follower over prepared answers; the last one repeats. */
function follow(...answers: ApiResult<SwarmOutputView>[]) {
  const tab = { visible: true };
  const cursors: ({ epoch: string; after: number } | null)[] = [];
  let view: LiveView | null = null;
  const page = createLivePage({ visible: () => tab.visible, now: Date.now, random: () => 0.5 });
  const stop = page.follow(
    async (cursor) => {
      cursors.push(cursor);
      return answers[Math.min(cursors.length, answers.length) - 1] as ApiResult<SwarmOutputView>;
    },
    (next) => {
      view = next;
    },
  );
  const after = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  return { page, stop, cursors, tab, after, view: () => view as unknown as LiveView };
}

/**
 * The runtime's limit of reads a second for a run, and pages of sections behind it. Every request and
 * answer takes up to `latency` on its way.
 */
async function share(sections: number[], latency: number, { ms = 120_000, limit = 6, seed = 7 } = {}) {
  const random = () => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed / 2_147_483_647;
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, random() * latency));
  let taken: number[] = [];
  const pages = sections.map((count) => {
    const page = createLivePage({ visible: () => true, now: Date.now, random });
    let inFlight = 0;
    let most = 0;
    const read = async () => {
      most = Math.max(most, ++inFlight);
      await wait();
      taken = taken.filter((at) => Date.now() - at < 1_000);
      const allowed = taken.length < limit;
      if (allowed) taken.push(Date.now());
      await wait();
      inFlight -= 1;
      return allowed ? found('', 0) : failure('rate_limited', { code: 'limit_reached' });
    };
    const followers = Array.from({ length: count }, () => {
      const answered = [Date.now()];
      let refusedReads = 0;
      let slower = false;
      page.follow(
        async () => {
          const result = await read();
          if (result.ok) answered.push(Date.now());
          else refusedReads += 1;
          return result;
        },
        (view) => {
          slower ||= view.slower;
        },
      );
      return {
        reads: () => answered.length - 1,
        refused: () => refusedReads,
        slower: () => slower,
        longestGap: () => Math.max(...[...answered, Date.now()].slice(1).map((at, i) => at - (answered[i] as number))),
      };
    });
    return { followers, most: () => most };
  });
  await vi.advanceTimersByTimeAsync(ms);
  return pages;
}

beforeEach(() => vi.useFakeTimers({ now: 0 }));
afterEach(() => vi.useRealTimers());

describe('watching the output of one agent', () => {
  it('continues at the cursor and shows every part once', async () => {
    const f = follow(found('one\n', 0), found('two\n', 4), found('', 8));
    await f.after();
    await f.after(1_000);
    await f.after(1_000);
    expect(f.cursors).toEqual([null, { epoch: 'one', after: 4 }, { epoch: 'one', after: 8 }]);
    expect(f.view().parts).toEqual(['one\ntwo\n']);
  });

  it('asks every second while a command runs, else every five, and at once soon for more', async () => {
    const f = follow(found('a', 0), found('b', 1, { command: done }), found('c', 2, { more: true }), found('', 3));
    await f.after();
    await f.after(999);
    expect(f.cursors).toHaveLength(1);
    await f.after(1);
    expect(f.cursors).toHaveLength(2);
    await f.after(4_999);
    expect(f.cursors).toHaveLength(2);
    await f.after(1);
    expect(f.cursors).toHaveLength(3);
    await f.after(600);
    expect(f.cursors).toHaveLength(4);
  });

  it('marks a gap where text was overwritten or the sandbox restarted', async () => {
    const f = follow(
      found('first\n', 0),
      found('later\n', 900, { missed: true }),
      found('tail\n', 0, { missed: true, epoch: 'two' }),
    );
    await f.after();
    await f.after(2_000);
    expect(f.view().parts).toEqual(['first\n', 'later\n', 'tail\n']);
  });

  it('keeps what it read when there is nothing to show any more, and stops once the workspace ended', async () => {
    const f = follow(found('text\n', 0), answer({ state: 'ended', output: null }));
    await f.after();
    await f.after(1_000);
    await f.after(60_000);
    expect(f.cursors).toHaveLength(2);
    expect(f.view()).toMatchObject({ parts: ['text\n'], state: 'ended' });
  });

  it('keeps only the newest text, from the start of a line', async () => {
    const line = `${'x'.repeat(1_023)}\n`;
    const many = line.repeat(300);
    const f = follow(found(many, 0), found(`end\n`, many.length, { command: done }));
    await f.after();
    await f.after(1_000);
    const text = f.view().parts.join('');
    expect(text.length).toBeLessThanOrEqual(KEPT_CHARS);
    expect(text.startsWith(line)).toBe(true);
    expect(text.endsWith('end\n')).toBe(true);
  });

  it('reads nothing while the tab is hidden and nothing after it was stopped', async () => {
    const f = follow(found('a', 0), found('b', 1));
    await f.after();
    f.tab.visible = false;
    await f.after(60_000);
    expect(f.cursors).toHaveLength(1);
    f.tab.visible = true;
    f.page.poke();
    await f.after();
    expect(f.cursors).toHaveLength(2);
    f.stop();
    f.page.poke();
    await f.after(60_000);
    expect(f.cursors).toHaveLength(2);
  });

  it('backs off while reading fails and keeps the text and the cursor', async () => {
    const f = follow(found('kept\n', 0), failure('offline'), failure('offline'), found('next\n', 5));
    await f.after();
    await f.after(1_000);
    expect(f.view()).toMatchObject({ link: 'reconnecting', parts: ['kept\n'] });
    await f.after(1_999);
    expect(f.cursors).toHaveLength(2);
    await f.after(1);
    expect(f.cursors).toHaveLength(3);
    await f.after(4_000);
    expect(f.cursors.at(-1)).toEqual({ epoch: 'one', after: 5 });
    expect(f.view()).toMatchObject({ link: 'connected', parts: ['kept\nnext\n'] });
  });

  it('pauses longer each time a read is refused, up to about two seconds, and says so', async () => {
    const busy = failure('rate_limited', { code: 'limit_reached', retryAfter: 60 });
    const f = follow(found('a', 0), busy, busy, busy, found('b', 1));
    await f.after();
    await f.after(1_000);
    expect(f.view()).toMatchObject({ link: 'connected', slower: false });
    await f.after(999);
    expect(f.cursors).toHaveLength(2);
    await f.after(1);
    await f.after(2_000);
    expect(f.cursors).toHaveLength(4);
    expect(f.view()).toMatchObject({ link: 'connected', slower: true });
    await f.after(1_999);
    expect(f.cursors).toHaveLength(4);
    await f.after(1);
    expect(f.view()).toMatchObject({ slower: false, parts: ['ab'] });
  });

  it('counts silence from when this browser last saw something new, whatever the sandbox says', async () => {
    // A sandbox clock that is an hour behind.
    const at = (lastOutputAt: number) => ({ command: { ...running, startedAt: -3_600_000, lastOutputAt } });
    const f = follow(
      found('a', 0, at(-3_600_000)),
      ...Array(12).fill(found('', 1, at(-3_600_000))),
      found('b', 1, at(-3_587_000)),
    );
    await f.after();
    expect(liveStatus(f.view()).lines).toEqual(['A command is running.']);
    await f.after(12_000);
    expect(liveStatus(f.view()).lines).toEqual(['Still running.', 'No output for 12 seconds.']);
    await f.after(1_000);
    expect(liveStatus(f.view()).lines).toEqual(['A command is running.']);
  });

  it.each([
    [failure('denied', { code: 'capability_denied' }), 'unsupported'],
    [failure('denied', { code: 'insufficient_scope' }), 'denied'],
    [failure('signed_out'), 'denied'],
    [failure('missing', { code: 'not_found' }), 'gone'],
    [failure('error', { code: 'content_deleted', status: 410 }), 'gone'],
  ] as const)('does not ask again after %o', async (refusal, link) => {
    const f = follow(refusal);
    await f.after();
    await f.after(600_000);
    expect(f.cursors).toHaveLength(1);
    expect(f.view().link).toBe(link);
  });
});

/** Sections of one page, each with its own answer to its n-th read and the signal of that read. */
function sections(...answerOf: ((n: number) => Promise<ApiResult<SwarmOutputView>>)[]) {
  const page = createLivePage({ visible: () => true, now: Date.now, random: () => 0.5 });
  const all = answerOf.map((answerNow) => {
    const signals: AbortSignal[] = [];
    const views: LiveView[] = [];
    const stop = page.follow(
      (_cursor, signal) => {
        signals.push(signal);
        return answerNow(signals.length);
      },
      (view) => views.push(view),
    );
    return { stop, signals, views };
  });
  return { page, all, reads: () => all.reduce((sum, section) => sum + section.signals.length, 0) };
}
const never = () => new Promise<ApiResult<SwarmOutputView>>(() => {});
const after = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe('the open sections of one page', () => {
  it('back off together while reading fails, and all go on once it works', async () => {
    let down = true;
    const read = async () => (down ? failure('offline') : found('', 0));
    const { page, all, reads } = sections(read, read, read, read, read, read, read, read, read, read);
    // After 0, 2, 6, 14 and 30 seconds, however many sections are open.
    await after(30_000);
    expect(reads()).toBe(5);
    for (const section of all) expect(section.views.at(-1)?.link).toBe('reconnecting');
    down = false;
    page.poke();
    await after(10_000);
    for (const section of all) expect(section.views.at(-1)?.link).toBe('connected');
  });

  it('give the next turn to another one when the reading of one keeps failing', async () => {
    const { all } = sections(
      async () => failure('error', { status: 500 }),
      async () => found('', 0),
    );
    await after(60_000);
    expect(all[1]?.signals.length).toBeGreaterThan(3);
  });

  it('do not say that the others are cut off while only one keeps failing', async () => {
    const { all } = sections(
      async () => failure('error', { status: 500 }),
      async () => found('', 0),
    );
    await after(60_000);
    expect(all[0]?.views.at(-1)?.link).toBe('reconnecting');
    expect(new Set(all[1]?.views.map(({ link }) => link))).toEqual(new Set(['connected']));
  });

  it('all say within seconds that the page is cut off, also one that was idle', async () => {
    let down = false;
    const read = (command: Command) => async () => (down ? failure('offline') : found('', 0, { command }));
    const { all } = sections(read(running), read(done));
    await after(6_500);
    down = true;
    await after(4_000);
    for (const section of all) expect(section.views.at(-1)?.link).toBe('reconnecting');
  });

  it('do not count a section that failed, was closed and opened again as two', async () => {
    const fails = async () => failure('error', { status: 500 });
    const { page, all } = sections(fails);
    await after(100);
    all[0]?.stop();
    page.follow(fails, () => {});
    const links: string[] = [];
    page.follow(
      async () => found('', 0),
      ({ link }) => links.push(link),
    );
    await after(10_000);
    expect(new Set(links)).toEqual(new Set(['connected']));
  });

  it('read again at once when the network came back during a read that then fails', async () => {
    let fail = () => {};
    const { page, all } = sections((n) => {
      if (n < 6) return Promise.resolve(failure('offline'));
      if (n > 6) return Promise.resolve(found('back', 0));
      return new Promise((resolve) => {
        fail = () => resolve(failure('offline'));
      });
    });
    await after(62_000);
    expect(all[0]?.signals).toHaveLength(6);
    page.poke();
    fail();
    await after(1_000);
    expect(all[0]?.views.at(-1)).toMatchObject({ link: 'connected', parts: ['back'] });
  });

  it('give up the read of a section that closes, and do not wait for it', async () => {
    const { all } = sections(never, async () => found('', 0));
    await after();
    expect(all[1]?.signals).toHaveLength(0);
    all[0]?.stop();
    await after(600);
    expect(all[0]?.signals[0]?.aborted).toBe(true);
    expect(all[1]?.signals).toHaveLength(1);
  });

  it('tell nothing to a section that was closed while it was read', async () => {
    let release = (_: ApiResult<SwarmOutputView>) => {};
    const { all } = sections(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await after();
    all[0]?.stop();
    release(found('late', 0));
    await after(60_000);
    expect(all[0]?.views).toEqual([]);
  });

  it('start no second read while one is under way', async () => {
    const { page, reads } = sections(never, never);
    await after();
    page.poke();
    await after(5_000);
    expect(reads()).toBe(1);
  });
});

const SEEDS = [1, 7, 42, 1_234, 99_991];

describe('open sections that share the read limit of a run', () => {
  it.each([
    [3, 100],
    [3, 900],
    [10, 100],
    [10, 900],
  ])('lets each of %i go on, %i ms away', async (count, latency) => {
    const [page] = await share([count], latency);
    expect(page?.most()).toBe(1);
    for (const section of page?.followers ?? []) {
      // A turn takes the pause between reads or the way there and back.
      expect(section.longestGap()).toBeLessThan(count * Math.max(600, 2 * latency) + 2_000);
      expect(section.reads()).toBeGreaterThan(5);
      expect(section.refused()).toBe(0);
    }
  });

  it.each(SEEDS)('leaves no long wait to three pages at full rhythm (seed %i)', async (seed) => {
    const pages = await share([1, 3, 3], 100, { ms: 600_000, seed });
    for (const section of pages.flatMap((page) => page.followers)) {
      expect(section.longestGap()).toBeLessThan(8_000);
      expect(section.slower()).toBe(false);
    }
  });

  it.each(SEEDS)('lets a fourth page go on too (seed %i)', async (seed) => {
    const pages = await share([3, 3, 3, 1], 100, { ms: 600_000, seed });
    for (const section of pages.flatMap((page) => page.followers)) {
      expect(section.reads()).toBeGreaterThan(100);
      expect(section.longestGap()).toBeLessThan(30_000);
    }
  });

  it.each(SEEDS)('lets every page go on with a runtime that allows two reads a second (seed %i)', async (seed) => {
    const pages = await share([3, 3, 1], 100, { ms: 600_000, limit: 2, seed });
    for (const section of pages.flatMap((page) => page.followers)) {
      expect(section.reads()).toBeGreaterThan(20);
      expect(section.longestGap()).toBeLessThan(90_000);
    }
    expect(pages.some((page) => page.followers.some((section) => section.slower()))).toBe(true);
  });
});

describe('what is said about the output', () => {
  const view = (more: Partial<LiveView>): LiveView => ({
    parts: [],
    state: 'running',
    command: null,
    link: 'connected',
    quietMs: 0,
    slower: false,
    failure: null,
    ...more,
  });
  const said = (more: Partial<LiveView>) => liveStatus(view(more));

  it('announces the connection and the end, never what the commands do', () => {
    const connected = [{ command: running }, { command: done }, { command: running, quietMs: 42_000 }, {}];
    const other = [{ state: 'none' }, { state: 'waiting' }, { state: 'unavailable' }] as const;
    for (const more of [...connected, ...other]) expect(said(more).announce).toBe('Connected.');
    expect(said({ state: 'ended' }).announce).toBe('This workspace has ended.');
    expect(said({ link: 'loading', state: null }).announce).toBe('Loading the output…');
    expect(said({ link: 'reconnecting' }).announce).toBe('Reconnecting.');
    expect(said({ link: 'unsupported' }).announce).toBe('Not available for this run.');
    expect(said({ link: 'gone' }).announce).toBe('This output is not available any more.');
    expect(said({ link: 'denied' }).announce).toBe('Sign in again to see this output.');
  });

  it('names what the commands do', () => {
    expect(said({ command: running, quietMs: 9_999 }).lines).toEqual(['A command is running.']);
    expect(said({ command: running, quietMs: 42_900 }).lines).toEqual(['Still running.', 'No output for 42 seconds.']);
    expect(said({ command: done }).lines).toEqual(['No command is running.']);
    expect(said({}).lines).toEqual(['No command is running.']);
    expect(said({ state: 'none' }).lines).toEqual(['Nothing has run yet.']);
    expect(said({ state: 'waiting' }).lines).toEqual(['The agent is waiting. No command is running.']);
    expect(said({ state: 'unavailable' }).lines).toEqual(['The output cannot be read right now.']);
    expect(said({ state: 'ended' }).lines).toEqual([]);
    expect(said({ command: done, slower: true }).lines.at(-1)).toMatch(/^Updates are slower/);
  });
});
