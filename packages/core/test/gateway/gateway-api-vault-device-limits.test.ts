import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDeviceTimingForTests } from '../../src/apivault/device/device-model.js';
import { deviceSweepStatements } from '../../src/apivault/device/device-store.js';
import { b64url, proofHeader } from '../apivault/reference-device.js';
import { ALT_REST_HOST, REST_BASE_URL } from '../upstream/fake-rest.js';
import { type DeviceHarness, errorOf, setupDevice } from './device-harness.js';
import { auditRows, stoppedClock } from './gateway-harness.js';

const ORIGIN = new URL(REST_BASE_URL).origin;

/**
 * The device route's limits and upkeep (ADR 0041): the device caps count only devices in use, so
 * nothing a device token does locks the owner out; enrollment is rate limited; a dry run of a route
 * writes nothing; polls hold a per-device lease (one at a time, a minimum interval, a cap per owner)
 * and an idle poll writes one row; late answers are refused and orphaned jobs end `lost`; a route
 * whose environment moved its credential is refused until it is set again.
 */

let h: DeviceHarness | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
  h?.restoreTiming();
  h = undefined;
  vi.restoreAllMocks();
});

const HOUR = 3_600_000;

/** A gateway and devices on one stopped clock that only the test moves forward. */
async function clocked() {
  const clock = { offset: 0 };
  const base = stoppedClock();
  const now = () => base() + clock.offset;
  h = await setupDevice({ moduleOptions: { now } });
  const harness = h;
  const makeDevice = (name = 'laptop') => harness.makeDevice({ name, now });
  return { h: harness, clock, makeDevice };
}

const count = async (harness: DeviceHarness, sql: string) =>
  (await harness.db.prepare(sql).first<{ n: number }>())?.n ?? 0;

const totalChanges = async (harness: DeviceHarness) =>
  Number((await harness.db.prepare('SELECT total_changes() AS n').first<{ n: number }>())?.n ?? 0);

/** Insert `n` active devices of user-1 directly (their keys are never used). */
async function seedActive(harness: DeviceHarness, n: number, now: number) {
  for (let i = 0; i < n; i += 1) {
    await harness.db
      .prepare(
        `INSERT INTO api_devices (owner, id, name, status, key_id, public_key, enroll_client, created_at, expires_at, decided_at)
         VALUES ('user-1', ?, 'seeded', 'active', ?, ?, 'ak-cli', ?, ?, ?)`,
      )
      .bind(`dev_seed_${i}`, `k${String(i).padStart(42, '0')}`, `p${String(i).padStart(42, '0')}`, now, now, now)
      .run();
  }
}

