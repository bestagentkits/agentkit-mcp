import { describe, expect, it, vi } from 'vitest';
import { JOB_LEASE_MS, JOB_START_GRACE_MS } from '../../src/tasks/job-runner.js';
import { claimJob, createJob, requestCancel } from '../../src/tasks/job-store.js';
import { auditRows, createGatewayHarness } from '../gateway/gateway-harness.js';

const MANAGE = 'mcp:manage';

async function setup() {
  const clock = { now: Date.now() };
  const h = await createGatewayHarness({}, { now: () => clock.now });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId: string = added.json.connection.id;
  const create = (body: Record<string, unknown>, bearer = manager) => h.api('POST', '/jobs', bearer, body);
  async function settled(id: string) {
    let job: Record<string, unknown> = {};
    await vi.waitFor(
      async () => {
        job = (await h.api('GET', `/jobs/${id}`, manager)).json.job;
        expect(job.status).not.toBe('working');
      },
      { timeout: 3000, interval: 20 },
    );
    return job;
  }
  return { ...h, clock, manager, connectionId, create, settled };
}

describe('REST jobs', () => {
  it('creates a catalog refresh job and serves its result', async () => {
    const h = await setup();
    const created = await h.create({ kind: 'catalog_refresh', connectionId: h.connectionId });
    expect(created.status).toBe(202);
    expect(created.json.job).toMatchObject({
      kind: 'catalog_refresh',
      connectionId: h.connectionId,
      origin: 'rest',
      status: 'working',
      pollIntervalMs: 2000,
    });
    expect(created.json.job.result).toBeUndefined();
    const job = await h.settled(created.json.job.id);
    expect(job).toMatchObject({ status: 'completed', attempts: 1, pollIntervalMs: null });
    expect(job.result).toMatchObject({ structuredContent: { server: 'upstream', catalog: { total: 3 } } });

    const list = await h.api('GET', '/jobs', h.manager);
    expect(list.json.items).toHaveLength(1);
    expect(list.json.items[0].result).toBeUndefined();
    expect(list.json.nextOffset).toBeNull();
    expect((await auditRows(h, 'gateway.job.create'))[0]).toMatchObject({ outcome: 'success' });
  });

  it('answers a replayed idempotency key with the first job and refuses it for another request', async () => {
    const h = await setup();
    const body = { kind: 'catalog_refresh', connectionId: h.connectionId, idempotencyKey: 'k-1' };
    const first = await h.create(body);
    const again = await h.create(body);
    expect(again.status).toBe(200);
    expect(again.json.job.id).toBe(first.json.job.id);
    const second = await h.addConnection(h.manager, 'second', 'https://second.test/mcp');
    const conflict = await h.create({ ...body, connectionId: second.json.connection.id });
    expect(conflict).toMatchObject({ status: 409, json: { error: 'idempotency_conflict' } });
  });

  it('validates the request and the connection', async () => {
    const h = await setup();
    expect((await h.create({ kind: 'other', connectionId: h.connectionId })).status).toBe(400);
    expect((await h.create({ kind: 'catalog_refresh', connectionId: h.connectionId, extra: 1 })).status).toBe(400);
    expect(
      (await h.create({ kind: 'catalog_refresh', connectionId: h.connectionId, idempotencyKey: 'a b' })).status,
    ).toBe(400);
    expect(await h.create({ kind: 'catalog_refresh', connectionId: 'missing' })).toMatchObject({
      status: 404,
      json: { error: 'not_found' },
    });
    await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { enabled: false });
    expect(await h.create({ kind: 'catalog_refresh', connectionId: h.connectionId })).toMatchObject({
      status: 409,
      json: { error: 'connection_disabled' },
    });
  });

  it('refuses changes from a token that can also invoke tools, but lets it read', async () => {
    const h = await setup();
    const both = await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'agent');
    expect((await h.create({ kind: 'catalog_refresh', connectionId: h.connectionId }, both)).status).toBe(403);
    expect((await h.api('GET', '/jobs', both)).status).toBe(200);
  });

  it("never shows or cancels another owner's job", async () => {
    const h = await setup();
    const created = await h.create({ kind: 'catalog_refresh', connectionId: h.connectionId });
    const stranger = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', `/jobs/${created.json.job.id}`, stranger)).status).toBe(404);
    expect((await h.api('POST', `/jobs/${created.json.job.id}/cancel`, stranger)).status).toBe(404);
    expect((await h.api('GET', '/jobs', stranger)).json.items).toEqual([]);
  });

  it('refuses to cancel a finished job, hides a job whose connection is gone, and expires jobs', async () => {
    const h = await setup();
    const created = await h.create({ kind: 'catalog_refresh', connectionId: h.connectionId });
    const id = created.json.job.id;
    await h.settled(id);
    expect(await h.api('POST', `/jobs/${id}/cancel`, h.manager)).toMatchObject({
      status: 409,
      json: { error: 'job_finished' },
    });
    h.clock.now += 60 * 60_000;
    expect(await h.api('GET', `/jobs/${id}`, h.manager)).toMatchObject({ status: 410, json: { error: 'job_expired' } });
    h.clock.now -= 60 * 60_000;
    await h.api('DELETE', `/connections/${h.connectionId}`, h.manager);
    expect((await h.api('GET', `/jobs/${id}`, h.manager)).status).toBe(404);
  });

  it('resumes a job its creating runtime never started when it is polled', async () => {
    const h = await setup();
    const created = await createJob(
      h.db,
      {
        principal: { owner: 'user-1', clientId: 'console', grantId: null },
        requiredScope: MANAGE,
        kind: 'catalog_refresh',
        target: h.connectionId,
        params: {},
        origin: 'rest',
        ttlMs: 60 * 60_000,
        pollIntervalMs: 2_000,
        maxActivePerOwner: 5,
      },
      h.clock.now,
    );
    if (!created.ok) throw new Error(created.reason);
    const id = created.job.id;
    // Within the start grace a poll leaves it to the runtime that created it.
    expect((await h.api('GET', `/jobs/${id}`, h.manager)).json.job.status).toBe('working');
    expect((await h.db.prepare('SELECT attempts FROM jobs').first<{ attempts: number }>())?.attempts).toBe(0);
    h.clock.now += JOB_START_GRACE_MS;
    const job = await h.settled(id);
    expect(job).toMatchObject({ status: 'completed', attempts: 1 });
  });

  it('finishes a cancellation whose attempt a stopped runtime abandoned when it is polled', async () => {
    const h = await setup();
    const created = await createJob(
      h.db,
      {
        principal: { owner: 'user-1', clientId: 'console', grantId: null },
        requiredScope: MANAGE,
        kind: 'catalog_refresh',
        target: h.connectionId,
        params: {},
        origin: 'rest',
        ttlMs: 60 * 60_000,
        pollIntervalMs: 2_000,
        maxActivePerOwner: 5,
      },
      h.clock.now,
    );
    if (!created.ok) throw new Error(created.reason);
    const id = created.job.id;
    // A runtime held the attempt when the cancel arrived, then stopped without settling it.
    await claimJob(h.db, id, { id: 'dead', until: h.clock.now + JOB_LEASE_MS }, h.clock.now);
    expect(await requestCancel(h.db, id, h.clock.now)).toMatchObject({ status: 'working' });
    expect((await h.api('GET', `/jobs/${id}`, h.manager)).json.job.status).toBe('working');

    h.clock.now += JOB_LEASE_MS;
    const reads = h.upstream.requests.length;
    const polled = await h.api('GET', `/jobs/${id}`, h.manager);
    expect(polled.json.job).toMatchObject({ status: 'cancelled', attempts: 1 });
    const row = await h.db.prepare('SELECT status, lease_id FROM jobs WHERE id = ?').bind(id).first();
    expect(row).toEqual({ status: 'cancelled', lease_id: null });
    // Settling never resumes the attempt.
    expect(h.upstream.requests).toHaveLength(reads);
  });
});
