import { describe, expect, it, vi } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import {
  createJobRunner,
  JOB_LEASE_MS,
  JOB_START_GRACE_MS,
  JobDeferred,
  type JobKind,
} from '../../src/tasks/job-runner.js';
import { claimJob, createJob, type Job } from '../../src/tasks/job-store.js';

const PRINCIPAL = { owner: 'alice', clientId: 'app', grantId: null };
const T0 = 1_800_000_000_000;

/** A job kind whose attempts the test drives. */
function kind(overrides: Partial<JobKind> & Pick<JobKind, 'run'>): JobKind {
  return {
    kind: 'probe',
    idempotent: true,
    maxAttempts: 3,
    timeoutMs: 1_000,
    visible: async () => true,
    ...overrides,
  };
}

/** Resolves once the signal aborts, then answers the way an upstream call does: a tool error. */
function untilAborted(signal: AbortSignal): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({ isError: true, content: [] }), { once: true });
  });
}

async function setup(kinds: JobKind[], kindName = 'probe') {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const clock = { now: T0 };
  const runner = createJobRunner({ db, kinds, now: () => clock.now });
  const create = async (): Promise<Job> => {
    const result = await createJob(
      db,
      {
        principal: PRINCIPAL,
        requiredScope: 'mcp:discover',
        kind: kindName,
        target: 't',
        params: {},
        origin: 'mcp',
        ttlMs: 60 * 60_000,
        pollIntervalMs: 1_000,
        maxActivePerOwner: 10,
      },
      clock.now,
    );
    if (!result.ok) throw new Error(result.reason);
    return result.job;
  };
  /** Simulates a runtime that claimed the job and stopped mid-attempt. */
  const abandon = async (job: Job) => {
    await claimJob(db, job.id, { id: 'dead-runtime', until: clock.now + JOB_LEASE_MS }, clock.now);
    clock.now += JOB_LEASE_MS;
  };
  return { db, clock, runner, create, abandon };
}

