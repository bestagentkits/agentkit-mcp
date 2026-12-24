import { describe, expect, it } from 'vitest';
import { changeText, problemText, runState, workflowText } from '../src/app/pages/run-summary.js';

type Run = Parameters<typeof runState>[0];
const shared = { headline: '', startedAt: '', lastActivityAt: '', ongoing: false };
const calls = { total: 1, succeeded: 1, failed: 0, refused: 0, unclear: 0, waited: 0 };
const agent = (over: Partial<Extract<Run, { kind: 'agent' }>> = {}): Run => ({
  ...shared,
  kind: 'agent',
  app: null,
  serviceClient: false,
  calls,
  changed: 0,
  changes: [],
  problems: [],
  workflows: [],
  ...over,
});
const swarm = (state: string, ongoing: boolean): Run => ({
  ...shared,
  kind: 'swarm',
  ongoing,
  state,
  spentMicros: null,
  url: null,
});
const workflow = { name: 'weekly report', count: 1, failedStep: null, errorCode: null, lastAt: '' };

describe('what your agents did', () => {
  it('says how each run went, a problem before anything else', () => {
    expect(runState(agent()).label).toBe('no problems');
    expect(runState(agent({ ongoing: true })).label).toBe('active');
    const refused = {
      kind: 'workflow',
      server: null,
      tool: 'nightly',
      count: 1,
      outcome: 'refused',
      code: 'x',
    } as const;
    expect(runState(agent({ ongoing: true, problems: [refused] }))).toEqual({
      tone: 'warn',
      label: 'had problems',
    });
    expect(runState(agent({ workflows: [{ ...workflow, status: 'failed' }] })).label).toBe('had problems');
    expect(runState(swarm('waiting_budget', true)).label).toBe('needs you');
    expect(runState(swarm('paused', true)).label).toBe('paused');
    expect(runState(swarm('active', true)).label).toBe('working');
    expect(runState(swarm('completed', false)).label).toBe('finished');
    expect(runState(swarm('partial', false))).toEqual({ tone: 'warn', label: 'partial' });
  });

  it('writes changes, problems and workflows as sentences', () => {
    const problem = { kind: 'tool', server: 'notes', tool: 'save', count: 1 } as const;
    expect(changeText({ server: 'notes', tool: 'save', count: 3, certain: true })).toBe('save on notes, 3 times');
    expect(changeText({ server: null, tool: 'save', count: 1, certain: false })).toContain('does not say');
    expect(problemText({ ...problem, outcome: 'unclear', code: 'timeout' })).toBe(
      'save on notes was sent, but nobody knows whether it was done; check there before it is repeated (timeout)',
    );
    expect(workflowText({ ...workflow, status: 'failed', failedStep: 'send', errorCode: 'timeout' })).toBe(
      'weekly report failed at step send (timeout)',
    );
    expect(
      problemText({
        kind: 'workflow',
        server: null,
        tool: 'nightly',
        count: 2,
        outcome: 'refused',
        code: 'setup_required',
      }),
    ).toBe('workflow nightly was refused, 2 times (setup_required)');
    expect(workflowText({ ...workflow, status: 'completed', count: 10 })).toBe('weekly report finished, 10 times');
    expect(workflowText({ ...workflow, status: 'blocked' })).toBe('weekly report waits for an approval');
  });
});
