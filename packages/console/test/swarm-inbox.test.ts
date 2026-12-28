import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import type { SessionView } from '../src/app/api.js';
import { inboxBudget, runInbox, viewedResult } from '../src/app/swarm-inbox.js';

const owner = () => ({ subject: 'owner' }) as SessionView;
const spend = {
  capMicros: 1_000_000,
  remainingMicros: 450_000,
  heldMicros: 200_000,
  unknownMicros: 50_000,
  actualMicros: 300_000,
  chargedMicros: 300_000,
  simulated: true,
} as SwarmRunView['spend'];
const run = (state: SwarmRunView['state'], ...states: SwarmRunView['assignments'][number]['state'][]) =>
  ({
    runId: `run-${state}`,
    state,
    finished: ['completed', 'partial', 'failed', 'cancelled', 'expired'].includes(state),
    lastSeq: 25,
    content: { state: 'available', availableUntil: 2000, runtimeDeletion: null },
    spend,
    assignments: states.map((state) => ({ state })),
  }) as SwarmRunView;
const result = ({ runId, state, content, spend }: SwarmRunView) =>
  ({ runId, state, content, spend }) as SwarmResultView;

describe('returning to Swarm', () => {
  it('shows each run once and gives a question priority over problems while other work continues', () => {
    const question = run('active', 'running', 'waiting_approval', 'blocked');
    const budget = run('waiting_budget', 'waiting_budget');
    const blocked = run('partial', 'failed', 'blocked', 'succeeded');
    const finished = run('completed', 'succeeded');
    const working = run('planning', 'running', 'waiting_budget');
    const inbox = runInbox(owner(), [working, question, budget, blocked, finished], 1000);
    expect(inbox.needsYou).toEqual([
      { run: question, hint: 'Review the request' },
      { run: budget, hint: 'Review the spending limit' },
    ]);
    expect(inbox.blocked).toEqual([{ run: blocked, hint: '1 failed · 1 blocked' }]);
    expect(inbox.active).toEqual([{ run: working, hint: '' }]);
    expect(inbox.finished).toEqual([{ run: finished, hint: 'Review the outcome' }]);
    expect(inbox.history).toEqual([]);
  });

  it('keeps a live problem visible until resolved and never prompts from stopped, stale or deleted work', () => {
    const working = run('active', 'blocked');
    const stale = { ...run('waiting_approval'), stale: true };
    const stopping = { ...run('waiting_budget'), cancelRequested: true };
    const gone = run('failed', 'failed');
    gone.content.availableUntil = 1000;
    const inbox = runInbox(owner(), [working, stale, stopping, gone], 1000);
    expect(inbox.blocked).toEqual([{ run: working, hint: '1 blocked' }]);
    expect(inbox.needsYou).toEqual([]);
    expect(inbox.history).toEqual([{ run: gone, hint: '' }]);
    expect(inbox.active.map(({ run }) => run)).toEqual([stale, stopping]);
  });

  it('remembers only the displayed revision for the current session, including finished problems', () => {
    const session = owner();
    const done = run('partial', 'failed');
    viewedResult(session, done, result(done), 1000);
    expect(runInbox(session, [done], 1000).history).toEqual([{ run: done, hint: 'Viewed in this tab' }]);
    expect(runInbox(owner(), [done], 1000).blocked).toHaveLength(1);
    expect(runInbox(session, [{ ...done, lastSeq: 26 }], 1000).blocked).toHaveLength(1);
    const settled = { ...done, spend: { ...done.spend, unknownMicros: 0 } };
    expect(runInbox(session, [settled], 1000).blocked).toHaveLength(1);
    viewedResult(session, done, result(settled), 1000);
    expect(runInbox(session, [settled], 1000).history).toHaveLength(1);
    const adjusted = { ...settled, spend: { ...settled.spend, chargedMicros: 0 } };
    expect(runInbox(session, [adjusted], 1000).blocked).toHaveLength(1);
  });

  it('never clears an update for a missing, mismatched, expired, stale or still collecting outcome', () => {
    const session = owner();
    const done = run('completed');
    viewedResult(session, done, result(run('failed')), 1000);
    viewedResult(session, done, result(done), 2000);
    viewedResult(session, { ...done, stale: true }, result(done), 1000);
    viewedResult(session, done, { ...result(done), content: { ...done.content, state: 'collecting' } }, 1000);
    expect(runInbox(session, [done], 1000).finished).toHaveLength(1);
  });

  it('distinguishes simulated spend, reservations and unsettled usage, never promising a balance without a cap', () => {
    expect(inboxBudget(spend)).toBe(
      'Simulation only · $0.30 metered · $0.30 charge of $1.00 · $0.20 reserved · $0.45 left · up to $0.05 unsettled',
    );
    expect(inboxBudget({ ...spend, capMicros: null, remainingMicros: null })).not.toContain('left');
    expect(inboxBudget({ ...spend, chargedMicros: 0, unknownMicros: 1 })).toContain(
      '$0.00 charge of $1.00 · $0.20 reserved · $0.45 left · up to $0.000001 unsettled',
    );
  });
});
