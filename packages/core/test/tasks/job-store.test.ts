import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import {
  claimJob,
  createJob,
  findJobForPrincipal,
  findOwnedJob,
  listOwnedJobs,
  maintainJobs,
  type NewJob,
  recoverableJobs,
  requestCancel,
  settleJob,
} from '../../src/tasks/job-store.js';

const ALICE = { owner: 'alice', clientId: 'app', grantId: 'grant-1' };
const T0 = 1_800_000_000_000;

async function store() {
  const db = openNodeSqlite();
  await ensureSchema(db);
  return db;
}

function job(overrides: Partial<NewJob> = {}): NewJob {
  return {
    principal: ALICE,
    requiredScope: 'mcp:discover',
    kind: 'catalog_refresh',
    target: 'conn-1',
    params: {},
    origin: 'mcp',
    ttlMs: 60_000,
    pollIntervalMs: 1_000,
    maxActivePerOwner: 3,
    ...overrides,
  };
}

async function created(db: Awaited<ReturnType<typeof store>>, input: NewJob, now = T0) {
  const result = await createJob(db, input, now);
  if (!result.ok) throw new Error(`creation refused: ${result.reason}`);
  return result;
}

describe('job store: creation', () => {
  it('creates a working job with an opaque, unguessable id', async () => {
    const db = await store();
    const { job: a, created: isNew } = await created(db, job());
    const { job: b } = await created(db, job());
    expect(isNew).toBe(true);
    expect(a.status).toBe('working');
    expect(a.attempts).toBe(0);
    expect(a.expiresAt).toBe(T0 + 60_000);
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.id).not.toBe(b.id);
  });

  it('returns the first job for a repeated idempotency key and refuses the key for another request', async () => {
    const db = await store();
    const first = await created(db, job({ idempotencyKey: 'k1' }));
    const again = await created(db, job({ idempotencyKey: 'k1' }), T0 + 10);
    expect(again.created).toBe(false);
    expect(again.job.id).toBe(first.job.id);
    expect(await createJob(db, job({ idempotencyKey: 'k1', target: 'conn-2' }), T0 + 20)).toEqual({
      ok: false,
      reason: 'idempotency_conflict',
    });
  });

  it('returns the active job for the same request when asked to reuse it, but never a settled one', async () => {
    const db = await store();
    const first = await created(db, job({ reuseActive: true }));
    const again = await created(db, job({ reuseActive: true }), T0 + 10);
    expect(again).toMatchObject({ created: false, job: { id: first.job.id } });
    // Another target or scope is another request.
    expect((await created(db, job({ reuseActive: true, target: 'conn-2' }), T0 + 20)).created).toBe(true);
    expect((await created(db, job({ reuseActive: true, requiredScope: 'mcp:manage' }), T0 + 30)).created).toBe(true);
    await requestCancel(db, first.job.id, T0 + 40);
    const after = await created(db, job({ reuseActive: true }), T0 + 50);
    expect(after.created).toBe(true);
    expect(after.job.id).not.toBe(first.job.id);
  });

  it('never reuses a held job whose cancellation is pending', async () => {
    const db = await store();
    const held = (await created(db, job({ reuseActive: true }))).job;
    await claimJob(db, held.id, { id: 'l', until: T0 + 5_000 }, T0);
    expect(await requestCancel(db, held.id, T0 + 1)).toMatchObject({ status: 'working', cancelRequestedAt: T0 + 1 });
    const next = await created(db, job({ reuseActive: true }), T0 + 2);
    expect(next.created).toBe(true);
    expect(next.job.id).not.toBe(held.id);
  });

  it('refuses a repeated idempotency key for the same request bound to another scope', async () => {
    const db = await store();
    const first = await created(db, job({ idempotencyKey: 'k1' }));
    expect(await createJob(db, job({ idempotencyKey: 'k1', requiredScope: 'mcp:manage' }), T0 + 10)).toEqual({
      ok: false,
      reason: 'idempotency_conflict',
    });
    // The original binding still replays.
    expect((await created(db, job({ idempotencyKey: 'k1' }), T0 + 20)).job.id).toBe(first.job.id);
  });

  it('scopes idempotency keys to owner, client and grant', async () => {
    const db = await store();
    const first = await created(db, job({ idempotencyKey: 'k1' }));
    for (const principal of [
      { ...ALICE, owner: 'mallory' },
      { ...ALICE, clientId: 'other-app' },
      { ...ALICE, grantId: 'grant-2' },
      { ...ALICE, grantId: null },
    ]) {
      const other = await created(db, job({ principal, idempotencyKey: 'k1', maxActivePerOwner: 10 }));
      expect(other.created).toBe(true);
      expect(other.job.id).not.toBe(first.job.id);
    }
  });

  it('treats a duplicate delivery after the first job expired as a new request', async () => {
    const db = await store();
    const first = await created(db, job({ idempotencyKey: 'k1' }));
    const later = await created(db, job({ idempotencyKey: 'k1' }), T0 + 60_000);
    expect(later.created).toBe(true);
    expect(later.job.id).not.toBe(first.job.id);
  });

  it('refuses a creation past the per-owner quota of active jobs, while replays still answer', async () => {
    const db = await store();
    const jobs = [];
    for (let i = 0; i < 3; i++) jobs.push((await created(db, job({ idempotencyKey: `k${i}` }))).job);
    expect(await createJob(db, job(), T0)).toEqual({ ok: false, reason: 'quota_exceeded' });
    // Another principal of the same owner shares the owner's quota.
    expect(await createJob(db, job({ principal: { ...ALICE, clientId: 'cli' } }), T0)).toEqual({
      ok: false,
      reason: 'quota_exceeded',
    });
    expect((await created(db, job({ idempotencyKey: 'k0' }))).job.id).toBe(jobs[0]?.id);
    expect((await createJob(db, job({ principal: { ...ALICE, owner: 'bob' } }), T0)).ok).toBe(true);
    // A settled job frees its slot.
    const lease = { id: 'lease', until: T0 + 1_000 };
    await claimJob(db, jobs[0]?.id ?? '', lease, T0);
    await settleJob(db, jobs[0]?.id ?? '', 'lease', { status: 'completed', result: { content: [] } }, T0);
    expect((await createJob(db, job(), T0)).ok).toBe(true);
  });
});

