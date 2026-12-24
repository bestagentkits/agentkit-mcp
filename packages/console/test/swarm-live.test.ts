import type { SwarmOutputView } from '@agentkit-mcp/core/console-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiResult, Failure } from '../src/app/api.js';
import { followOutput, KEPT_CHARS, type LiveView, liveStatus } from '../src/app/swarm-live.js';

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
  const follower = followOutput({
    read: async (cursor) => {
      cursors.push(cursor);
      return answers[Math.min(cursors.length, answers.length) - 1] as ApiResult<SwarmOutputView>;
    },
    visible: () => tab.visible,
    now: Date.now,
    onChange: (next) => {
      view = next;
    },
  });
  const after = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  return { follower, cursors, tab, after, view: () => view as unknown as LiveView };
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
    await f.after(500);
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
    f.follower.poke();
    await f.after();
    expect(f.cursors).toHaveLength(2);
    f.follower.stop();
    f.follower.poke();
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

  it('asks again a second later when the run was just read, without calling that an outage', async () => {
    const f = follow(found('a', 0), failure('rate_limited', { code: 'limit_reached', retryAfter: 60 }), found('b', 1));
    await f.after();
    await f.after(1_000);
    expect(f.view().link).toBe('connected');
    await f.after(1_000);
    expect(f.cursors).toHaveLength(3);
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

describe('what is said about the output', () => {
  const view = (more: Partial<LiveView>): LiveView => ({
    parts: [],
    state: 'running',
    command: null,
    link: 'connected',
    checkedAt: 50_000,
    failure: null,
    ...more,
  });
  const said = (more: Partial<LiveView>) => liveStatus(view(more));

  it('counts silence from the last thing a running command printed', () => {
    expect(said({ command: { ...running, lastOutputAt: 8_000 } })).toEqual({
      state: 'Still running.',
      detail: 'No output for 42 seconds.',
    });
    expect(said({ command: { ...running, lastOutputAt: 45_000 } })).toEqual({
      state: 'A command is running.',
      detail: null,
    });
    expect(said({ command: running }).detail).toBe('No output for 50 seconds.');
  });

  it('names each other state', () => {
    expect(said({ command: done }).state).toBe('No command is running.');
    expect(said({}).state).toBe('No command is running.');
    expect(said({ state: 'none' }).state).toBe('Nothing has run yet.');
    expect(said({ state: 'waiting' }).state).toBe('The agent is waiting. No command is running.');
    expect(said({ state: 'ended' }).state).toBe('This workspace has ended.');
    expect(said({ state: 'unavailable' }).state).toBe('The output cannot be read right now.');
    expect(said({ link: 'loading', state: null }).state).toBe('Loading the output…');
    expect(said({ link: 'reconnecting' }).state).toBe('Reconnecting.');
    expect(said({ link: 'unsupported' }).state).toBe('Not available for this run.');
    expect(said({ link: 'gone' }).state).toBe('This output is not available any more.');
    expect(said({ link: 'denied' }).state).toBe('Sign in again to see this output.');
  });
});
