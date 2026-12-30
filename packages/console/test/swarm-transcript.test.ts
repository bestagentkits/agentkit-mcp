import type { SwarmTranscriptEntry, SwarmTranscriptView } from '@agentkit-mcp/core/console-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiResult } from '../src/app/api.js';
import type { SwarmEvent } from '../src/app/swarm.js';
import { ganttOf, place, stack } from '../src/app/swarm-gantt.js';
import {
  conversationOf,
  followTranscript,
  inputPreview,
  interruptedIn,
  mergeEntries,
  percent,
  statusByAgent,
  type Transcript,
  toolTitle,
  usageFigures,
  usageLine,
} from '../src/app/swarm-transcript.js';

const base = { assignmentId: 'main', attemptId: 'a1' };
const message = (id: string, seq: number, at: number, text = 'hi', done = true): SwarmTranscriptEntry => ({
  ...base,
  id,
  seq,
  at,
  kind: 'message',
  text,
  done,
  usage: null,
});
const tool = (id: string, seq: number, at: number): SwarmTranscriptEntry => ({
  ...base,
  id,
  seq,
  at,
  kind: 'tool',
  name: 'web.search',
  input: '{"query":"prices"}',
  output: 'found',
  state: 'completed',
  durationMs: 2_000,
  truncated: false,
});
const changes = (seq: number, attemptId: string): SwarmTranscriptEntry => ({
  ...base,
  attemptId,
  id: 'changes',
  seq,
  at: seq,
  kind: 'changes',
  files: 1,
  added: 2,
  removed: 1,
  diff: 'd',
  truncated: false,
});
const status = (seq: number, attemptId: string): SwarmTranscriptEntry => ({
  ...base,
  attemptId,
  id: 'status',
  seq,
  at: seq,
  kind: 'status',
  model: { provider: 'deepseek', model: 'deepseek-flash', effort: null },
  context: null,
  todos: [],
  connectors: [],
});
const event = (seq: number, at: number, type: string, data: Record<string, unknown> = {}, text?: string) =>
  ({ seq, at, type, data, text, assignmentId: 'main' }) as unknown as SwarmEvent;

describe('transcript data', () => {
  it('replaces an entry written again and keeps entries of another attempt', () => {
    const first = mergeEntries([], [message('m1', 1, 10, 'He', false), tool('t1', 2, 20)]);
    const next = mergeEntries(first, [message('m1', 3, 10, 'Hello'), { ...message('m1', 4, 30), attemptId: 'a2' }]);
    expect(next.map((entry) => [entry.id, entry.attemptId, entry.seq])).toEqual([
      ['m1', 'a1', 3],
      ['t1', 'a1', 2],
      ['m1', 'a2', 4],
    ]);
    expect(mergeEntries(next, [message('m1', 1, 10, 'old')])[0]?.seq).toBe(3);
  });

  it('works out figures only from what was given', () => {
    const usage = { inputUnits: 200, cachedInputUnits: 800, outputUnits: 100, durationMs: 2_000 };
    expect(usageFigures(usage)).toEqual({ read: 1_000, written: 100, perSecond: 50, cacheHit: 80 });
    expect(usageLine(usage)).toBe('1,000 tokens read · 100 written · 50 tokens/s · 80% from cache');
    expect(usageLine({ inputUnits: 0, cachedInputUnits: 0, outputUnits: 5, durationMs: 0 })).toContain(
      'speed not available · cache use not available',
    );
    expect(usageLine(null)).toBe('Token count not available');
    expect(percent(1, 0)).toBe('Not available');
    expect(percent(1, 1_000)).toBe('under 1%');
    expect(percent(30, 100)).toBe('30%');
  });

  it('names tools and previews their input in words', () => {
    expect(toolTitle('mcp__notes.add_page')).toBe('Mcp notes add page');
    expect(inputPreview('{"query":"prices","limit":3}')).toBe('prices · 3');
    expect(inputPreview('ls\n-la')).toBe('ls -la');
    expect(inputPreview('x'.repeat(200))).toHaveLength(80);
  });

  it('keeps the last saved changes when a newer attempt saved none', () => {
    const agent = statusByAgent([status(5, 'a2'), status(2, 'a1'), changes(3, 'a1')]).get('main');
    expect(agent?.status.attemptId).toBe('a2');
    expect(agent?.changes?.added).toBe(2);
  });

  it('puts replies and steps in order without repeating the activity of an agent', () => {
    const events = [event(1, 5, 'activity', {}, 'Working'), event(2, 40, 'steer.accepted')];
    expect(conversationOf(events, []).map((item) => item.key)).toEqual(['event-1', 'event-2']);
    const items = conversationOf(events, [message('m1', 1, 10), tool('t1', 2, 20), status(3, 'a1'), changes(4, 'a1')]);
    expect(items.map((item) => item.entry?.id ?? item.event?.type)).toEqual(['m1', 't1', 'steer.accepted']);
  });
});