describe('job store: reads', () => {
  it('finds a job only for the principal it is bound to', async () => {
    const db = await store();
    const { job: a } = await created(db, job());
    expect((await findJobForPrincipal(db, ALICE, a.id, T0)).found).toBe(true);
    for (const principal of [
      { ...ALICE, owner: 'mallory' },
      { ...ALICE, clientId: 'other-app' },
      { ...ALICE, grantId: 'grant-2' },
      { ...ALICE, grantId: null },
    ]) {
      expect(await findJobForPrincipal(db, principal, a.id, T0)).toEqual({ found: false, expired: false });
    }
    expect(await findJobForPrincipal(db, ALICE, 'unknown', T0)).toEqual({ found: false, expired: false });
  });

  it('reads an expired job as expired for its own principal only', async () => {
    const db = await store();
    const { job: a } = await created(db, job());
    expect(await findJobForPrincipal(db, ALICE, a.id, T0 + 60_000)).toEqual({ found: false, expired: true });
    expect(await findOwnedJob(db, 'alice', a.id, T0 + 60_000)).toEqual({ found: false, expired: true });
    expect(await findJobForPrincipal(db, { ...ALICE, owner: 'mallory' }, a.id, T0 + 60_000)).toEqual({
      found: false,
      expired: false,
    });
  });

  it('lists the owner jobs newest first, unexpired only, a page at a time', async () => {
    const db = await store();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await created(db, job(), T0 + i)).job.id);
    await created(db, job({ principal: { ...ALICE, owner: 'bob' } }));
    const page = await listOwnedJobs(db, 'alice', { limit: 2, offset: 0 }, T0 + 5);
    expect(page.jobs.map((j) => j.id)).toEqual([ids[2], ids[1]]);
    expect(page.nextOffset).toBe(2);
    const rest = await listOwnedJobs(db, 'alice', { limit: 2, offset: 2 }, T0 + 5);
    expect(rest.jobs.map((j) => j.id)).toEqual([ids[0]]);
    expect(rest.nextOffset).toBeNull();
    expect((await listOwnedJobs(db, 'alice', { limit: 10, offset: 0 }, T0 + 60_010)).jobs).toEqual([]);
  });
});

