import { afterEach, describe, expect, it, vi } from 'vitest';
import { createJob, recoverableJobs } from '../../src/tasks/job-store.js';
import { r2Fixture } from '../artifacts/artifact-fixtures.js';
import { auditRows, createGatewayHarness, type Payload, payload, stoppedClock } from './gateway-harness.js';

/** Diagnostics export and sharing through the gateway's REST routes and MCP read tools. */

const ON = { OBSERVABILITY_ENABLED: 'true' };
const ARTIFACTS = { ...ON, ARTIFACTS_ENABLED: 'true' };
const MANAGE = 'mcp:manage';
const READ = 'observability:read';
const BOTH = `${MANAGE} ${READ}`;
const HOUR = 3_600_000;

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

afterEach(() => vi.restoreAllMocks());

let seeded = 0;

/** Insert `count` audit records of `subject`, newest first a minute apart, ending now. */
async function seedAudit(h: Harness, subject: string, count: number, target: (i: number) => string = () => 'search') {
  const now = Date.now();
  const batch = seeded++;
  const statements = [];
  for (let i = 0; i < count; i++) {
    statements.push(
      h.db
        .prepare(
          `INSERT INTO audit_events (id, at, subject, client_id, principal_kind, action, target, outcome, detail)
           VALUES (?, ?, ?, 'client-1', 'user', 'gateway.tool.invoke', ?, 'success', ?)`,
        )
        .bind(
          `seed-${subject}-${batch}-${i}`,
          now - 1_000 - i * 1_000,
          subject,
          target(i),
          JSON.stringify({ via: 'test' }),
        ),
    );
  }
  for (let i = 0; i < statements.length; i += 200) await h.db.batch(statements.slice(i, i + 200));
}

async function setup(
  env: Record<string, string> = ARTIFACTS,
  options: Parameters<typeof createGatewayHarness>[1] = {},
) {
  const fixture = r2Fixture();
  const h = await createGatewayHarness(env, options, { artifactStorage: fixture.storage });
  expect((await h.addConnection(await h.token(MANAGE, 'user-2', 'console'))).status).toBe(201);
  const owner = await h.token(BOTH, 'user-1', 'console');
  return { h, fixture, owner };
}