describe('entries nothing more can come for', () => {
  const working = (state: string, finished = false) =>
    ({ finished, assignments: [{ id: 'main', title: 'Fix it', state }] }) as unknown as Parameters<
      typeof interruptedIn
    >[0];
  const old = { ...tool('t1', 1, 10), state: 'running', durationMs: null } as SwarmTranscriptEntry;
  const next = { ...message('m1', 2, 30, '', false), attemptId: 'a2' };
  const started = { ...event(1, 20, 'attempt.started'), attemptId: 'a2' };

  it('are those of an earlier attempt, or of an agent that is not working', () => {
    expect(interruptedIn(working('running'), [], [old])(old)).toBe(false);
    expect(interruptedIn(working('running'), [started], [old])(old)).toBe(true);
    expect(interruptedIn(working('running'), [], [old, next])(old)).toBe(true);
    expect(interruptedIn(working('running'), [started], [old, next])(next)).toBe(false);
    expect(interruptedIn(working('recovering'), [], [old])(old)).toBe(true);
    expect(interruptedIn(working('running', true), [], [old])(old)).toBe(true);
  });

  it('do not stretch a bar of the chart to now', () => {
    const run = { ...working('running'), createdAt: 0 } as Parameters<typeof ganttOf>[0];
    const bar = ganttOf(run, [started], [old], 9_000).rows[0]?.bars.find(({ lane }) => lane === 'tool');
    expect(bar).toMatchObject({ from: 10, to: 10, detail: expect.stringContaining('Not finished') });
  });

  it('keep a finished reply without words, for its figures', () => {
    const silent = message('m2', 3, 40, '');
    const usage = { inputUnits: 1, cachedInputUnits: 0, outputUnits: 2, durationMs: 3 };
    expect(conversationOf([], [silent])).toEqual([]);
    expect(conversationOf([], [{ ...silent, usage } as SwarmTranscriptEntry])).toHaveLength(1);
  });
});

describe('gantt', () => {
  const run = {
    createdAt: 0,
    finished: false,
    assignments: [
      { id: 'main', title: 'Fix it', state: 'running' },
      { id: 'other', title: 'Wait', state: 'pending' },
    ],
  } as unknown as Parameters<typeof ganttOf>[0];

  it('draws working, waiting and tool calls over real time', () => {
    const events = [
      event(1, 1_000, 'attempt.started'),
      event(2, 4_000, 'assignment.state', { state: 'waiting_approval' }),
      event(3, 6_000, 'assignment.state', { state: 'running' }),
      event(4, 9_000, 'assignment.state', { state: 'succeeded' }),
    ];
    const chart = ganttOf(run, events, [tool('t1', 1, 2_000)], 10_000);
    expect([chart.start, chart.end]).toEqual([0, 10_000]);
    const bars = chart.rows[0]?.bars ?? [];
    expect(bars.filter((bar) => bar.lane === 'state').map((bar) => [bar.label, bar.from, bar.to])).toEqual([
      ['Working', 1_000, 4_000],
      ['Needs your answer', 4_000, 6_000],
      ['Working', 6_000, 9_000],
    ]);
    expect(bars.find((bar) => bar.lane === 'tool')).toMatchObject({ from: 2_000, to: 4_000, label: 'Web search' });
    expect(chart.rows[1]?.bars).toEqual([]);
    expect(place(chart, 2_000, 4_000)).toEqual({ left: 20, width: 20 });
  });

  it('puts boxes that would cover each other on lines of their own', () => {
    const at = (left: number) => ({ left, width: 24 });
    expect(stack([at(0), at(0), at(10), at(24), at(30)])).toEqual([0, 1, 2, 0, 1]);
  });

  it('ends an open part now, and at the last event once the run is over', () => {
    const events = [event(1, 1_000, 'attempt.started')];
    expect(ganttOf(run, events, [], 8_000).rows[0]?.bars[0]?.to).toBe(8_000);
    const over = ganttOf({ ...run, finished: true }, [...events, event(2, 3_000, 'checkpoint.saved')], [], 90_000);
    expect(over.end).toBe(3_000);
  });
});

describe('following a transcript', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const page = (entries: SwarmTranscriptEntry[], next: number, more = false): ApiResult<SwarmTranscriptView> =>
    ({ ok: true, data: { entries, next, more, trimmed: false }, receivedAt: 0 }) as ApiResult<SwarmTranscriptView>;
  function follow(answers: ApiResult<SwarmTranscriptView>[]) {
    const afters: number[] = [];
    const run = { working: true, finished: false };
    let visible = true;
    let seen: Transcript | null = null;
    const follower = followTranscript({
      read: async (after) => {
        afters.push(after);
        return answers.shift() ?? page([], after);
      },
      run: () => run,
      visible: () => visible,
      now: () => Date.now(),
      onChange: (next) => {
        seen = next;
      },
      onSignedOut: () => undefined,
    });
    return { follower, afters, run, hide: (hidden: boolean) => (visible = !hidden), seen: () => seen };
  }

  it('reads every second from where it stopped, and ends once the run is over', async () => {
    const reader = follow([page([message('m1', 1, 1)], 1, true), page([tool('t1', 2, 2)], 2)]);
    await vi.advanceTimersByTimeAsync(10);
    expect(reader.afters).toEqual([0, 1]);
    expect(reader.seen()?.entries).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reader.afters).toEqual([0, 1, 2]);
    reader.run.finished = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reader.afters).toEqual([0, 1, 2, 2]);
  });

  it('reads nothing while the tab is hidden', async () => {
    const reader = follow([]);
    await vi.advanceTimersByTimeAsync(10);
    reader.hide(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reader.afters).toHaveLength(1);
    reader.hide(false);
    reader.follower.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(reader.afters).toHaveLength(2);
    reader.follower.stop();
  });

  it('gives up where no transcript is kept', async () => {
    const reader = follow([
      { ok: false, kind: 'denied', status: 403, code: 'capability_denied', message: '', receivedAt: 0 },
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reader.afters).toHaveLength(1);
    expect(reader.seen()?.link).toBe('unavailable');
  });
});
