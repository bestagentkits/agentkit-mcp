import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import {
  groupRuns,
  neededFrom,
  needsBudget,
  outputOf,
  progressLabel,
  runStatus,
  type SwarmEvent,
} from '../src/app/swarm.js';
import {
  canSteer,
  checksNote,
  costLabel,
  latestDiffs,
  moveOffers,
  overlapsOf,
  requestsOf,
  stopOffer,
  taskCounts,
  taskStatus,
  tasksOf,
} from '../src/app/swarm-tasks.js';

type Assignment = SwarmRunView['assignments'][number];

const task = (id: string, state: Assignment['state'], more: Partial<Assignment> = {}): Assignment => ({
  id,
  title: `Task ${id}`,
  state,
  attempts: 1,
  dependsOn: [],
  reason: null,
  effects: [],
  actualMicros: 0,
  ...more,
});
const run = (assignments: Assignment[], more: Partial<SwarmRunView> = {}) =>
  ({
    state: 'active',
    finished: false,
    cancelRequested: false,
    pausedByOwner: false,
    assignments,
    ...more,
  }) as SwarmRunView;
/** What the page says of one task: its status, the sentence, and the tasks the sentence leads to. */
const said = (view: SwarmRunView, id: string) => {
  const tasks = tasksOf(view);
  const one = tasks.find((other) => other.id === id);
  if (!one) throw new Error(`No task ${id}`);
  const { label, note, on } = taskStatus(one, tasks, view);
  return [label, note, on.map((other) => other.id)];
};
const reason = (code: string, message = 'raw') => ({ code, message, retryable: false }) as Assignment['reason'];

