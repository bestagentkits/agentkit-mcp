import { describe, expect, it } from 'vitest';
import { SWARM_LIMITS } from '../../core/src/swarm/limits.js';
import { NAV, navListed, navLock, TITLES } from '../src/app/app.js';
import {
  boundText,
  describeEvent,
  diffLineKind,
  diffsIn,
  formatMoney,
  groupRuns,
  lastActivity,
  lastCheckpointAt,
  limitLabel,
  MAX_CAP_MICROS,
  neededFrom,
  openRequests,
  parseCap,
  progressLabel,
  proseOf,
  reasonLabel,
  runStatus,
  type SwarmEvent,
  suggestedCap,
  TEXT_LIMITS,
  timelineRows,
  titleOf,
} from '../src/app/swarm.js';

const event = (seq: number, type: SwarmEvent['type'], more: Partial<SwarmEvent> = {}): SwarmEvent => ({
  seq,
  at: seq * 1_000,
  type,
  assignmentId: null,
  attemptId: null,
  text: null,
  data: {},
  ...more,
});
const run = (state: Parameters<typeof runStatus>[0]['state'], more = {}) => ({
  state,
  finished: ['completed', 'partial', 'failed', 'cancelled', 'expired'].includes(state),
  cancelRequested: false,
  ...more,
});

describe('Swarm navigation', () => {
  const item = NAV.flatMap((section) => section.items).find((entry) => entry.path === '/swarm');
  if (!item) throw new Error('The Swarm entry is missing');

  it('is listed only once the instance is known to run Swarm', () => {
    expect(navListed(item, undefined)).toBe(false);
    const swarm = (enabled: boolean) => [
      { id: 'swarm', enabled, status: '', servicePrincipals: false, enterprisePrincipals: false },
    ];
    expect(navListed(item, swarm(false))).toBe(false);
    expect(navListed(item, swarm(true))).toBe(true);
  });

  it('opens for its owner scope, which the instance never advertises', () => {
    expect(navLock(item, ['mcp:manage'], ['swarm:read'])).toBe('needs swarm:manage');
    expect(navLock(item, ['swarm:manage'], ['swarm:read'])).toBeNull();
    expect(TITLES.swarm).toBe('Swarm');
  });

  it('leaves every other entry listed, on or off', () => {
    const others = NAV.flatMap((section) => section.items).filter((entry) => entry !== item);
    expect(others.every((entry) => navListed(entry, []))).toBe(true);
  });
});

describe('Swarm runs in words', () => {
  it('puts the runs that need the person first, then active, then finished', () => {
    const runs = [run('completed'), run('active'), run('waiting_budget'), run('paused'), run('waiting_approval')];
    const groups = groupRuns(runs);
    expect(groups.needsYou.map(({ state }) => state)).toEqual(['waiting_budget', 'waiting_approval']);
    expect(groups.active.map(({ state }) => state)).toEqual(['active', 'paused']);
    expect(groups.finished.map(({ state }) => state)).toEqual(['completed']);
  });

  it('asks nothing of the person once a run is being stopped', () => {
    const stopping = run('waiting_approval', { cancelRequested: true });
    expect(runStatus(stopping).label).toBe('Stopping');
    expect(neededFrom(stopping)).toBeNull();
  });

  it('never rounds an amount down to nothing', () => {
    expect(formatMoney(0)).toBe('$0.00');
    expect(formatMoney(1)).toBe('less than $0.01');
    expect(formatMoney(1_250_000)).toBe('$1.25');
  });

  it('says limits, progress and reasons plainly', () => {
    expect(limitLabel(5_400_000)).toBe('1 hour 30 minutes');
    expect(limitLabel(3_600_000)).toBe('1 hour');
    expect(progressLabel([])).toBe('No agent has started yet');
    expect(progressLabel([{ state: 'succeeded' }, { state: 'running' }])).toBe('1 of 2 agents done');
    expect(reasonLabel({ code: 'deadline_exceeded', message: 'raw' })).toBe('It ran out of time.');
    expect(reasonLabel({ code: 'internal', message: 'raw' })).toBe('raw');
    expect(reasonLabel(null)).toBeNull();
    expect(titleOf(`${'a'.repeat(200)}\nmore`)).toHaveLength(120);
  });

  it('accepts only a cap above the current one that the gateway would take', () => {
    expect(MAX_CAP_MICROS).toBe(SWARM_LIMITS.maxCapMicros);
    expect(suggestedCap(5_000_000)).toBe(10_000_000);
    expect(suggestedCap(15_000_000)).toBe(MAX_CAP_MICROS);
    expect(parseCap('$7.50', 5_000_000)).toBe(7_500_000);
    for (const text of ['', '5', '4.99', '20.01', '1e1', '-6', '6.001', 'ten']) {
      expect(parseCap(text, 5_000_000), text).toBeNull();
    }
  });
});

