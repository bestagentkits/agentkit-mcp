import { describe, expect, it } from 'vitest';
import { ACCOUNT_KEY_PREFIX, MAX_SNAPSHOT_BYTES } from '../../src/subscriptions/snapshot.js';
import { createGatewayHarness } from './gateway-harness.js';

/**
 * The device pairing and ingestion API under /api/v1/subscriptions/devices: off unless
 * SUBSCRIPTIONS_ENABLED, a device's own person token (subscriptions:manage, its session's grant id)
 * pairs and writes, and only the trusted decision surface approves.
 */

const ON = { SUBSCRIPTIONS_ENABLED: 'true' };
const DEVICE_SCOPES = 'subscriptions:manage mcp:invoke mcp:discover';
const CONSOLE_SCOPES = 'subscriptions:manage mcp:manage';
const KEY = `${ACCOUNT_KEY_PREFIX}acctA${'A'.repeat(38)}`;

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

const deviceToken = (h: Harness, session = 'cli-session-1') =>
  h.token(DEVICE_SCOPES, 'user-1', 'ak-cli', { grant_id: session });
const consoleToken = (h: Harness) => h.token(CONSOLE_SCOPES, 'user-1', 'console', { grant_id: 'console-session' });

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

async function pairAndApprove(h: Harness, device: string) {
  const asked = await h.api('POST', '/subscriptions/devices/pairings', device, {
    deviceId: 'dev-a',
    provider: 'codex',
    integration: 'codex_app_server',
    accountKey: KEY,
  });
  expect(asked.status).toBe(201);
  const id = asked.json.id as string;
  const decided = await h.api('POST', `/subscriptions/devices/pairings/${id}/decision`, await consoleToken(h), {
    approve: true,
  });
  expect(decided.status).toBe(200);
  return id;
}

describe('subscription device API', () => {
  it('answers 404 subscriptions_disabled for every path while the flag is off, without reading the token', async () => {
    const h = await createGatewayHarness();
    for (const [method, path] of [
      ['POST', '/subscriptions/devices/pairings'],
      ['GET', '/subscriptions/devices/grants/sd_AAAAAAAAAAAAAAAAAAAAAA'],
      ['POST', '/subscriptions/devices/grants/sd_AAAAAAAAAAAAAAAAAAAAAA/snapshots?generation=1'],
    ] as const) {
      const res = await h.api(method, path, 'not-a-token', method === 'GET' ? undefined : {});
      expect(res.status, path).toBe(404);
      expect(res.json.error).toBe('subscriptions_disabled');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('pairs, approves, ingests and deduplicates over REST', async () => {
    const h = await createGatewayHarness(ON);
    const device = await deviceToken(h);
    expect((await h.api('POST', '/subscriptions/devices/pairings', 'bad-token', {})).status).toBe(401);
    // A person token without subscriptions:manage: 403 naming the scope.
    const reader = await h.token('subscriptions:read', 'user-1', 'agent');
    const refused = await h.api('POST', '/subscriptions/devices/pairings', reader, {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: null,
    });
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('insufficient_scope');
    expect(refused.headers.get('www-authenticate')).toContain('subscriptions:manage');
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
    expect(asked.json).toMatchObject({ status: 'pending', identity: true, bindingId: null });
    const id = asked.json.id as string;
    // The device cannot approve its own pairing.
    const self = await h.api('POST', `/subscriptions/devices/pairings/${id}/decision`, device, { approve: true });
    expect(self.status).toBe(403);
    expect(self.json.error).toBe('separation_of_duties');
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
    const decided = await h.api('POST', `/subscriptions/devices/pairings/${id}/decision`, console, { approve: true });
    expect(decided.status).toBe(200);
    expect(decided.json.status).toBe('active');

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
    // Paced: an immediate retry waits.
    const paced = await post(h, path, device, body);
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

  it('refuses an oversized or unparsable body and a missing generation before storage', async () => {
    const h = await createGatewayHarness(ON);
    const device = await deviceToken(h);
    const id = await pairAndApprove(h, device);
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

  it('lets the device disconnect itself and the owner revoke it', async () => {
    const h = await createGatewayHarness(ON);
    const device = await deviceToken(h);
    const id = await pairAndApprove(h, device);
    const console = await consoleToken(h);
    const listed = await h.api('GET', '/subscriptions/devices/pairings?status=active', console);
    expect(listed.json.items.map((item: { id: string }) => item.id)).toEqual([id]);
    expect((await h.api('GET', '/subscriptions/devices/pairings?status=bogus', console)).status).toBe(400);
    expect((await h.api('DELETE', `/subscriptions/devices/grants/${id}`, device)).status).toBe(204);
    const after = await h.api('GET', `/subscriptions/devices/grants/${id}`, device);
    expect(after.json.grant.status).toBe('revoked');
    expect((await h.api('DELETE', `/subscriptions/devices/pairings/${id}`, console)).status).toBe(404);
  });
});