describe('job store: leases and settlement', () => {
  it('fences claims: one runner holds a job until its lease runs out', async () => {
    const db = await store();
    const { job: a } = await created(db, job());
    const first = await claimJob(db, a.id, { id: 'l1', until: T0 + 1_000 }, T0);
    expect(first?.attempts).toBe(1);
    expect(await claimJob(db, a.id, { id: 'l2', until: T0 + 2_000 }, T0 + 500)).toBeUndefined();
    const second = await claimJob(db, a.id, { id: 'l2', until: T0 + 3_000 }, T0 + 1_000);
    expect(second?.attempts).toBe(2);
    // The runner whose lease was taken over cannot settle.
    expect(await settleJob(db, a.id, 'l1', { status: 'completed', result: {} }, T0 + 1_100)).toBeUndefined();
    const settled = await settleJob(db, a.id, 'l2', { status: 'completed', result: { ok: 1 } }, T0 + 1_200);
    expect(settled).toMatchObject({ status: 'completed', result: { ok: 1 }, leaseId: null });
    // A settled job is never claimed or settled again.
    expect(await claimJob(db, a.id, { id: 'l3', until: T0 + 9_000 }, T0 + 5_000)).toBeUndefined();
    expect(await settleJob(db, a.id, 'l2', { status: 'cancelled', message: 'x' }, T0 + 1_300)).toBeUndefined();
  });

  it('never claims an expired job', async () => {
    const db = await store();
    const { job: a } = await created(db, job());
    expect(await claimJob(db, a.id, { id: 'l1', until: T0 + 70_000 }, T0 + 60_000)).toBeUndefined();
  });

  it('lists abandoned and never-started jobs for recovery', async () => {
    const db = await store();
    const roomy = (at: number) => created(db, job({ maxActivePerOwner: 10 }), at);
    const fresh = (await roomy(T0)).job;
    const stale = (await roomy(T0 - 40_000)).job;
    const held = (await roomy(T0 - 40_000)).job;
    const abandoned = (await roomy(T0 - 40_000)).job;
    await claimJob(db, held.id, { id: 'h', until: T0 + 10_000 }, T0 - 1);
    await claimJob(db, abandoned.id, { id: 'a', until: T0 - 1 }, T0 - 10_000);
    const due = await recoverableJobs(db, T0, 30_000, 10);
    expect(due.map((j) => j.id).sort()).toEqual([stale.id, abandoned.id].sort());
    expect(due.map((j) => j.id)).not.toContain(fresh.id);
  });
});

describe('job store: cancellation and maintenance', () => {
  it('cancels an unclaimed job at once and only records the request on a held one', async () => {
    const db = await store();
    const idle = (await created(db, job())).job;
    expect(await requestCancel(db, idle.id, T0 + 1)).toMatchObject({
      status: 'cancelled',
      statusMessage: 'Cancelled before it started',
    });
    const held = (await created(db, job())).job;
    await claimJob(db, held.id, { id: 'l', until: T0 + 5_000 }, T0);
    const requested = await requestCancel(db, held.id, T0 + 1);
    expect(requested).toMatchObject({ status: 'working', cancelRequestedAt: T0 + 1 });
    // A cancel-requested job is not claimed again, and a finished one does not change.
    expect(await claimJob(db, held.id, { id: 'l2', until: T0 + 9_000 }, T0 + 6_000)).toBeUndefined();
    expect(await requestCancel(db, idle.id, T0 + 2)).toBeUndefined();
  });

  it('expires, settles and purges in one maintenance pass', async () => {
    const db = await store();
    const overdue = (await created(db, job())).job;
    const orphaned = (await created(db, job({ ttlMs: 10 * 60_000 }))).job;
    await claimJob(db, orphaned.id, { id: 'l', until: T0 + 1_000 }, T0);
    await requestCancel(db, orphaned.id, T0 + 1);
    const old = (await created(db, job(), T0 - 3 * 60_000)).job;
    const result = await maintainJobs(db, T0 + 60_000, { purgeGraceMs: 60_000, limit: 50 });
    expect(result).toEqual({ expired: 2, cancelled: 1, purged: 1 });
    const read = async (id: string) =>
      db.prepare('SELECT status, error FROM jobs WHERE id = ?').bind(id).first<{ status: string; error: string }>();
    expect(await read(overdue.id)).toMatchObject({ status: 'failed' });
    expect(JSON.parse((await read(overdue.id))?.error ?? '{}')).toMatchObject({ data: { reason: 'expired' } });
    expect((await read(orphaned.id))?.status).toBe('cancelled');
    expect(await read(old.id)).toBeNull();
  });
});