describe('job runner', () => {
  it('rejects a kind whose timeout does not fit within half the lease', () => {
    const db = openNodeSqlite();
    expect(() =>
      createJobRunner({ db, now: Date.now, kinds: [kind({ timeoutMs: JOB_LEASE_MS, run: async () => ({}) })] }),
    ).toThrow(RangeError);
  });

  it('runs an attempt and records its result, including a tool error, as completed', async () => {
    let calls = 0;
    const h = await setup([
      kind({
        run: async () => {
          calls += 1;
          return { isError: true, content: [{ type: 'text', text: 'upstream refused' }] };
        },
      }),
    ]);
    const job = await h.create();
    const settled = await h.runner.execute(job.id);
    expect(settled).toMatchObject({ status: 'completed', attempts: 1, result: { isError: true } });
    // Duplicate delivery of the same start is a no-op: the job is no longer claimable.
    expect(await h.runner.execute(job.id)).toBeUndefined();
    expect(calls).toBe(1);
  });

  it('runs a job only once when two runners race for it', async () => {
    let calls = 0;
    const h = await setup([
      kind({
        run: async () => {
          calls += 1;
          return { content: [] };
        },
      }),
    ]);
    const job = await h.create();
    const results = await Promise.all([h.runner.execute(job.id), h.runner.execute(job.id)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it('resumes an idempotent job a stopped runtime abandoned', async () => {
    const h = await setup([kind({ run: async () => ({ content: [], resumed: true }) })]);
    const job = await h.create();
    await h.abandon(job);
    expect(await h.runner.recover(5)).toEqual({ recovered: 1, deferred: 0 });
    const { results } = await h.db.prepare('SELECT status, attempts, result FROM jobs').all<Record<string, unknown>>();
    expect(results[0]).toMatchObject({ status: 'completed', attempts: 2 });
    expect(JSON.parse(String(results[0]?.result))).toMatchObject({ resumed: true });
  });

  it('starts a job its creating runtime never started once the start grace passed', async () => {
    const h = await setup([kind({ run: async () => ({ content: [] }) })]);
    await h.create();
    expect(await h.runner.recover(5)).toEqual({ recovered: 0, deferred: 0 });
    h.clock.now += JOB_START_GRACE_MS;
    expect(await h.runner.recover(5)).toEqual({ recovered: 1, deferred: 0 });
  });

  it('gives back a bounded attempt that does not fit, for an unbounded poll to finish', async () => {
    const seen: boolean[] = [];
    const h = await setup([
      kind({
        run: async (_job, _signal, { bounded }) => {
          seen.push(bounded);
          if (bounded) throw new JobDeferred();
          return { content: [], finished: true };
        },
      }),
    ]);
    const job = await h.create();
    await h.abandon(job);
    expect(await h.runner.recover(5, { bounded: true })).toEqual({ recovered: 0, deferred: 1 });
    // Released at once and the attempt still counted; not settled.
    const paused = await h.db
      .prepare('SELECT status, attempts, lease_id, lease_until, status_message FROM jobs')
      .first<Record<string, unknown>>();
    expect(paused).toMatchObject({ status: 'working', attempts: 2, lease_id: null, lease_until: h.clock.now });
    expect(String(paused?.status_message)).toContain('Paused');
    // A poll's unbounded attempt finishes it.
    expect(await h.runner.execute(job.id)).toMatchObject({ status: 'completed', result: { finished: true } });
    expect(seen).toEqual([true, false]);
  });

  it('leaves the last attempt of a job given back by bounded attempts to a poll', async () => {
    const seen: boolean[] = [];
    const h = await setup([
      kind({
        run: async (_job, _signal, { bounded }) => {
          seen.push(bounded);
          if (bounded) throw new JobDeferred();
          return { content: [], finished: true };
        },
      }),
    ]);
    const job = await h.create();
    h.clock.now += JOB_START_GRACE_MS;
    for (let i = 0; i < 2; i++)
      expect(await h.runner.recover(5, { bounded: true })).toEqual({ recovered: 0, deferred: 1 });
    // Its next attempt would be its third and last: bounded recovery no longer picks it up.
    expect(await h.runner.recover(5, { bounded: true })).toEqual({ recovered: 0, deferred: 0 });
    expect(await h.db.prepare('SELECT status, attempts FROM jobs').first()).toEqual({ status: 'working', attempts: 2 });
    // A poll's unbounded attempt still may: it finishes the job on its last attempt.
    expect(await h.runner.execute(job.id)).toMatchObject({ status: 'completed', attempts: 3 });
    expect(seen).toEqual([true, true, false]);
  });

  it('skips jobs on their last attempt in the query, so they never crowd out other jobs', async () => {
    const ran: string[] = [];
    const h = await setup([
      kind({
        run: async (job) => {
          ran.push(job.id);
          return { content: [] };
        },
      }),
    ]);
    const last = await h.create();
    await h.abandon(last);
    await h.abandon(last);
    expect(await h.db.prepare('SELECT attempts FROM jobs WHERE id = ?').bind(last.id).first()).toEqual({ attempts: 2 });
    const next = await h.create();
    await h.abandon(next);
    // The older job comes first in age order, but a bounded run of one picks the newer one.
    expect(await h.runner.recover(1, { bounded: true })).toEqual({ recovered: 1, deferred: 0 });
    expect(ran).toEqual([next.id]);
    // An unbounded recovery still takes it.
    expect(await h.runner.recover(1)).toEqual({ recovered: 1, deferred: 0 });
    expect(ran).toEqual([next.id, last.id]);
  });

  it('never picks up a kind with a single attempt in a bounded recovery', async () => {
    const h = await setup([kind({ maxAttempts: 1, run: async () => ({ content: [] }) })]);
    await h.create();
    h.clock.now += JOB_START_GRACE_MS;
    expect(await h.runner.recover(5, { bounded: true })).toEqual({ recovered: 0, deferred: 0 });
    expect(await h.runner.recover(5)).toEqual({ recovered: 1, deferred: 0 });
  });

  it('treats a deferral outside a bounded attempt as a gateway fault', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = await setup([
      kind({
        run: async () => {
          throw new JobDeferred();
        },
      }),
    ]);
    const settled = await h.runner.execute((await h.create()).id);
    expect(settled?.status).toBe('failed');
    expect(settled?.error?.data).toEqual({ reason: 'internal' });
    error.mockRestore();
  });

  it('never re-runs a non-idempotent job after an interrupted attempt: the outcome is unknown', async () => {
    let calls = 0;
    const write = kind({
      idempotent: false,
      maxAttempts: 1,
      run: async () => {
        calls += 1;
        return { content: [] };
      },
    });
    const h = await setup([write]);
    const job = await h.create();
    await h.abandon(job);
    await h.runner.recover(5);
    const after = await h.db.prepare('SELECT status, error FROM jobs WHERE id = ?').bind(job.id).first<{
      status: string;
      error: string;
    }>();
    expect(after?.status).toBe('failed');
    expect(JSON.parse(after?.error ?? '{}')).toMatchObject({ code: -32603, data: { reason: 'outcome_unknown' } });
    expect(calls).toBe(0);
  });

  it('gives up an idempotent job interrupted more than its attempts allow', async () => {
    let calls = 0;
    const h = await setup([
      kind({
        maxAttempts: 2,
        run: async () => {
          calls += 1;
          return { content: [] };
        },
      }),
    ]);
    const job = await h.create();
    await h.abandon(job);
    await h.abandon(job);
    const settled = await h.runner.execute(job.id);
    expect(settled?.status).toBe('failed');
    expect(settled?.error?.data).toEqual({ reason: 'attempts_exhausted' });
    expect(calls).toBe(0);
  });

  it('fails an attempt past its deadline with reason timeout', async () => {
    const h = await setup([kind({ timeoutMs: 20, run: (_job, signal) => untilAborted(signal) })]);
    const settled = await h.runner.execute((await h.create()).id);
    expect(settled?.status).toBe('failed');
    expect(settled?.error?.data).toEqual({ reason: 'timeout' });
  });

  it('marks a timed-out non-idempotent attempt as outcome unknown', async () => {
    const h = await setup([
      kind({ idempotent: false, maxAttempts: 1, timeoutMs: 20, run: (_job, signal) => untilAborted(signal) }),
    ]);
    const settled = await h.runner.execute((await h.create()).id);
    expect(settled?.error?.data).toEqual({ reason: 'outcome_unknown' });
  });

  it('aborts a running attempt on cancellation and settles it cancelled', async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const h = await setup([
      kind({
        run: (_job, signal) => {
          started();
          return untilAborted(signal);
        },
      }),
    ]);
    const job = await h.create();
    const attempt = h.runner.execute(job.id);
    await running;
    expect((await h.runner.cancel(job.id))?.cancelRequestedAt).toBe(T0);
    expect(await attempt).toMatchObject({ status: 'cancelled', statusMessage: 'Cancelled while running' });
  });

  it('reports work that already finished as completed even when a cancellation arrived meanwhile', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const h = await setup([
      kind({
        run: async () => {
          started();
          await gate;
          return { content: [], done: true };
        },
      }),
    ]);
    const job = await h.create();
    const attempt = h.runner.execute(job.id);
    await running;
    await h.runner.cancel(job.id);
    finish();
    expect(await attempt).toMatchObject({ status: 'completed', result: { done: true } });
  });

  it('records a gateway fault as failed without its details', async () => {
    const h = await setup([
      kind({
        run: async () => {
          throw new Error('secret detail');
        },
      }),
    ]);
    const settled = await h.runner.execute((await h.create()).id);
    expect(settled?.status).toBe('failed');
    expect(settled?.error).toEqual({
      code: -32603,
      message: 'The gateway could not complete this task',
      data: { reason: 'internal' },
    });
  });

  it('fails a job of a kind this gateway cannot run', async () => {
    const h = await setup([kind({ run: async () => ({}) })], 'unknown');
    const settled = await h.runner.execute((await h.create()).id);
    expect(settled?.error?.data).toEqual({ reason: 'internal' });
  });
});