describe('diagnostics export', () => {
  it('exports only the owner records inline as JSON and as formula-safe CSV, with an audit record', async () => {
    const { h, owner } = await setup(ON);
    await seedAudit(h, 'user-1', 3, (i) => (i === 0 ? '=HYPERLINK("x")' : 'search'));
    await seedAudit(h, 'user-3', 2);

    const json = await h.api('POST', '/observability/exports', owner, { source: 'audit' });
    expect(json.status).toBe(200);
    expect(json.headers.get('cache-control')).toBe('no-store');
    expect(json.json).toMatchObject({ delivery: 'inline', source: 'audit', format: 'json', partial: false });
    const snapshot = JSON.parse(json.json.content as string) as Payload;
    expect(snapshot.kind).toBe('diagnostics_export');
    const ids = (snapshot.records as Payload[]).map((r) => r.id as string).filter((id) => id.startsWith('seed-'));
    expect(ids.map((id) => id.replace(/-\d+-(\d+)$/, '-$1'))).toEqual([
      'seed-user-1-0',
      'seed-user-1-1',
      'seed-user-1-2',
    ]);
    expect(snapshot.traces).toEqual([]);

    const csv = await h.api('POST', '/observability/exports', owner, {
      source: 'audit',
      format: 'csv',
      filters: { action: 'gateway.tool.invoke' },
    });
    expect(csv.status).toBe(200);
    expect(csv.json.mediaType).toBe('text/csv');
    expect(csv.json.filename).toMatch(/^diagnostics-audit-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/);
    const lines = (csv.json.content as string).split('\r\n');
    expect(lines[0]).toMatch(/^id,eventTime,severity,component,action,outcome/);
    expect(lines).toHaveLength(1 + 3 + 1);
    expect(csv.json.content).not.toMatch(/(^|,)=HYPERLINK/m);
    expect(csv.json.content).not.toContain('user-3');

    const audited = await auditRows(h, 'gateway.observability.export');
    expect(audited.map((row) => row.detail)).toMatchObject([
      { source: 'audit', format: 'json', delivery: 'inline', records: 3 },
      { source: 'audit', format: 'csv', delivery: 'inline', records: 3 },
    ]);
  });

  it('needs both scopes, refuses an invoker and anyone but a person signed in directly', async () => {
    const { h } = await setup(ON);
    const body = { source: 'audit' };
    const readOnly = await h.api('POST', '/observability/exports', await h.token(READ));
    expect(readOnly.status).toBe(403);
    expect(readOnly.json.error).toBe('insufficient_scope');
    expect(readOnly.headers.get('www-authenticate')).toContain('scope="mcp:manage observability:read"');
    const manageOnly = await h.api('POST', '/observability/exports', await h.token(MANAGE), body);
    expect(manageOnly.status).toBe(403);
    expect(manageOnly.json.error).toBe('insufficient_scope');
    // A percent-encoded spelling of a sharing path is the same path, and needs both scopes too.
    const manage = await h.token(MANAGE);
    for (const path of [
      '/observability/%65xports',
      '/observability/%73hares',
      '/observability/%73hares/x/revoke',
      '/observability/shares/x/%72evoke',
      '/observability/%73hares/%ZZ/revoke',
    ]) {
      const encoded = await h.api('POST', path, manage, { ...body, recipients: ['user-2'] });
      expect(encoded.status, path).toBe(403);
      expect(encoded.json.error, path).toBe('insufficient_scope');
    }
    const invoker = await h.api('POST', '/observability/exports', await h.token(`${BOTH} mcp:invoke`), body);
    expect(invoker.json.error).toBe('separation_of_duties');
    const delegated = await h.issuer.sign({ sub: 'user-1', client_id: 'console', scope: BOTH, act: { sub: 'bot' } });
    // A delegated actor never holds observability:read, so the gate already refuses it.
    const asDelegate = await h.api('POST', '/observability/exports', delegated, body);
    expect(asDelegate.status).toBe(403);
    expect(asDelegate.json.error).toBe('insufficient_scope');
    // The incident change keeps needing mcp:manage alone.
    const elsewhere = await h.api('POST', '/observability/incidents/x/acknowledge', await h.token(MANAGE));
    expect(elsewhere.status).toBe(404);
  });

  it('refuses a window over 7 days and charges a window by its days', async () => {
    const { h, owner } = await setup(ON, {
      now: stoppedClock(),
      rateLimits: { observability_query: [{ windowMs: 60_000, limit: 20 }] },
    });
    const charged = async () =>
      (
        await h.db
          .prepare(
            "SELECT COALESCE(SUM(count), 0) AS n FROM rate_limit_counters WHERE owner = 'user-1' AND bucket = 'observability_query'",
          )
          .first<{ n: number }>()
      )?.n;
    const now = Date.now();
    const since = (ms: number) => ({ source: 'audit', filters: { since: new Date(now - ms).toISOString() } });
    expect((await h.api('POST', '/observability/exports', owner, since(8 * 24 * HOUR))).status).toBe(400);
    // Seven days cost 14 units, a day 2; the limit of 20 has no room for a second week.
    expect((await h.api('POST', '/observability/exports', owner, since(7 * 24 * HOUR - 60_000))).status).toBe(200);
    expect(await charged()).toBe(14);
    expect((await h.api('POST', '/observability/exports', owner, { source: 'audit' })).status).toBe(200);
    expect(await charged()).toBe(16);
    const refused = await h.api('POST', '/observability/exports', owner, since(7 * 24 * HOUR - 60_000));
    expect(refused.status).toBe(429);
    expect(refused.json.error).toBe('rate_limited');
  });

  it('answers the first records marked record_limit when artifacts are off', async () => {
    const { h, owner } = await setup(ON);
    await seedAudit(h, 'user-1', 520);
    const res = await h.api('POST', '/observability/exports', owner, { source: 'audit' });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ delivery: 'inline', recordCount: 500, partial: true });
    expect(res.json.partialReasons).toContain('record_limit');
  });

  it('turns a large audit window into a job whose result is an expiring artifact', async () => {
    const { h, fixture, owner } = await setup();
    await seedAudit(h, 'user-1', 620);
    const res = await h.api('POST', '/observability/exports', owner, { source: 'audit', format: 'csv' });
    expect(res.status).toBe(202);
    expect(res.json).toMatchObject({ delivery: 'job', source: 'audit', format: 'csv', status: 'working' });
    expect(res.json.poll).toBe(`/api/v1/jobs/${res.json.jobId}`);

    const manager = await h.token(MANAGE, 'user-1', 'console');
    const job = await vi.waitFor(
      async () => {
        const polled = await h.api('GET', `/jobs/${res.json.jobId}`, manager);
        expect(polled.json.job.status).toBe('completed');
        return polled.json.job as Payload;
      },
      { timeout: 5_000, interval: 50 },
    );
    expect(job.kind).toBe('observability_export');
    expect(job.connectionId).toBeNull();
    const result = job.result as Payload;
    expect(result).toMatchObject({ delivery: 'artifact', recordCount: 620, partial: false, format: 'csv' });
    expect(result.artifact.mimeType).toBe('text/csv');
    expect(await fixture.count()).toBe(1);

    // The records inside are for a person with observability:read only, not a manager.
    expect((await h.api('POST', `/artifacts/${result.artifact.id}/download`, manager)).status).toBe(404);
    const download = await h.api('POST', `/artifacts/${result.artifact.id}/download`, owner);
    expect(download.status).toBe(200);
    const bytes = await h.fetchApp(download.json.download.url, { headers: download.json.download.headers });
    expect(bytes.status).toBe(200);
    expect((await bytes.text()).split('\r\n')).toHaveLength(1 + 620 + 1);
    expect((await auditRows(h, 'gateway.observability.export')).at(-1)).toMatchObject({
      target: res.json.jobId,
      detail: { delivery: 'job' },
    });
  });

  it('never lets a bounded scheduled recovery select an export job', async () => {
    const { h } = await setup();
    const now = Date.now();
    const created = await createJob(
      h.db,
      {
        principal: { owner: 'user-1', clientId: 'console', grantId: null },
        requiredScope: MANAGE,
        kind: 'observability_export',
        target: null,
        params: {},
        origin: 'rest',
        ttlMs: HOUR,
        pollIntervalMs: 2_000,
        statusMessage: 'Exporting',
        maxActivePerOwner: 5,
      },
      now - HOUR / 2,
    );
    expect(created.ok).toBe(true);
    const limits = new Map([
      ['catalog_refresh', 3],
      ['observability_export', 1],
    ]);
    expect(await recoverableJobs(h.db, now, 1_000, 10, { beforeLastAttempt: limits })).toEqual([]);
    expect((await recoverableJobs(h.db, now, 1_000, 10)).map((job) => job.kind)).toEqual(['observability_export']);
  });

  it('exports the owner stored request summaries inline', async () => {
    const { h, owner } = await setup(ON);
    const res = await h.api('POST', '/observability/exports', owner, { source: 'traces', format: 'csv' });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ delivery: 'inline', source: 'traces', recordCount: 0 });
    expect((res.json.content as string).split('\r\n')[0]).toMatch(/^traceId,spanId,name,startTime/);
  });
});

