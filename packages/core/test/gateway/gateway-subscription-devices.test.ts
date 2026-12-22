import { describe, expect, it } from 'vitest';
import { ensureSchema } from '../../src/store/sql.js';
import { ACCOUNT_KEY_PREFIX, MAX_SNAPSHOT_BYTES } from '../../src/subscriptions/snapshot.js';
import { createAccount, unlinkBinding } from '../../src/subscriptions/subscription-store.js';
import { CONSOLE_CLIENT_ID, createGatewayHarness, SUBSCRIPTIONS_ON, stoppedClock } from './gateway-harness.js';

/**
 * The device pairing and ingestion API under /api/v1/subscriptions/devices: off unless
 * SUBSCRIPTIONS_ENABLED, a device's own person token (subscriptions:report, its session's grant id)
 * pairs and writes. A pairing is connected at once when the account it reports for is unambiguous;
 * one left pending (no stable identity, several accounts of the provider) is decided only on the
 * trusted decision surface (the pinned console client).
 */

const ON = SUBSCRIPTIONS_ON;
/** What the `ak` CLI asks for: subscriptions:report alone. */
const DEVICE_SCOPES = 'subscriptions:report';
const CONSOLE_SCOPES = 'subscriptions:manage mcp:manage';
const KEY = `${ACCOUNT_KEY_PREFIX}acctA${'A'.repeat(38)}`;

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

const deviceToken = (h: Harness, session = 'cli-session-1') =>
  h.token(DEVICE_SCOPES, 'user-1', 'ak-cli', { grant_id: session });
const consoleToken = (h: Harness) =>
  h.token(CONSOLE_SCOPES, 'user-1', CONSOLE_CLIENT_ID, { grant_id: 'console-session' });

function snapshot(observedAt: Date, used: number) {
  return JSON.stringify({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: KEY,
    source: { kind: 'device', integration: 'codex_app_server' },
    observedAt: observedAt.toISOString(),
    status: 'ok',
    pools: [
      {
        workspace: null,
        group: 'default',
        windows: [
          {
            kind: 'weekly',
            durationSeconds: 604_800,
            usedPercent: used,
            remainingPercent: 100 - used,
            resetAt: '2099-01-01T00:00:00Z',
            status: 'ok',
          },
        ],
      },
    ],
  });
}