describe('API Vault device route: device caps never lock the owner out', () => {
  it('revoked devices do not count, and enrollment is rate limited per owner instead', async () => {
    const { h, clock, makeDevice } = await clocked();
    let enrolled = 0;
    let limited: { status: number; json: Record<string, unknown> } | null = null;
    for (let i = 0; i < 25; i += 1) {
      const device = makeDevice(`d${i}`);
      try {
        await device.enroll();
      } catch (error) {
        expect(String(error)).toContain('rate_limited');
        // The hour's budget is spent: an hour later the owner enrolls again.
        limited ??= { status: 429, json: { error: 'rate_limited' } };
        clock.offset += HOUR;
        await device.enroll();
      }
      enrolled += 1;
      // A device token gives each one up at once (allowed while pending); the rows stay revoked.
      expect((await device.call('POST', `/devices/${device.id}/revoke`, {})).status).toBe(200);
    }
    expect(enrolled).toBe(25);
    expect(limited).not.toBeNull();
    expect(await count(h, "SELECT COUNT(*) AS n FROM api_devices WHERE status = 'revoked'")).toBe(25);
    // The person can still enroll and approve a real device.
    clock.offset += HOUR;
    const real = makeDevice('real-laptop');
    const code = (await real.enroll()).enrollmentCode;
    const decided = await h.api('POST', `/api-devices/${real.id}/decision`, h.reviewer, { approve: true, keyId: code });
    expect(decided.status).toBe(200);
    // Devices in use are listed first.
    const list = (await h.api('GET', '/api-devices', h.manager)).json.items as { id: string; status: string }[];
    expect(list[0]).toMatchObject({ id: real.id, status: 'active' });
  }, 60_000);

  it('answers the enrollment rate limit with retryAfter, and charges only a proven enrollment', async () => {
    const { h, makeDevice } = await clocked();
    for (let i = 0; i < 10; i += 1)
      await makeDevice(`d${i}`)
        .enroll()
        .catch(() => undefined);
    const device = makeDevice('eleventh');
    const body = JSON.stringify({ name: 'eleventh', publicKey: 'A'.repeat(43) });
    // An unproven enrollment is refused before the budget is read.
    const unproven = await h.fetchApp('https://gw.test/api/v1/api-vault-device/enrollments', {
      method: 'POST',
      headers: { authorization: `Bearer ${h.deviceToken}`, 'content-type': 'application/json' },
      body,
    });
    expect(unproven.status).toBe(401);
    await expect(device.enroll()).rejects.toThrow(/429.*rate_limited.*retryAfter/);
  });

  it('counts active devices and live enrollments only', async () => {
    const { h, makeDevice } = await clocked();
    await seedActive(h, 20, Date.now());
    await expect(makeDevice('one-too-many').enroll()).rejects.toThrow(/device_limit/);
    await h.api('POST', '/api-devices/dev_seed_0/revoke', h.manager);
    const next = makeDevice('after-revoke');
    await next.enroll();
    expect((await h.api('GET', `/api-devices/${next.id}`, h.manager)).json.device.status).toBe('pending');
  });

  it('forgets expired enrollments on the next one, and a person removes revoked or expired devices', async () => {
    const { h, clock, makeDevice } = await clocked();
    const pending = [];
    for (let i = 0; i < 5; i += 1) {
      const device = makeDevice(`p${i}`);
      await device.enroll();
      pending.push(device);
    }
    await expect(makeDevice('sixth').enroll()).rejects.toThrow(/device_limit/);
    // Ten minutes later the five expired undecided: they neither count nor stay.
    clock.offset += 601_000;
    const first = pending[0] as (typeof pending)[number];
    const deny = await h.api('POST', `/api-devices/${first.id}/decision`, h.reviewer, { approve: false });
    expect(deny.json.error).toBe('enrollment_expired');
    // The person removes one expired enrollment directly.
    expect((await h.api('DELETE', `/api-devices/${first.id}`, h.reviewer)).status).toBe(204);
    const sixth = makeDevice('sixth');
    await sixth.enroll();
    expect(await count(h, "SELECT COUNT(*) AS n FROM api_devices WHERE status = 'pending'")).toBe(1);

    // An active device must be revoked first; a token that also holds the device scope never removes.
    const code = (await h.api('GET', `/api-devices/${sixth.id}`, h.manager)).json.device.keyId;
    await h.api('POST', `/api-devices/${sixth.id}/decision`, h.reviewer, { approve: true, keyId: code });
    const inUse = await h.api('DELETE', `/api-devices/${sixth.id}`, h.reviewer);
    expect([inUse.status, inUse.json.error]).toEqual([409, 'device_in_use']);
    await h.api('POST', `/api-devices/${sixth.id}/revoke`, h.manager);
    const both = await h.token('mcp:manage api-vault:device', 'user-1', 'other-client');
    const asDevice = await h.api('DELETE', `/api-devices/${sixth.id}`, both);
    expect([asDevice.status, asDevice.json.error]).toEqual([403, 'separation_of_duties']);
    const dry = await h.api('DELETE', `/api-devices/${sixth.id}?dryRun=true`, h.reviewer);
    expect(dry.json).toMatchObject({ dryRun: true, effects: ['device_removed'] });
    expect(await count(h, 'SELECT COUNT(*) AS n FROM api_devices')).toBe(1);
    expect((await h.api('DELETE', `/api-devices/${sixth.id}`, h.reviewer)).status).toBe(204);
    expect((await h.api('GET', `/api-devices/${sixth.id}`, h.manager)).status).toBe(404);
    const removals = await auditRows(h, 'gateway.api_vault.device.remove');
    expect(removals.filter((row) => row.outcome === 'success')).toHaveLength(2);
    expect(removals.filter((row) => row.outcome === 'denied').map((row) => row.detail.reason)).toEqual([
      'device_in_use',
      'separation_of_duties',
    ]);
  });
});