describe('Swarm events in words', () => {
  it('keeps only the requests nobody answered', () => {
    const ask = (seq: number, requestId: string) =>
      event(seq, 'approval.requested', { text: `Do ${requestId}`, data: { requestId } });
    const events = [
      ask(1, 'a'),
      ask(2, 'b'),
      event(3, 'approval.resolved', { data: { requestId: 'a', decision: 'approved' } }),
    ];
    expect(openRequests(events)).toEqual([{ requestId: 'b', action: 'Do b', at: 2_000 }]);
  });

  it('says a state once when the run only takes over the state of its agent', () => {
    const state = (seq: number, type: 'run.state' | 'assignment.state', to: string) =>
      event(seq, type, { data: { state: to, reason: null } });
    const events = [
      state(1, 'run.state', 'planning'),
      state(2, 'assignment.state', 'running'),
      state(3, 'run.state', 'active'),
      state(4, 'run.state', 'waiting_budget'),
    ];
    expect(timelineRows(events).map(({ seq }) => seq)).toEqual([1, 2, 4]);
  });

  it('finds the last activity of one agent and the last saved progress', () => {
    const events = [
      event(1, 'activity', { assignmentId: 'one', text: 'first' }),
      event(2, 'checkpoint.saved', { assignmentId: 'one' }),
      event(3, 'activity', { assignmentId: 'one', text: 'second' }),
      event(4, 'activity', { assignmentId: 'two', text: 'other' }),
    ];
    expect(lastActivity(events, 'one')?.text).toBe('second');
    expect(lastActivity(events, 'three')).toBeNull();
    expect(lastCheckpointAt(events)).toBe(2_000);
    expect(lastCheckpointAt([])).toBeNull();
  });

  it('describes a step without codes or ids, one it does not know included', () => {
    expect(describeEvent(event(1, 'run.state', { data: { state: 'waiting_budget' } })).title).toBe(
      'Run: needs more budget',
    );
    expect(describeEvent(event(2, 'budget.cap_raised', { data: { capMicros: 7_500_000 } })).title).toBe(
      'You raised the cap to $7.50',
    );
    const saved = describeEvent(event(3, 'artifact.saved', { data: { artifactId: 'x', kind: 'patch', bytes: 2_048 } }));
    expect(saved).toMatchObject({ title: 'Saved: code changes', detail: '2.0 KB' });
    const unknown = { ...event(4, 'activity', { text: 'Something new' }), type: 'later.kind' } as unknown as SwarmEvent;
    expect(describeEvent(unknown).title).toBe('Something new');
  });
});

describe('agent text', () => {
  it('is bounded and says when it was cut', () => {
    expect(boundText('a\nb')).toEqual({ lines: ['a', 'b'], cut: false });
    const long = boundText('x\n'.repeat(TEXT_LIMITS.lines + 5));
    expect(long.lines).toHaveLength(TEXT_LIMITS.lines);
    expect(long.cut).toBe(true);
    expect(boundText('x'.repeat(TEXT_LIMITS.chars + 1)).cut).toBe(true);
  });

  it('recognises a diff only where one is', () => {
    const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same';
    expect(diffsIn(diff)).toEqual([diff]);
    expect(diffsIn(`Fixed it.\n\`\`\`diff\n${diff}\n\`\`\`\nDone.`)).toEqual([diff]);
    expect(proseOf(`Fixed it.\n\`\`\`diff\n${diff}\n\`\`\`\nDone.`)).toBe('Fixed it.\n\nDone.');
    expect(proseOf(diff)).toBe('Shared code changes');
    expect(proseOf('--- not a diff')).toBe('--- not a diff');
    expect(diffsIn('- one point\n+ another')).toEqual([]);
    expect(diff.split('\n').map(diffLineKind)).toEqual(['file', 'file', 'file', 'hunk', 'remove', 'add', 'same']);
  });
});