async function post(h: Harness, path: string, bearer: string, body: string, headers: Record<string, string> = {}) {
  const res = await h.fetchApp(`https://gw.test/api/v1${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', ...headers },
    body,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

/** Pairs a device with a stable identity, which is connected at once. */
async function pairDevice(h: Harness, device: string) {
  const asked = await h.api('POST', '/subscriptions/devices/pairings', device, {
    deviceId: 'dev-a',
    provider: 'codex',
    integration: 'codex_app_server',
    accountKey: KEY,
  });
  expect(asked.status).toBe(201);
  expect(asked.json.status).toBe('active');
  return asked.json.id as string;
}

describe('subscription device API', () => {
  it('answers 404 subscriptions_disabled for every path while the flag is off, without reading the token', async () => {
    const h = await createGatewayHarness();
    for (const [method, path] of [
      ['POST', '/subscriptions/devices/pairings'],
      ['GET', '/subscriptions/devices/identity-salt'],
      ['GET', '/subscriptions/devices/grants/sd_AAAAAAAAAAAAAAAAAAAAAA'],
      ['POST', '/subscriptions/devices/grants/sd_AAAAAAAAAAAAAAAAAAAAAA/snapshots?generation=1'],
    ] as const) {
      const res = await h.api(method, path, 'not-a-token', method === 'GET' ? undefined : {});
      expect(res.status, path).toBe(404);
      expect(res.json.error).toBe('subscriptions_disabled');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it("serves the owner's identity salt to the owner's device tokens only, stable and never cached", async () => {
    const h = await createGatewayHarness(ON);
    const path = '/subscriptions/devices/identity-salt';
    const first = await h.api('GET', path, await deviceToken(h));
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(first.json).sort()).toEqual(['accountKeyPrefix', 'createdAt', 'salt']);
    expect(first.json.salt).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.json.accountKeyPrefix).toBe(ACCOUNT_KEY_PREFIX);
    // Another device session of the same owner answers the same salt; another owner gets its own.
    const again = await h.api('GET', path, await deviceToken(h, 'cli-session-2'));
    expect(again.json).toEqual(first.json);
    const other = await h.api('GET', path, await h.token(DEVICE_SCOPES, 'user-2', 'ak-cli', { grant_id: 's' }));
    expect(other.status).toBe(200);
    expect(other.json.salt).not.toBe(first.json.salt);
    // Concurrent first calls of a new owner agree.
    const tokens = await Promise.all(
      [1, 2, 3, 4].map((i) => h.token(DEVICE_SCOPES, 'user-3', 'ak-cli', { grant_id: `s${i}` })),
    );
    const raced = await Promise.all(tokens.map((token) => h.api('GET', path, token)));
    expect(new Set(raced.map((res) => res.json.salt)).size).toBe(1);

    // Manage only, read only, an agent acting for the owner and a service client are refused.
    for (const [token, error] of [
      [await consoleToken(h), 'insufficient_scope'],
      [await h.token('subscriptions:read', 'user-1', 'agent'), 'insufficient_scope'],
      [
        await h.issuer.sign({ sub: 'user-1', client_id: 'ak-cli', scope: DEVICE_SCOPES, act: { sub: 'bot' } }),
        'principal_not_allowed',
      ],
      [
        await h.issuer.sign(
          {
            sub: 'aksvc_SSSSSSSSSSSSSSSSSSSSSS',
            client_id: 'aksvc_SSSSSSSSSSSSSSSSSSSSSS',
            principal_type: 'service',
            owner_type: 'user',
            owner_id: 'user-1',
            scope: DEVICE_SCOPES,
          },
          { expiresIn: '60s' },
        ),
        'principal_not_allowed',
      ],
    ] as const) {
      const refused = await h.api('GET', path, token);
      expect(refused.status, error).toBe(403);
      expect(refused.json.error).toBe(error);
      expect(refused.json.salt).toBeUndefined();
      expect(refused.headers.get('cache-control')).toBe('no-store');
    }
    const anonymous = await h.api('GET', path);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('cache-control')).toBe('no-store');
    // Only the exact path serves it; no other method or nested path does (a path the device API does
    // not serve falls through to the management API, which refuses a device token).
    for (const [method, other] of [
      ['GET', `${path}/x`],
      ['GET', '/subscriptions/devices/grants/identity-salt'],
      ['GET', '/subscriptions/devices/pairings/identity-salt'],
      ['POST', path],
      ['DELETE', path],
    ] as const) {
      const res = await h.api(method, other, await deviceToken(h), method === 'POST' ? {} : undefined);
      expect([403, 404], `${method} ${other}`).toContain(res.status);
      expect(res.json.salt, `${method} ${other}`).toBeUndefined();
    }

    // The salt is in no audit row and no other answer.
    const audit = await h.db.prepare('SELECT * FROM audit_events').all<Record<string, unknown>>();
    expect(JSON.stringify(audit.results)).not.toContain(first.json.salt);
    const status = await h.api('GET', '/subscriptions/devices/pairings', await consoleToken(h));
    expect(JSON.stringify(status.json)).not.toContain(first.json.salt);
  });

  it('pairs, connects, ingests and deduplicates over REST', async () => {
    const h = await createGatewayHarness(ON);
    const device = await deviceToken(h);
    expect((await h.api('POST', '/subscriptions/devices/pairings', 'bad-token', {})).status).toBe(401);
    // A person token without subscriptions:report: 403 naming the scope.
    const reader = await h.token('subscriptions:read', 'user-1', 'agent');
    const refused = await h.api('POST', '/subscriptions/devices/pairings', reader, {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: null,
    });
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('insufficient_scope');
    expect(refused.headers.get('www-authenticate')).toContain('subscriptions:report');
    // Unknown fields are refused.
    expect(
      (await h.api('POST', '/subscriptions/devices/pairings', device, { deviceId: 'dev-a', extra: 1 })).status,
    ).toBe(400);

    const asked = await h.api('POST', '/subscriptions/devices/pairings', device, {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: KEY,
    });
    expect(asked.status).toBe(201);
    // Running the device's own sign-in is the decision: a device with a stable identity is
    // connected at once, to the account of that identity (created on first sight).
    expect(asked.json).toMatchObject({ status: 'active', identity: true });
    expect(asked.json.bindingId).toMatch(/^sb_/);
    const id = asked.json.id as string;
    const connects = await h.db
      .prepare("SELECT target, outcome FROM audit_events WHERE action = 'gateway.subscription.device.connect'")
      .all<Record<string, unknown>>();
    expect(connects.results).toEqual([expect.objectContaining({ target: id, outcome: 'success' })]);

    const status = await h.api('GET', `/subscriptions/devices/grants/${id}`, device);
    expect(status.status).toBe(200);
    expect(status.headers.get('cache-control')).toBe('no-store');
    const generation = status.json.binding.generation as number;
    expect(status.json).toMatchObject({ grant: { status: 'active' }, binding: { status: 'linked' }, refresh: null });

    const observed = new Date();
    const body = snapshot(observed, 30);
    const path = `/subscriptions/devices/grants/${id}/snapshots?generation=${generation}`;
    const accepted = await post(h, path, device, body);
    expect(accepted.status).toBe(200);
    expect(accepted.json).toMatchObject({ accepted: true, duplicate: false, generation });
    // An immediate retry of the same observation (a lost answer) is a duplicate, not a wait.
    const retried = await post(h, path, device, body);
    expect(retried.status).toBe(200);
    expect(retried.json).toMatchObject({ accepted: false, duplicate: true });
    // Paced: any other submission right after waits.
    const paced = await post(h, path, device, snapshot(new Date(observed.getTime() + 1000), 31));
    expect(paced.status).toBe(429);
    expect(Number(paced.headers.get('retry-after'))).toBeGreaterThan(0);

    // Another session of the same client (a second machine or re-login) is not this grant.
    const other = await deviceToken(h, 'cli-session-2');
    expect((await h.api('GET', `/subscriptions/devices/grants/${id}`, other)).status).toBe(404);
    // The decoded path is checked: an escaped id names the same grant, and the same rules apply.
    const escaped = `/subscriptions/devices/grants/%73${id.slice(1)}`;
    expect((await h.api('GET', escaped, other)).status).toBe(404);
    expect((await h.api('GET', escaped, device)).status).toBe(200);
    // A malformed id never reaches storage.
    expect((await h.api('GET', '/subscriptions/devices/grants/sd_..%2F..', device)).status).toBe(404);
  });

  it('leaves a pairing pending when the account is ambiguous, and lets only the pinned console decide it', async () => {
    const h = await createGatewayHarness(ON);
    const device = await deviceToken(h);
    // Two codex accounts and a device without a stable identity: the gateway cannot tell which
    // subscription the device reports for, so the owner picks one on the console.
    await ensureSchema(h.db);
    const first = await createAccount(h.db, 'user-1', { provider: 'codex', alias: 'Work' }, Date.now());
    await createAccount(h.db, 'user-1', { provider: 'codex', alias: 'Home' }, Date.now());
    const request = { deviceId: 'dev-b', provider: 'codex', integration: 'codex_app_server', accountKey: null };
    const asked = await h.api('POST', '/subscriptions/devices/pairings', device, request);
    expect(asked.status).toBe(201);
    expect(asked.json).toMatchObject({ status: 'pending', identity: false, bindingId: null });
    const id = asked.json.id as string;
    // Asking again returns the same pending pairing; a pairing left pending records no refusal.
    const again = await h.api('POST', '/subscriptions/devices/pairings', device, request);
    expect(again.json).toMatchObject({ id, status: 'pending' });
    const noise = await h.db
      .prepare("SELECT outcome FROM audit_events WHERE action = 'gateway.subscription.device.connect'")
      .all<{ outcome: string }>();
    expect(noise.results).toEqual([]);

    // The device's token decides nothing, not even with subscriptions:manage and from another client.
    const self = await h.api('POST', `/subscriptions/devices/pairings/${id}/decision`, device, { approve: true });
    expect(self.status).toBe(403);
    expect(self.json.error).toBe('insufficient_scope');
    const loaded = await h.token('subscriptions:report subscriptions:manage', 'user-1', 'other-ui');
    const mixed = await h.api('POST', `/subscriptions/devices/pairings/${id}/decision`, loaded, { approve: true });
    expect(mixed.status).toBe(403);
    expect(mixed.json.error).toBe('separation_of_duties');
    // A clean manage-only token of a client other than the pinned console is no decider either.
    const dashboard = await h.token('subscriptions:manage', 'user-1', 'dashboard');
    const unpinned = await h.api('POST', `/subscriptions/devices/pairings/${id}/decision`, dashboard, {
      approve: true,
    });
    expect(unpinned.status).toBe(403);
    expect(unpinned.json.error).toBe('separation_of_duties');
    // Pending: nothing can be written.
    const early = await post(
      h,
      `/subscriptions/devices/grants/${id}/snapshots?generation=1`,
      device,
      snapshot(new Date(), 1),
    );
    expect(early.status).toBe(403);
    expect(early.json.error).toBe('device_grant_inactive');

    const console = await consoleToken(h);
    const review = await h.api('GET', `/subscriptions/devices/pairings/${id}`, console);
    expect(review.status).toBe(200);
    const unnamed = await h.api('POST', `/subscriptions/devices/pairings/${id}/decision`, console, { approve: true });
    expect(unnamed.status).toBe(400);
    expect(unnamed.json.error).toBe('account_required');
    const decided = await h.api('POST', `/subscriptions/devices/pairings/${id}/decision`, console, {
      approve: true,
      accountId: first.id,
    });
    expect(decided.status).toBe(200);
    expect(decided.json.status).toBe('active');
    const status = await h.api('GET', `/subscriptions/devices/grants/${id}`, device);
    expect(status.json).toMatchObject({ grant: { status: 'active' }, binding: { status: 'linked' } });
  });

  it('refuses an oversized or unparsable body and a missing generation before storage', async () => {
    const h = await createGatewayHarness(ON);
    const device = await deviceToken(h);
    const id = await pairDevice(h, device);
    const base = `/subscriptions/devices/grants/${id}/snapshots`;
    const missing = await post(h, base, device, snapshot(new Date(), 1));
    expect(missing.status).toBe(400);
    expect(missing.json.message).toContain('generation');
    const big = await post(h, `${base}?generation=2`, device, 'x'.repeat(MAX_SNAPSHOT_BYTES + 1));
    expect(big.status).toBe(413);
    expect(big.json.error).toBe('payload_too_large');
    const bad = await post(h, `${base}?generation=2`, device, '{"schemaVersion":"subscriptions/v1"}');
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ error: 'invalid_snapshot', snapshotError: { code: 'required' } });
  });

  it('records refusals of unknown grant ids once per caller and minute', async () => {
    const h = await createGatewayHarness(ON, { now: stoppedClock() });
    const device = await deviceToken(h);
    const path = '/subscriptions/devices/grants/sd_AAAAAAAAAAAAAAAAAAAAAA/snapshots?generation=1';
    for (let i = 0; i < 4; i += 1) {
      const res = await post(h, path, device, snapshot(new Date(), 1));
      expect(res.status).toBe(404);
      expect(res.json.error).toBe('not_found');
    }
    const { results } = await h.db
      .prepare("SELECT action FROM audit_events WHERE action = 'gateway.subscription.device.submit'")
      .all<{ action: string }>();
    expect(results).toHaveLength(1);
  });

  it('answers a snapshot for a binding the owner unlinked with device_not_linked', async () => {
    const h = await createGatewayHarness(ON);
    const device = await deviceToken(h);
    const id = await pairDevice(h, device);
    const status = await h.api('GET', `/subscriptions/devices/grants/${id}`, device);
    const bindingId = status.json.binding.id as string;
    // The owner unlinks the binding (the management route is #77's; the store change is the same).
    await unlinkBinding(h.db, 'user-1', bindingId, Date.now());
    const generation = (await h.api('GET', `/subscriptions/devices/grants/${id}`, device)).json.binding.generation;
    const res = await post(
      h,
      `/subscriptions/devices/grants/${id}/snapshots?generation=${generation}`,
      device,
      snapshot(new Date(), 1),
    );
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('device_not_linked');
    // Connecting again does not undo the owner's unlink: the new pairing waits for the console.
    const again = await h.api('POST', '/subscriptions/devices/pairings', device, {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: KEY,
    });
    expect(again.status).toBe(201);
    expect(again.json).toMatchObject({ status: 'pending', bindingId: null });
  });

  it('lets the device disconnect itself and the owner revoke it', async () => {
    const h = await createGatewayHarness(ON);
    const device = await deviceToken(h);
    const id = await pairDevice(h, device);
    const console = await consoleToken(h);
    const listed = await h.api('GET', '/subscriptions/devices/pairings?status=active', console);
    expect(listed.json.items.map((item: { id: string }) => item.id)).toEqual([id]);
    expect((await h.api('GET', '/subscriptions/devices/pairings?status=bogus', console)).status).toBe(400);
    expect((await h.api('DELETE', `/subscriptions/devices/grants/${id}`, device)).status).toBe(204);
    const after = await h.api('GET', `/subscriptions/devices/grants/${id}`, device);
    expect(after.json.grant.status).toBe('revoked');
    expect((await h.api('DELETE', `/subscriptions/devices/pairings/${id}`, console)).status).toBe(404);
    // The device gave its binding up itself, which is not the owner's unlink: connecting again
    // connects it at once.
    const again = await pairDevice(h, device);
    expect(again).not.toBe(id);
  });
});