describe('API Vault device route: dry runs write nothing', () => {
  it('previews a route change with its effects, and a refused preview is audited as one', async () => {
    h = await setupDevice();
    const device = await h.enrollDevice();
    const preview = await h.api('PUT', `/connections/${h.connectionId}/route?dryRun=true`, h.manager, {
      runtime: 'device',
      deviceId: device.id,
      secretScope: 'personal',
      environments: { default: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } } },
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      dryRun: true,
      action: 'gateway.api_vault.route.set',
      diff: null,
      preview: { route: { runtime: 'device', deviceId: device.id } },
    });
    expect([...preview.json.effects].sort()).toEqual(
      ['approvals_voided', 'catalog_rebuilt', 'operations_quarantined', 'route_changed'].sort(),
    );
    expect(await count(h, 'SELECT COUNT(*) AS n FROM api_connection_routes')).toBe(0);
    const tools = (await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager)).json.items as {
      state: string;
    }[];
    expect(tools.every((tool) => tool.state === 'active')).toBe(true);
    expect(await auditRows(h, 'gateway.api_vault.route.set')).toHaveLength(0);

    const refused = await h.api('PUT', `/connections/${h.connectionId}/route?dryRun=true`, h.manager, {
      runtime: 'device',
      deviceId: device.id,
      secretScope: 'personal',
      environments: { default: { secretRef: 'sk_live_raw', credential: { type: 'bearer' } } },
    });
    expect([refused.status, refused.json.error]).toEqual([400, 'invalid_route']);
    const [denied] = await auditRows(h, 'gateway.api_vault.route.set');
    expect(denied).toMatchObject({ outcome: 'denied' });
    expect(denied?.detail).toMatchObject({ reason: 'invalid_route', dryRun: true });

    const revoke = await h.api('POST', `/api-devices/${device.id}/revoke?dryRun=true`, h.manager);
    expect(revoke.json).toMatchObject({ dryRun: true, effects: ['device_revoked'] });
    expect((await h.api('GET', `/api-devices/${device.id}`, h.manager)).json.device.status).toBe('active');
    const bad = await h.api('PUT', `/connections/${h.connectionId}/route?dryRun=maybe`, h.manager, {
      runtime: 'cloud',
    });
    expect(bad.json.error).toBe('invalid_request');
  });
});