describe('diagnostic shares', () => {
  async function share(h: Harness, owner: string, extra: Record<string, unknown> = {}) {
    return h.api('POST', '/observability/shares', owner, { source: 'audit', recipients: ['user-2'], ...extra });
  }

  it('hides share and export snapshots from the artifact routes unless a person with observability:read asks', async () => {
    const { h, owner } = await setup();
    await seedAudit(h, 'user-1', 3);
    expect((await share(h, owner)).status).toBe(201);
    const exported = await h.api('POST', '/observability/exports', owner, { source: 'audit' });
    expect(exported.status).toBe(200);
    const mine = await h.api('GET', '/artifacts', owner);
    const snapshots = (mine.json.items as { id: string; origin: string }[]).filter((a) => a.origin === 'diagnostics');
    expect(snapshots.length).toBeGreaterThan(0);
    const id = snapshots[0]?.id ?? '';
    // A delegated agent of the same person and client, and a manager without observability:read,
    // never see them listed and get "not found" on read and download.
    const delegated = await h.issuer.sign({ sub: 'user-1', client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    for (const token of [delegated, await h.token(MANAGE, 'user-1', 'console')]) {
      const listed = await h.api('GET', '/artifacts', token);
      expect(listed.status).toBe(200);
      expect((listed.json.items as { origin: string }[]).some((a) => a.origin === 'diagnostics')).toBe(false);
      expect((await h.api('GET', `/artifacts/${id}`, token)).status).toBe(404);
      expect((await h.api('POST', `/artifacts/${id}/download`, token)).status).toBe(404);
    }
    expect((await h.api('POST', `/artifacts/${id}/download`, owner)).status).toBe(200);
  });

  it('shares a frozen snapshot with a named person, counts and audits every read, and revokes it', async () => {
    const { h, fixture, owner } = await setup();
    await seedAudit(h, 'user-1', 4);
    const created = await share(h, owner, { expiresInSeconds: 3_600 });
    expect(created.status).toBe(201);
    expect(created.json.snapshot).toBeNull();
    expect(created.json.share).toMatchObject({
      role: 'owner',
      sharedBy: 'user-1',
      status: 'active',
      recipients: [{ subject: 'user-2', accessCount: 0, lastAccessedAt: null }],
    });
    const id = created.json.share.id as string;
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await fixture.count()).toBe(1);
    // Records added after the share are not in its frozen snapshot.
    await seedAudit(h, 'user-1', 2, () => 'later');

    const recipient = await h.token(READ, 'user-2');
    const received = await h.api('GET', '/observability/shares?role=received', recipient);
    expect(received.json.items.map((item: Payload) => item.id)).toEqual([id]);
    expect(received.json.items[0].recipients).toBeNull();
    const read = await h.api('GET', `/observability/shares/${id}`, recipient);
    expect(read.status).toBe(200);
    expect(read.json.share.role).toBe('recipient');
    expect(read.json.snapshot.records.every((r: Payload) => r.target !== 'later')).toBe(true);
    expect(read.json.snapshot.records.filter((r: Payload) => String(r.id).startsWith('seed-'))).toHaveLength(4);

    const client = await h.mcp(recipient);
    const viaTool = payload(await client.callTool({ name: 'observability_get_share', arguments: { id } }));
    expect(viaTool.snapshot).toEqual(read.json.snapshot);
    const listed = payload(
      await client.callTool({ name: 'observability_list_shares', arguments: { role: 'received' } }),
    );
    expect(listed).toEqual(received.json);

    // Nobody else reads it, and an unknown id looks the same.
    const stranger = await h.token(READ, 'user-3');
    expect((await h.api('GET', `/observability/shares/${id}`, stranger)).status).toBe(404);
    expect((await h.api('GET', '/observability/shares/nope', stranger)).status).toBe(404);

    const ownerRead = await h.api('GET', `/observability/shares/${id}`, owner);
    expect(ownerRead.json.share.recipients).toMatchObject([{ subject: 'user-2', accessCount: 2 }]);
    expect(ownerRead.json.share.recipients[0].lastAccessedAt).toMatch(/:00\.000Z$/);
    expect(ownerRead.json.snapshot.recordCount).toBe(read.json.snapshot.recordCount);
    const accesses = await auditRows(h, 'gateway.observability.share.access');
    expect(accesses).toHaveLength(2);
    expect(accesses[0]).toMatchObject({ target: id, detail: { recipient: 'user-2' } });
    const { results } = await h.db
      .prepare("SELECT subject FROM audit_events WHERE action = 'gateway.observability.share.access'")
      .all<{ subject: string }>();
    expect(results.map((row) => row.subject)).toEqual(['user-1', 'user-1']);

    const revoked = await h.api('POST', `/observability/shares/${id}/revoke`, owner);
    expect(revoked.status).toBe(200);
    expect(revoked.json.share.status).toBe('revoked');
    expect(await fixture.count()).toBe(0);
    expect((await h.api('GET', `/observability/shares/${id}`, recipient)).status).toBe(404);
    expect((await h.api('GET', '/observability/shares?role=received', recipient)).json.items).toEqual([]);
    expect((await h.api('POST', `/observability/shares/${id}/revoke`, owner)).json.error).toBe('share_ended');
    const owned = await h.api('GET', '/observability/shares', owner);
    expect(owned.json.items.map((item: Payload) => item.status)).toEqual(['revoked']);
    expect(owned.json.items[0].recipients).toHaveLength(1);
    expect((await auditRows(h, 'gateway.observability.share.create'))[0]).toMatchObject({
      target: id,
      detail: { recipients: 'user-2', source: 'audit' },
    });
    expect(await auditRows(h, 'gateway.observability.share.revoke')).toMatchObject([{ target: id }]);
    // Another owner cannot revoke it.
    const otherOwner = await h.token(BOTH, 'user-2', 'console');
    expect((await h.api('POST', `/observability/shares/${id}/revoke`, otherOwner)).status).toBe(404);
  });

  it('never looks recipients up, and refuses yourself, a full quota of shares and an instance without artifacts', async () => {
    const { h, fixture, owner } = await setup();
    // A subject that never used this gateway is accepted like any other, so the answer reveals nothing.
    const ghost = await share(h, owner, { recipients: ['user-2', 'ghost'] });
    expect(ghost.status).toBe(201);
    expect(JSON.stringify(ghost.json)).not.toContain('not found');
    expect((await share(h, owner, { recipients: ['user-1'] })).json.error).toBe('invalid_request');
    expect((await share(h, owner, { recipients: [] })).status).toBe(400);
    const now = Date.now();
    for (let i = 0; i < 20; i++) {
      await h.db
        .prepare(
          `INSERT INTO diagnostic_shares (id, owner, artifact_id, source, window_since, window_until, filters,
             record_count, partial_reasons, created_at, expires_at) VALUES (?, 'user-1', 'a', 'audit', 0, 1, '{}', 0, '[]', ?, ?)`,
        )
        .bind(`share-${i}`, now, now + HOUR)
        .run();
    }
    const full = await share(h, owner);
    expect(full.status).toBe(409);
    expect(full.json.error).toBe('limit_reached');
    // Only the accepted share stored a snapshot; the refused one stored nothing.
    expect(await fixture.count()).toBe(1);

    const plain = await createGatewayHarness(ON);
    await plain.addConnection(await plain.token(MANAGE, 'user-2', 'console'));
    const off = await share(plain, await plain.token(BOTH, 'user-1', 'console'));
    expect(off.status).toBe(409);
    expect(off.json.error).toBe('artifacts_unavailable');
  });

  it('ends a share at its expiry', async () => {
    const clock = { now: Date.now() };
    const { h, owner } = await setup(ARTIFACTS, { now: () => clock.now });
    const created = await share(h, owner, { expiresInSeconds: 300 });
    expect(created.status).toBe(201);
    const id = created.json.share.id as string;
    const recipient = await h.token(READ, 'user-2');
    expect((await h.api('GET', `/observability/shares/${id}`, recipient)).status).toBe(200);
    clock.now += 301_000;
    expect((await h.api('GET', `/observability/shares/${id}`, recipient)).status).toBe(404);
    const ownerView = await h.api('GET', `/observability/shares/${id}`, owner);
    expect(ownerView.json.share.status).toBe('expired');
    expect((await h.api('POST', `/observability/shares/${id}/revoke`, owner)).json.error).toBe('share_ended');
  });

  it('applies nothing when the audit record of a share or of a read cannot be stored', async () => {
    const { h, fixture, owner } = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const trigger = (action: string) =>
      h.db
        .prepare(
          `CREATE TRIGGER fail_share_audit BEFORE INSERT ON audit_events
           WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
        )
        .run();
    await trigger('gateway.observability.share.create');
    const refused = await share(h, owner);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('audit_unavailable');
    expect(await fixture.count()).toBe(0);
    expect((await h.db.prepare('SELECT COUNT(*) AS n FROM diagnostic_shares').first<{ n: number }>())?.n).toBe(0);
    await h.db.prepare('DROP TRIGGER fail_share_audit').run();

    const created = await share(h, owner);
    const id = created.json.share.id as string;
    await trigger('gateway.observability.share.access');
    const read = await h.api('GET', `/observability/shares/${id}`, await h.token(READ, 'user-2'));
    expect(read.status).toBe(503);
    expect(read.json.error).toBe('audit_unavailable');
    expect(read.json.snapshot).toBeUndefined();
    const ownerView = await h.api('GET', `/observability/shares/${id}`, owner);
    expect(ownerView.json.share.recipients[0].accessCount).toBe(0);
    await h.db.prepare('DROP TRIGGER fail_share_audit').run();
  });

  it('keeps share creation and revocation off the MCP surface', async () => {
    const { h } = await setup();
    const tools = (await (await h.mcp(await h.token(`${READ} ${MANAGE}`))).listTools()).tools.map((t) => t.name);
    expect(tools.filter((name) => /share|export/.test(name)).sort()).toEqual([
      'observability_export_usage',
      'observability_get_share',
      'observability_list_shares',
    ]);
  });
});