describe('The tasks of a run in words', () => {
  it('offers no directions to a task whose agent is lost or not started', () => {
    const view = run([task('a', 'running'), task('b', 'recovering'), task('c', 'pending')]);
    const tasks = tasksOf(view);
    expect(tasks.map((task) => canSteer({ ...task, number: 1 }, tasks, view))).toEqual([true, false, false]);
  });

  it('names the unfinished work a task waits for', () => {
    const view = run([
      task('a', 'succeeded'),
      task('b', 'running'),
      task('c', 'pending', { dependsOn: ['a', 'b'] }),
      task('d', 'pending', { dependsOn: ['a'] }),
    ]);
    expect(said(view, 'c')).toEqual(['Waiting', 'Waiting for', ['b']]);
    expect(said(view, 'd')).toEqual(['Waiting', 'Waiting for its turn.', []]);
    expect(said(view, 'b')).toEqual(['Working', null, []]);
  });

  it('leads from blocked work to what really failed, through any work between', () => {
    const blocked = { reason: reason('dependency_failed') };
    const view = run([
      task('a', 'failed', { reason: reason('deadline_exceeded') }),
      task('b', 'blocked', { dependsOn: ['a'], ...blocked }),
      task('c', 'blocked', { dependsOn: ['b'], ...blocked }),
    ]);
    expect(said(view, 'c')).toEqual(['Blocked', 'It could not start, because it needed the result of', ['a']]);
    expect(said(view, 'a')).toEqual(['Failed', 'It ran out of time.', []]);
  });

  it('asks for more budget only when no other work can leave some', () => {
    const waiting = task('a', 'waiting_budget', { reason: reason('budget_exhausted') });
    const busy = run([waiting, task('b', 'running')]);
    expect(said(busy, 'a')).toEqual([
      'Waiting',
      'Waiting for money. It goes on once other tasks leave enough, or when you raise the limit.',
      [],
    ]);
    expect([needsBudget(busy), neededFrom(busy)]).toEqual([false, null]);
    const stuck = run([waiting, task('b', 'waiting_approval')], { state: 'waiting_approval' });
    expect(said(stuck, 'a')).toEqual(['Needs more budget', 'It goes on when you raise the limit.', []]);
    // Both are for the person: the answer does not hide the money.
    expect([needsBudget(stuck), neededFrom(stuck)]).toEqual([true, 'answer']);
  });

  it.each(['running', 'recovering', 'paused'] as const)('asks for no money beside a task that is %s', (state) => {
    const view = run([task('a', 'waiting_budget'), task('b', state)]);
    expect([needsBudget(view), neededFrom(view)]).toEqual([false, null]);
  });

  it('asks for no money while another task sleeps and may still leave some', () => {
    const waiting = task('a', 'waiting_budget', { reason: reason('budget_exhausted') });
    const view = run([waiting, task('b', 'sleeping')], { state: 'waiting_budget' });
    expect([needsBudget(view), neededFrom(view)]).toEqual([false, null]);
    expect(runStatus(view)).toEqual(runStatus(run([task('b', 'sleeping')], { state: 'sleeping' })));
    expect(groupRuns([view]).active).toHaveLength(1);
    const alone = run([waiting, task('b', 'succeeded')], { state: 'waiting_budget' });
    expect([needsBudget(alone), neededFrom(alone)]).toEqual([true, 'budget']);
  });

  it('says that a run needs the person also while its other tasks work', () => {
    const view = run([task('a', 'waiting_approval'), task('b', 'running')]);
    expect(neededFrom(view)).toBe('answer');
    expect(runStatus(view)).toEqual({ label: 'Needs your answer', tone: 'warn' });
    expect(groupRuns([view]).needsYou).toHaveLength(1);
    expect(neededFrom({ ...view, cancelRequested: true })).toBeNull();
  });

  it('promises nothing to work that is paused', () => {
    const paused = run([task('a', 'pending'), task('b', 'waiting_budget')], { state: 'paused', pausedByOwner: true });
    expect(said(paused, 'a')[1]).toBe('It starts after you resume the run.');
    expect(said(paused, 'b')).toEqual([
      'Waiting',
      'Waiting for money. Resume the run first; then it goes on once there is enough.',
      [],
    ]);
  });

  it('asks for nothing and calls nothing at work once the run is being stopped or over', () => {
    const open = [
      'pending',
      'running',
      'waiting_approval',
      'waiting_budget',
      'paused',
      'sleeping',
      'recovering',
    ] as const;
    const tasks = [...open.map((state) => task(state, state)), task('done', 'succeeded'), task('bad', 'failed')];
    const labels = (view: SwarmRunView) => taskCounts(view).map(({ label }) => label);
    const stopping = run(tasks, { cancelRequested: true });
    // The last state known of a run whose runtime was lost.
    const lost = run(tasks, { state: 'failed', finished: true });
    for (const state of open) {
      expect(said(stopping, state)).toEqual(['Stopping', null, []]);
      expect(said(lost, state)).toEqual(['Not finished', null, []]);
    }
    expect(said(lost, 'done')[0]).toBe('Done');
    expect(labels(stopping)).toEqual(['7 stopping', '1 failed', '1 finished']);
    expect(labels(lost)).toEqual(['1 failed', '7 not finished', '1 finished']);
    expect(labels({ ...lost, cancelRequested: true })).toEqual(labels(lost));
  });

  it('drops the question of a task that ended, and keeps one it cannot place', () => {
    const ask = (seq: number, assignmentId: string | null) =>
      ({
        version: 1,
        seq,
        type: 'approval.requested',
        assignmentId,
        text: 'Do it',
        data: { requestId: `r${seq}` },
        at: seq,
        attemptId: null,
      }) as SwarmEvent;
    const events = [ask(1, 'a'), ask(2, 'b'), ask(3, 'gone'), ask(4, null)];
    const asked = (view: SwarmRunView) => requestsOf(view, events).map(({ requestId }) => requestId);
    const waiting = task('b', 'waiting_approval');
    for (const state of ['succeeded', 'failed', 'blocked', 'cancelled'] as const) {
      expect(asked(run([task('a', state), waiting]))).toEqual(['r2', 'r3', 'r4']);
    }
    expect(asked(run([task('a', 'running'), waiting]))).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(asked(run([waiting], { cancelRequested: true }))).toEqual([]);
    expect(asked(run([waiting], { finished: true }))).toEqual([]);
  });

  it('counts what needs the person first and leaves out what there is none of', () => {
    const tasks = [
      task('a', 'succeeded'),
      task('b', 'running'),
      task('c', 'recovering'),
      task('d', 'pending'),
      task('e', 'waiting_approval'),
      task('f', 'failed'),
      task('g', 'blocked'),
    ];
    expect(taskCounts(run(tasks)).map(({ label }) => label)).toEqual([
      '1 needs you',
      '2 working',
      '1 waiting',
      '1 failed',
      '1 blocked',
      '1 finished',
    ]);
    expect(progressLabel(tasks)).toBe('1 of 7 tasks finished');
    expect(progressLabel(tasks.slice(0, 1))).toBe('1 of 1 agent done');
  });

  it('shows the cost and links that were settled after the end', () => {
    const effect = { kind: 'pull_request', target: 'acme/shop', state: 'applied' as const, receipt: null };
    const view = run([task('a', 'succeeded', { actualMicros: 1 }), task('b', 'succeeded', { actualMicros: 3 })], {
      runId: 'run_1',
    });
    const result = { runId: 'run_1', assignments: [{ id: 'a', actualMicros: 2, effects: [effect] }] };
    expect(tasksOf(view, result as SwarmResultView)).toMatchObject([
      { actualMicros: 2, effects: [effect] },
      { actualMicros: 3, effects: [] },
    ]);
    expect(tasksOf(view, { ...result, runId: 'run_2' } as SwarmResultView)[0]?.actualMicros).toBe(1);
  });

  it('reads an answer with fields missing, added or of a value it does not know', () => {
    const older = { id: 'a', title: 'Old', state: 'pending', attempts: 0, reason: null };
    const newer = { ...task('b', 'pending'), state: 'dreaming', dependsOn: ['gone', 'b'], mood: 'good' };
    const view = run([older, newer] as unknown as Assignment[]);
    expect(tasksOf(view)[0]).toMatchObject({ dependsOn: [], effects: [], actualMicros: null });
    expect(said(view, 'a')).toEqual(['Waiting', 'Waiting for its turn.', []]);
    expect(said(view, 'b')).toEqual(['Unknown', null, []]);
    expect(taskCounts(view).map(({ label }) => label)).toEqual(['1 waiting', '1 unknown']);
    // Work that names itself, or each other, as what failed must not hang the page.
    const loop = run([
      task('a', 'blocked', { dependsOn: ['b'], reason: reason('dependency_failed') }),
      task('b', 'blocked', { dependsOn: ['a'], reason: reason('dependency_failed') }),
    ]);
    expect(said(loop, 'a')).toEqual(['Blocked', 'Work it depended on did not finish.', []]);
  });

  it('reports metered and unconfirmed usage without promising a charge for an individual task', () => {
    const view = run([task('a', 'succeeded', { actualMicros: 120_000, unknownMicros: 50_000 })], { runId: 'run_1' });
    const label = (result?: unknown) => costLabel(tasksOf(view, result as SwarmResultView)[0] as Assignment);
    expect(label()).toBe('Metered $0.12 · up to $0.05 unconfirmed');
    const settled = { runId: 'run_1', assignments: [{ id: 'a', actualMicros: 170_000, unknownMicros: 0 }] };
    expect(label(settled)).toBe('Metered $0.17');
    expect(costLabel({ actualMicros: 1, unknownMicros: 2 })).toBe('Metered $0.000001 · up to $0.000002 unconfirmed');
    expect(costLabel({ actualMicros: null })).toBeNull();
  });

  it('says that finished work is being published, and when paused work goes on by itself', () => {
    const view = run([
      task('a', 'running', { delivering: true }),
      task('b', 'recovering', { retryAt: Date.UTC(2026, 0, 1), reason: reason('unheard_of', 'The provider is busy.') }),
    ]);
    expect(said(view, 'a')).toEqual(['Publishing', 'Its work is done and is being published.', []]);
    expect(said(view, 'b')[1]).toMatch(/It goes on by itself at .+\.$/);
    expect(taskCounts(view).map(({ label }) => label)).toEqual(['2 working']);
    expect(said({ ...view, cancelRequested: true }, 'b')[1]).toBeNull();
  });

  it('offers to stop one issue, names what waits for it and what stays', () => {
    const draft = { kind: 'pull_request', target: 'acme/shop', state: 'applied' as const, receipt: null };
    const view = run(
      [
        task('a', 'running', { number: 12, effects: [draft] }),
        task('b', 'pending', { number: 13, dependsOn: ['a'] }),
        task('c', 'succeeded', { number: 14 }),
        task('review', 'pending', { dependsOn: ['a', 'b', 'c'] }),
      ],
      { repository: 'acme/shop' },
    );
    const offer = (id: string, more: Partial<SwarmRunView> = {}) => {
      const now = { ...view, ...more };
      const tasks = tasksOf(now);
      return stopOffer(tasks.find((other) => other.id === id) as (typeof tasks)[number], tasks, now);
    };
    expect(offer('a')).toMatchObject({
      label: 'Stop issue #12',
      consequences:
        'It stops for good, and the others go on. What it saved is kept. Its draft pull request stays open.',
      waits: [{ id: 'b' }],
    });
    expect(offer('b', { repository: null })).toMatchObject({ label: 'Stop task 13', waits: [] });
    expect([
      offer('c'),
      offer('review'),
      offer('a', { cancelRequested: true }),
      offer('a', { finished: true }),
    ]).toEqual([null, null, null, null]);
  });

  it('offers a move only to work that has not started and that nothing holds in its place', () => {
    const fresh = (id: string, number: number, dependsOn: string[] = []) =>
      task(id, 'pending', { number, dependsOn, attempts: 0 });
    const view = run([
      task('a', 'running', { number: 1 }),
      fresh('b', 2, ['a']),
      task('again', 'pending', { number: 3 }),
      fresh('c', 4),
      fresh('d', 5, ['c']),
      fresh('e', 6),
      task('review', 'pending', { attempts: 0 }),
    ]);
    const offers = (more: Partial<SwarmRunView> = {}) => {
      const now = { ...view, ...more };
      const tasks = tasksOf(now);
      return tasks.flatMap((one) => {
        const { up, end } = moveOffers(one, tasks, now);
        return up || end ? [[one.id, up?.id ?? null, end]] : [];
      });
    };
    expect(offers()).toEqual([
      ['b', null, true],
      ['c', 'b', false],
      ['d', null, true],
      ['e', 'd', false],
    ]);
    expect([offers({ cancelRequested: true }), offers({ finished: true })]).toEqual([[], []]);
    const one = [fresh('b', 2), task('review', 'pending', { attempts: 0 })];
    expect(offers({ assignments: one })).toEqual([]);
  });

  it('names an issue by its number too, and a task by its title alone', () => {
    const tasks = [task('a', 'running', { number: 12 }), task('review', 'pending')];
    const titles = (repository: string | null) => tasksOf(run(tasks, { repository })).map(({ title }) => title);
    expect(titles('acme/shop')).toEqual(['#12 Task a', 'Task review']);
    expect(titles(null)).toEqual(['Task a', 'Task review']);
  });

  it('names the issues that change the same file', () => {
    const tasks = [task('a', 'succeeded', { number: 12 }), task('b', 'succeeded', { number: 13 })];
    const overlaps = [{ path: 'src/a.ts', assignmentIds: ['a', 'b'] }];
    expect(overlapsOf(run(tasks, { repository: 'acme/shop', overlaps }))).toEqual([
      '#12 and #13 change the same file, src/a.ts. Their drafts may conflict.',
    ]);
    expect(overlapsOf(run(tasks))).toEqual([]);
  });

  it('keeps the move of a task out of its output, also once the task has started', () => {
    const event = (seq: number, assignmentId: string, attemptId: string | null, text: string | null) =>
      ({ version: 1, seq, type: 'activity', assignmentId, text, data: {}, at: seq, attemptId }) as SwarmEvent;
    const moved = event(1, 'b', null, 'Moved before "Task a"');
    expect(outputOf([moved], 'b')).toBe('');
    const started = [
      moved,
      event(2, 'b', 'b-1', 'Reading.'),
      event(3, 'a', 'a-1', 'Other'),
      event(4, 'b', 'b-1', null),
    ];
    expect(outputOf([...started, event(5, 'b', 'b-2', 'Done.')], 'b')).toBe('Reading.\nDone.');
  });

  it('keeps the latest code changes of each task apart', () => {
    const event = (seq: number, assignmentId: string, text: string) =>
      ({ version: 1, seq, type: 'activity', assignmentId, text, data: {}, at: seq, attemptId: null }) as SwarmEvent;
    const diff = (line: string) => `\`\`\`diff\n+${line}\n\`\`\``;
    const events = [event(1, 'a', diff('one')), event(2, 'b', diff('two')), event(3, 'a', diff('three'))];
    expect(latestDiffs([...events, event(4, 'b', 'No diff')])).toEqual([
      ['a', '+three'],
      ['b', '+two'],
    ]);
  });
});

describe('the checks of an open draft', () => {
  it('are named honestly, and not while the task waits for something else', () => {
    expect(checksNote({ state: 'sleeping', checks: 'waiting' })?.label).toBe('Waiting for checks');
    expect(checksNote({ state: 'running', checks: 'fixing' })?.label).toBe('Fixing checks');
    expect(checksNote({ state: 'waiting_approval', checks: 'fixing' })).toBeNull();
    expect(checksNote({ state: 'running' })).toBeNull();
  });
});