describe('API Vault device route: poll limits', () => {
  it('holds one poll per device, at most one start per minimum interval, and refuses a replayed poll proof', async () => {
    h = await setupDevice();
    restore = setDeviceTimingForTests({ minPollIntervalMs: 1_000 });
    const device = await h.enrollDevice();
    // The enrollment's own poll holds the lease for the minimum interval.
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    let ts = Date.now();
    const poll = (waitMs: number) => {
      ts += 1;
      return device.call('POST', `/devices/${device.id}/poll?waitMs=${waitMs}`, {}, { ts });
    };
    const first = await poll(0);
    expect(first.status).toBe(200);
    expect(first.json.pollAfterMs).toBeGreaterThan(0);
    const second = await poll(0);
    expect(second.status).toBe(429);
    expect(second.json).toMatchObject({ error: 'poll_in_progress', retryAfter: 1 });
    expect(second.json.pollAfterMs).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 1_050));

    // Concurrent polls: one holds the lease, every other one is refused at once.
    const concurrent = await Promise.all(Array.from({ length: 6 }, () => poll(300)));
    expect(concurrent.filter((answer) => answer.status === 200)).toHaveLength(1);
    expect(concurrent.filter((answer) => answer.json?.error === 'poll_in_progress')).toHaveLength(5);
    await new Promise((resolve) => setTimeout(resolve, 1_050));

    // A captured poll proof never replays: a poll's time must be newer than the last accepted one.
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const key = device.key;
    if (!key) throw new Error('no key');
    const path = `/devices/${device.id}/poll?waitMs=0`;
    ts += 1;
    const header = await proofHeader(key, {
      method: 'POST',
      path: `/api/v1/api-vault-device${path}`,
      deviceId: device.id,
      ts,
      nonce,
      body: '{}',
    });
    expect((await device.call('POST', path, {}, { header })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    const replayed = await device.call('POST', path, {}, { header });
    expect([replayed.status, replayed.json.error]).toEqual([401, 'device_proof_replayed']);
    const older = await device.call('POST', path, {}, { ts: ts - 5 });
    expect(older.json.error).toBe('device_proof_replayed');
    // Polls never spend a nonce row (the one there is the enrollment's).
    expect(await count(h, 'SELECT COUNT(*) AS n FROM api_device_nonces')).toBe(1);
  }, 20_000);

  it('limits how many devices of one owner poll at once', async () => {
    h = await setupDevice();
    restore = setDeviceTimingForTests({ minPollIntervalMs: 5_000 });
    // Ten other active devices of the owner hold a lease now.
    await seedActive(h, 10, Date.now());
    await h.db
      .prepare("UPDATE api_devices SET poll_until = ? WHERE id LIKE 'dev_seed_%'")
      .bind(Date.now() + 60_000)
      .run();
    const device = h.makeDevice();
    const code = (await device.enroll()).enrollmentCode;
    await h.api('POST', `/api-devices/${device.id}/decision`, h.manager, { approve: true, keyId: code });
    const refused = await device.call('POST', `/devices/${device.id}/poll?waitMs=0`, {});
    expect([refused.status, refused.json.error]).toEqual([429, 'poll_limit']);
    await h.db.prepare("UPDATE api_devices SET poll_until = NULL WHERE id = 'dev_seed_0'").run();
    expect((await device.call('POST', `/devices/${device.id}/poll?waitMs=0`, {})).status).toBe(200);
  });

  it('writes one row per idle poll and pins its D1 queries', async () => {
    h = await setupDevice();
    const device = await h.enrollDevice();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const before = await totalChanges(h);
    h.queries.device = 0;
    expect((await device.poll(0)).jobs).toHaveLength(0);
    const idle = { rows: (await totalChanges(h)) - before, queries: h.queries.device };
    await new Promise((resolve) => setTimeout(resolve, 60));
    const longBefore = await totalChanges(h);
    h.queries.device = 0;
    expect((await device.poll(400)).jobs).toHaveLength(0);
    const long = { rows: (await totalChanges(h)) - longBefore, queries: h.queries.device };
    // The device row (lease, poll time, last seen) is the only row written; a poll reads its device,
    // writes one batch of 3 statements (lease, upkeep) and claims at most `maxPollReads` times.
    expect(idle).toEqual({ rows: 1, queries: 5 });
    expect(long.rows).toBe(1);
    expect(long.queries).toBeLessThanOrEqual(14);
    // Only the enrollment's nonce: polls spend none.
    expect(await count(h, 'SELECT COUNT(*) AS n FROM api_device_nonces')).toBe(1);
  });
});

describe('API Vault device route: late answers and orphaned jobs', () => {
  it('refuses an answer after the grant expired and ends the orphaned job lost', async () => {
    h = await setupDevice();
    const device = await h.enrollDevice();
    const key = device.key;
    if (!key) throw new Error('no key');
    // A started job whose waiting invocation is gone (an evicted Worker): nothing ends it but its expiry.
    await h.db
      .prepare(
        `INSERT INTO api_device_jobs (id, owner, device_id, connection_id, operation, key_id, grant_token, status,
           created_at, claim_by, expires_at, claimed_at, started_at)
         VALUES ('dg_orphan', 'user-1', ?, ?, 'get_user', ?, 'g', 'started', 0, 0, ?, 0, 0)`,
      )
      .bind(device.id, h.connectionId, key.keyId, Date.now() - 1)
      .run();
    const late = await device.call('POST', `/devices/${device.id}/jobs/dg_orphan/result`, {
      result: { outcome: 'sent', status: 200, headers: {}, contentType: 'application/json', body: null },
    });
    expect([late.status, late.json.error]).toEqual([409, 'grant_unavailable']);
    // The device's next poll ends it `lost` (its upkeep), as maintenance would.
    await new Promise((resolve) => setTimeout(resolve, 60));
    await device.poll(0);
    const row = await h.db.prepare("SELECT status, reason FROM api_device_jobs WHERE id = 'dg_orphan'").first();
    expect(row).toEqual({ status: 'lost', reason: 'timeout' });
  });

  it('maintenance ends orphaned jobs and removes expired enrollments, old revoked devices and nonces', async () => {
    h = await setupDevice();
    const now = Date.now();
    const insertJob = (id: string, status: string, expiresAt: number) =>
      h?.db
        .prepare(
          `INSERT INTO api_device_jobs (id, owner, device_id, connection_id, operation, key_id, grant_token, status,
             created_at, claim_by, expires_at)
           VALUES (?, 'user-1', 'dev_x', 'c', 'op', 'k', 'g', ?, 0, 0, ?)`,
        )
        .bind(id, status, expiresAt)
        .run();
    await insertJob('started-orphan', 'started', now - 1);
    await insertJob('claimed-orphan', 'claimed', now - 1);
    await insertJob('started-live', 'started', now + 60_000);
    await insertJob('done-old', 'done', now - 2 * HOUR);
    await h.db
      .prepare(
        `INSERT INTO api_devices (owner, id, name, status, key_id, public_key, enroll_client, created_at, expires_at, revoked_at)
         VALUES ('user-1', 'dev_expired', 'x', 'pending', 'k1', 'p1', 'c', 0, ?, NULL),
                ('user-1', 'dev_old_revoked', 'x', 'revoked', 'k2', 'p2', 'c', 0, 0, ?),
                ('user-1', 'dev_new_revoked', 'x', 'revoked', 'k3', 'p3', 'c', 0, 0, ?)`,
      )
      .bind(now - 1, now - 31 * 24 * HOUR, now - HOUR)
      .run();
    await h.db
      .prepare("INSERT INTO api_device_nonces (owner, device_id, nonce, expires_at) VALUES ('user-1', 'd', 'n', ?)")
      .bind(now - 1)
      .run();
    await h.db.batch(deviceSweepStatements(h.db, now));
    const jobs = (await h.db.prepare('SELECT id, status FROM api_device_jobs ORDER BY id').all()).results;
    expect(jobs).toEqual([
      { id: 'claimed-orphan', status: 'expired' },
      { id: 'started-live', status: 'started' },
      { id: 'started-orphan', status: 'lost' },
    ]);
    const devices = (await h.db.prepare('SELECT id FROM api_devices ORDER BY id').all()).results;
    expect(devices).toEqual([{ id: 'dev_new_revoked' }]);
    expect(await count(h, 'SELECT COUNT(*) AS n FROM api_device_nonces')).toBe(0);
  });
});

describe('API Vault device route: credential placement', () => {
  it('accepts X-Api-Key as a device credential header, like a sealed credential, and refuses transport headers', async () => {
    h = await setupDevice();
    const device = await h.enrollDevice();
    const environments = (header: string) => ({
      default: { secretRef: 'akvault://billing/token', credential: { type: 'api_key', header } },
    });
    const routed = await h.route({
      runtime: 'device',
      deviceId: device.id,
      secretScope: 'personal',
      environments: environments('X-Api-Key'),
    });
    expect(routed.status).toBe(200);
    expect(Object.values(routed.json.route.environments)).toEqual([
      {
        secretRef: 'akvault://billing/token',
        placement: { in: 'header', name: 'X-Api-Key', scheme: 'raw' },
        origin: ORIGIN,
      },
    ]);
    for (const header of ['Host', 'Cookie', 'Content-Length']) {
      const refused = await h.route({
        runtime: 'device',
        deviceId: device.id,
        secretScope: 'personal',
        environments: environments(header),
      });
      expect([header, refused.status, refused.json.error]).toEqual([header, 400, 'invalid_route']);
    }
  });

  it('refuses a call once the environment moved its credential, until the route is set again', async () => {
    h = await setupDevice();
    const device = await h.enrollDevice();
    const routed = await h.route({
      runtime: 'device',
      deviceId: device.id,
      secretScope: 'personal',
      environments: {
        default: { secretRef: 'akvault://billing/token', credential: { type: 'api_key', header: 'X-Token' } },
      },
    });
    expect(routed.status).toBe(200);
    const listed = (await h.api('GET', `/connections/${h.connectionId}/environments`, h.manager)).json.items as {
      id: string;
    }[];
    const environment = listed[0] as { id: string };
    const patched = await h.api('PATCH', `/connections/${h.connectionId}/environments/${environment.id}`, h.manager, {
      credentialQuery: 'api_key',
    });
    expect(patched.status).toBe(200);
    const route = (await h.api('GET', `/connections/${h.connectionId}/route`, h.manager)).json.route;
    expect(route.staleEnvironments).toEqual(['default']);
    await h.approveAll(h.connectionId);
    const result = await h.call('get_user', { id: '1' });
    expect(errorOf(result)).toMatchObject({ code: 'device_route_stale' });
    expect(await count(h, 'SELECT COUNT(*) AS n FROM api_device_jobs')).toBe(0);
    // Set again for the query parameter the environment now names: the placement follows it.
    const again = await h.route({
      runtime: 'device',
      deviceId: device.id,
      secretScope: 'personal',
      environments: { default: { secretRef: 'akvault://billing/token', credential: { type: 'api_key' } } },
    });
    expect(again.status).toBe(200);
    expect(again.json.route.staleEnvironments).toBeUndefined();
    expect(Object.values(again.json.route.environments)).toEqual([
      { secretRef: 'akvault://billing/token', placement: { in: 'query', name: 'api_key' }, origin: ORIGIN },
    ]);
  });
});

describe('API Vault device route: the host of a secret', () => {
  it('refuses a call once the environment went to another host, until the route is set again', async () => {
    const d = await setupDevice();
    h = d;
    const device = await d.enrollDevice();
    const setRoute = () =>
      d.route({
        runtime: 'device',
        deviceId: device.id,
        secretScope: 'personal',
        environments: { default: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } } },
      });
    expect((await setRoute()).status).toBe(200);
    const base = `/connections/${h.connectionId}`;
    const [environment] = (await h.api('GET', `${base}/environments`, h.manager)).json.items as { id: string }[];
    const patched = await h.api('PATCH', `${base}/environments/${environment?.id}`, h.manager, {
      baseUrl: `https://${ALT_REST_HOST}/v1`,
    });
    expect(patched.status).toBe(200);
    expect((await h.api('GET', `${base}/route`, h.manager)).json.route.staleEnvironments).toEqual(['default']);
    await h.approveAll(h.connectionId);
    expect(errorOf(await h.call('get_user', { id: '1' }))).toMatchObject({ code: 'device_route_stale' });
    expect(await count(h, 'SELECT COUNT(*) AS n FROM api_device_jobs')).toBe(0);
    const again = await setRoute();
    expect(again.json.route.staleEnvironments).toBeUndefined();
  });
});

describe('API Vault device route: MCP management', () => {
  it('offers route and device management to a manage token, never the enrollment decision', async () => {
    h = await setupDevice();
    const device = await h.enrollDevice();
    const client = await h.mcp(h.manager);
    const tools = await client.listTools();
    const devicesTool = tools.tools.find((tool) => tool.name === 'api_devices');
    expect(devicesTool).toBeDefined();
    const action = devicesTool?.inputSchema.properties?.action as { enum?: string[] } | undefined;
    const actions = action?.enum;
    expect(actions).toEqual(['list', 'get', 'revoke', 'get_route', 'set_route']);
    const preview = await client.callTool({
      name: 'api_devices',
      arguments: {
        action: 'set_route',
        collection: 'billing',
        dryRun: true,
        route: {
          runtime: 'device',
          deviceId: device.id,
          secretScope: 'personal',
          environments: { default: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } } },
        },
      },
    });
    expect(preview.isError).toBeFalsy();
    expect(preview.structuredContent).toMatchObject({ dryRun: true, action: 'gateway.api_vault.route.set' });
    expect(await count(h, 'SELECT COUNT(*) AS n FROM api_connection_routes')).toBe(0);
    const decide = await client.callTool({ name: 'api_devices', arguments: { action: 'decide', device: device.id } });
    expect(decide.isError).toBe(true);
    await client.close();
  });
});
