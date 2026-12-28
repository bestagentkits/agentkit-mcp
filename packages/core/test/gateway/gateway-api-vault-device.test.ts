import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromB64url, signingKeyFromSeed } from '../../src/apivault/device/device-crypto.js';
import { signGrant } from '../../src/apivault/device/device-grant.js';
import { setDeviceTimingForTests } from '../../src/apivault/device/device-model.js';
import { b64url, canonicalJson, unb64url } from '../apivault/reference-device.js';
import { CANARY, EVIL_HOST } from '../upstream/fake-rest.js';
import { type DeviceHarness, deviceEnv, errorOf, randomSeed, setupDevice } from './device-harness.js';
import { auditRows } from './gateway-harness.js';

/**
 * The API Vault device route (ADR 0041), end to end with the in-process reference device: one route
 * per connection, grants verified on the device, AK Vault references resolved only there, no cloud
 * fallback, and the secret never reaching the gateway.
 */

let h: DeviceHarness | undefined;
afterEach(() => {
  h?.restoreTiming();
  h = undefined;
  vi.restoreAllMocks();
});

/** Run `call` while the device works through one poll. */
async function withDevice<T>(
  call: Promise<T>,
  device: { pollOnce: (waitMs?: number) => Promise<unknown> },
): Promise<{ result: T; outcome: unknown }> {
  const outcome = await device.pollOnce(2000);
  return { result: await call, outcome };
}

describe('API Vault device route: happy path', () => {
  it('routes a connection to an enrolled device and the device sends with its own AK Vault secret', async () => {
    h = await setupDevice();
    const device = await h.enrollDevice();
    const routed = await h.personalRoute(device.id);
    expect(routed.status).toBe(200);
    expect(routed.json.route).toMatchObject({ runtime: 'device', deviceId: device.id, secretScope: 'personal' });
    // The route joins every fingerprint: the operations wait for a fresh review by another client.
    const tools = (await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager)).json.items;
    expect(tools.every((tool: { state: string }) => tool.state === 'quarantined')).toBe(true);
    const sameClient = await h.api('PATCH', `/connections/${h.connectionId}/tools/get_user`, h.manager, {
      approve: true,
      fingerprint: tools.find((tool: { name: string }) => tool.name === 'get_user').fingerprint,
    });
    expect(sameClient.status).toBe(403);
    await h.approveAll(h.connectionId);

    const { result, outcome } = await withDevice(h.call('get_user', { id: '42' }), device);
    expect(outcome).toMatchObject({ action: 'sent', resultStatus: 200, upstreamStatus: 200 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: 200, body: { id: '42', name: 'Ada' } });
    // The device placed the secret; the gateway sent nothing itself.
    const sent = h.rest.requests.at(-1);
    expect(sent?.headers.authorization).toBe(`Bearer ${CANARY}`);
    expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 1 });
    const calls = await auditRows(h, 'gateway.tool.invoke');
    expect(calls.at(-1)?.detail).toMatchObject({ runtime: 'device' });
    expect((await auditRows(h, 'gateway.api_vault.device.result')).at(-1)?.detail).toMatchObject({
      outcome: 'sent',
      status: 200,
    });
  });
});

/** A device-routed harness with one online, approved device and the route approved. */
async function routed(vars?: Record<string, string>) {
  h = await setupDevice(vars ? { vars } : {});
  const device = await h.enrollDevice();
  expect((await h.personalRoute(device.id)).status).toBe(200);
  await h.approveAll(h.connectionId);
  return { h, device };
}

/** Make the device look offline: its last poll is older than the online window. */
async function goOffline(harness: DeviceHarness) {
  await harness.db
    .prepare('UPDATE api_devices SET last_seen_at = ?')
    .bind(Date.now() - 10 * 60_000)
    .run();
}

describe('API Vault device route: scope advertising', () => {
  it('enforces api-vault:device without advertising it, so MCP clients never request it', async () => {
    h = await setupDevice();
    // MCP clients request every advertised scope when the challenge names none; an authorization
    // server that does not issue the runner's scope would then refuse their whole sign-in.
    const metadata = await (await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(metadata.scopes_supported).toEqual(expect.arrayContaining(['skills:read', 'mcp:manage']));
    expect(metadata.scopes_supported).not.toContain('api-vault:device');
    const capabilities = await (await h.fetchApp('https://gw.test/api/v1/capabilities')).json();
    expect(capabilities.auth.scopesSupported).toEqual(metadata.scopes_supported);
    // The runner still asks for the scope by name and enrolls with it.
    const device = await h.enrollDevice();
    expect(device.id).toBeTruthy();
  });
});

describe('API Vault device route: secrets never reach the gateway', () => {
  it('scrubs an upstream echo on the device, and no form of the secret is kept or shown anywhere', async () => {
    const { h, device } = await routed();
    const { result, outcome } = await withDevice(h.call('echo_secret'), device);
    expect(outcome).toMatchObject({ action: 'sent', resultStatus: 200 });
    expect(result.isError).toBeFalsy();
    const { result: failed } = await withDevice(h.call('error_echo'), device);
    expect(failed.isError).toBe(true);
    // The device really sent the canary upstream (twice), and nothing of it came back.
    expect(h.rest.requests.filter((r) => r.headers.authorization === `Bearer ${CANARY}`)).toHaveLength(2);
    const haystacks = await h.haystacks();
    for (const form of h.canaryForms()) for (const text of haystacks) expect(text).not.toContain(form);
    expect(h.counts.gatewaySends).toBe(0);
  });

  it('reports an upstream 401 as auth_required without marking the connection, whose credential lives on the device', async () => {
    const { h, device } = await routed();
    h.vault.personal.set('billing/token', 'a-synthetic-value-the-api-refuses');
    const { result } = await withDevice(h.call('get_user', { id: '9' }), device);
    expect(errorOf(result)).toMatchObject({ code: 'auth_required', outcome: 'sent' });
    const connection = (await h.api('GET', `/connections/${h.connectionId}`, h.manager)).json.connection;
    expect(connection.status).not.toBe('auth_required');
  });

  it('refuses a route that carries a literal secret instead of an AK Vault reference', async () => {
    h = await setupDevice();
    const device = await h.enrollDevice();
    const literal = await h.route({
      runtime: 'device',
      deviceId: device.id,
      secretScope: 'personal',
      environments: { default: { secretRef: CANARY, credential: { type: 'bearer' } } },
    });
    expect(literal.status).toBe(400);
    expect(literal.json.error).toBe('invalid_route');
    expect(JSON.stringify(literal.json)).not.toContain(CANARY);
  });
});

describe('API Vault device route: offline and disconnect never fall back to the cloud', () => {
  it('refuses at once when the device has not polled recently: nothing queued or sent', async () => {
    const { h } = await routed();
    await goOffline(h);
    const result = await h.call('get_user', { id: '1' });
    expect(errorOf(result)).toMatchObject({ code: 'device_offline' });
    // The remediation names the device side without a command that does not exist yet.
    expect(errorOf(result).remediation).toContain('AgentKit device runner');
    expect(JSON.stringify(result)).not.toContain('ak mcp gateway device');
    expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 0 });
    const jobs = await h.db.prepare('SELECT COUNT(*) AS n FROM api_device_jobs').first<{ n: number }>();
    expect(jobs?.n).toBe(0);
  });

  it('frees the idempotency key of a call no device was given', async () => {
    const { h, device } = await routed();
    const rule = { level: 'connection', target: h.connectionId, action: 'invoke', effect: 'allow' };
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);
    const create = () => h.call('create_item', { body: { label: 'x' } }, { idempotencyKey: 'item-1' });
    await goOffline(h);
    expect(errorOf(await create())).toMatchObject({ code: 'device_offline' });
    await device.poll();
    const again = create();
    const polled = await device.poll(2000);
    expect(polled.jobs).toHaveLength(1);
    // Claimed and never confirmed: still nothing sent, so the key is free once more.
    expect(errorOf(await again)).toMatchObject({ outcome: 'not_sent' });
    expect((await h.db.prepare('SELECT * FROM call_keys').all()).results).toEqual([]);
  });

  it('ends a grant nobody claims as not sent, and a device returning later cannot take it', async () => {
    const { h, device } = await routed();
    const result = await h.call('get_user', { id: 'x' });
    expect(errorOf(result)).toMatchObject({ code: 'device_offline', outcome: 'not_sent' });
    const late = await device.poll(0);
    expect(late.jobs).toHaveLength(0);
    expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 0 });
    const row = await h.db.prepare('SELECT status, reason FROM api_device_jobs').first();
    expect(row).toMatchObject({ status: 'expired', reason: 'not_claimed' });
  });

  it('ends a claimed grant the device never confirms as not sent', async () => {
    const { h, device } = await routed();
    const pending = h.call('get_user', { id: '2' });
    const polled = await device.poll(2000);
    expect(polled.jobs).toHaveLength(1);
    // The device disconnects after claiming: no start, no result.
    const result = await pending;
    expect(errorOf(result)).toMatchObject({ code: 'device_offline', outcome: 'not_sent' });
    const job = polled.jobs[0] as { jobId: string };
    const start = await device.call('POST', `/devices/${device.id}/jobs/${job.jobId}/start`, {});
    expect(start.status).toBe(409);
    expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 0 });
  });

  it('ends a queued or claimed grant when the owner of its caller stops every agent', async () => {
    const { h, device } = await routed();
    const pending = h.call('get_user', { id: 'stop' });
    const polled = await device.poll(2000);
    expect((await h.api('POST', '/permissions/stop', h.manager, {})).status).toBe(200);
    expect(errorOf(await pending)).toMatchObject({ code: 'stopped_by_owner', outcome: 'not_sent' });
    const { jobId } = polled.jobs[0] as { jobId: string };
    expect((await device.call('POST', `/devices/${device.id}/jobs/${jobId}/start`, {})).status).toBe(409);
    expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 0 });
  });

  it('starts no grant that was queued just as the owner stopped every agent', async () => {
    const { h, device } = await routed();
    const pending = h.call('get_user', { id: 'race' });
    const polled = await device.poll(2000);
    await h.db.prepare("INSERT INTO owner_stops (owner, stopped_at) VALUES ('user-1', 1)").run();
    const { jobId } = polled.jobs[0] as { jobId: string };
    expect((await device.call('POST', `/devices/${device.id}/jobs/${jobId}/start`, {})).status).toBe(409);
    expect(errorOf(await pending)).toMatchObject({ outcome: 'not_sent' });
    expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 0 });
  });

  it('turns a started grant the device never answers into an unknown outcome', async () => {
    const { h, device } = await routed();
    const pending = h.call('quick_user', { id: '3' });
    const polled = await device.poll(2000);
    const job = polled.jobs[0] as { jobId: string };
    expect((await device.call('POST', `/devices/${device.id}/jobs/${job.jobId}/start`, {})).status).toBe(200);
    const result = await pending;
    expect(errorOf(result)).toMatchObject({ code: 'timeout', outcome: 'unknown' });
    const late = await device.call('POST', `/devices/${device.id}/jobs/${job.jobId}/result`, {
      result: { outcome: 'sent', status: 200, headers: {}, contentType: 'application/json', body: null },
    });
    expect(late.status).toBe(409);
  }, 15_000);

  it('refuses a device-routed connection when the device route is turned off, sending nothing', async () => {
    h = await setupDevice({ vars: { API_VAULT_ENABLED: 'true' } });
    // A route left from when the flag was on.
    await h.db
      .prepare(
        `INSERT INTO api_connection_routes (owner, connection_id, runtime, device_id, secret_scope, workspace_id, vault_id, environments, updated_at)
         VALUES ('user-1', ?, 'device', 'dev_x', 'personal', NULL, NULL, '{}', 1)`,
      )
      .bind(h.connectionId)
      .run();
    const result = await h.call('get_user', { id: '1' });
    expect(errorOf(result)).toMatchObject({ code: 'device_route_disabled' });
    expect(h.counts.gatewaySends).toBe(0);
    expect((await h.api('GET', '/api-devices', h.manager)).status).toBe(404);
    const runtime = await h.fetchApp('https://gw.test/api/v1/api-vault-device/keys', {
      headers: { authorization: `Bearer ${h.deviceToken}` },
    });
    expect(runtime.status).toBe(404);
  });
});

describe('API Vault device route: device identity', () => {
  it('serves a grant only to the device it names', async () => {
    const { h, device } = await routed();
    const other = await h.enrollDevice({ name: 'desktop' });
    const pending = h.call('get_user', { id: '4' });
    // The other device of the same owner never sees the grant.
    expect((await other.poll(300)).jobs).toHaveLength(0);
    const polled = await device.poll(2000);
    expect(polled.jobs).toHaveLength(1);
    // Handed to the wrong device anyway, it is refused there before any secret is read.
    const job = polled.jobs[0] as { jobId: string; grant: string; body: string | null };
    expect(await other.processJob(job)).toMatchObject({ action: 'refused', reason: 'wrong_device' });
    // The right device's id signed with the other device's key is refused by the gateway.
    const forged = await device.call('POST', `/devices/${device.id}/poll`, {}, { key: other.key });
    expect(forged.status).toBe(401);
    expect(forged.json.error).toBe('device_key_unknown');
    await pending;
    expect(h.counts.deviceSends).toBe(0);
  });

  it("refuses another person's token on this device, and a token without the device scope", async () => {
    const { h, device } = await routed();
    const stranger = h.makeDevice({ token: await h.token('api-vault:device', 'user-2', 'ak-cli') });
    const poll = await stranger.call(
      'POST',
      `/devices/${device.id}/poll`,
      {},
      { key: device.key, deviceId: device.id },
    );
    expect(poll.status).toBe(404);
    const noScope = h.makeDevice({ token: await h.token('mcp:invoke', 'user-1', 'ak-cli') });
    expect((await noScope.call('GET', '/keys')).status).toBe(403);
  });

  it('requires a person on another client to approve an enrollment with its exact code', async () => {
    h = await setupDevice();
    const device = h.makeDevice();
    const enrolled = await device.enroll();
    expect((await device.poll(0)).status).toBe(409);
    const fromDeviceClient = await h.api(
      'POST',
      `/api-devices/${device.id}/decision`,
      await h.token('mcp:manage', 'user-1', 'ak-cli'),
      {
        approve: true,
        keyId: enrolled.enrollmentCode,
      },
    );
    expect(fromDeviceClient.json.error).toBe('self_approval');
    const deviceScoped = await h.api(
      'POST',
      `/api-devices/${device.id}/decision`,
      await h.token('mcp:manage api-vault:device', 'user-1', 'console'),
      {
        approve: true,
        keyId: enrolled.enrollmentCode,
      },
    );
    expect(deviceScoped.json.error).toBe('separation_of_duties');
    const wrongCode = await h.api('POST', `/api-devices/${device.id}/decision`, h.manager, {
      approve: true,
      keyId: 'A'.repeat(43),
    });
    expect(wrongCode.json.error).toBe('key_mismatch');
    const approved = await h.api('POST', `/api-devices/${device.id}/decision`, h.manager, {
      approve: true,
      keyId: enrolled.enrollmentCode,
    });
    expect(approved.json.device.status).toBe('active');
    expect((await device.poll(0)).status).toBe(200);
  });
});

describe('API Vault device route: grants are single use and bound', () => {
  it('refuses a replayed grant, a replayed proof and a second answer', async () => {
    const { h, device } = await routed();
    const pending = h.call('get_user', { id: '5' });
    const polled = await device.poll(2000);
    const job = polled.jobs[0] as { jobId: string; grant: string; body: string | null };
    expect(await device.processJob(job)).toMatchObject({ action: 'sent', resultStatus: 200 });
    expect((await pending).isError).toBeFalsy();
    // The same grant again: the device remembers it, and the gateway would not start it anyway.
    expect(await device.processJob(job)).toMatchObject({ action: 'refused', reason: 'replayed' });
    const fresh = h.makeDevice();
    expect((await device.call('POST', `/devices/${device.id}/jobs/${job.jobId}/start`, {})).status).toBe(409);
    expect(fresh.seen.size).toBe(0);
    // One proof, used twice.
    const nonce = 'n'.repeat(22);
    const ts = Date.now();
    expect((await device.call('POST', `/devices/${device.id}/poll?waitMs=0`, {}, { nonce, ts })).status).toBe(200);
    const replay = await device.call('POST', `/devices/${device.id}/poll?waitMs=0`, {}, { nonce, ts });
    expect(replay.json.error).toBe('device_proof_replayed');
    expect(h.counts.deviceSends).toBe(1);
  });

  it('refuses a grant altered to another operation, destination or capability, and one for a path outside its template', async () => {
    const seed = randomSeed();
    const { h, device } = await routed(deviceEnv({ API_VAULT_DEVICE_GRANT_KEY: seed }));
    const pending = h.call('get_user', { id: '6' });
    const polled = await device.poll(2000);
    const job = polled.jobs[0] as { jobId: string; grant: string; body: string | null };
    const [payload = ''] = job.grant.split('.');
    const grant = JSON.parse(new TextDecoder().decode(unb64url(payload)));
    // Edited without the key: the signature no longer verifies.
    const edited = { ...grant, operation: 'create_item' };
    const tampered = `${b64url(new TextEncoder().encode(canonicalJson(edited)))}.${job.grant.split('.')[1]}`;
    expect(await device.processJob({ ...job, grant: tampered })).toMatchObject({ reason: 'bad_signature' });
    // Signed by the real key (as a compromised queue could not, but a buggy gateway might): the
    // device's own checks still refuse what the grant does not allow.
    const key = await signingKeyFromSeed(fromB64url(seed));
    const resign = (changed: Record<string, unknown>) => signGrant(key, { ...grant, ...changed });
    const evil = await resign({ request: { ...grant.request, url: `https://${EVIL_HOST}/v1/users/6` } });
    expect(await device.processJob({ ...job, grant: evil })).toMatchObject({ reason: 'destination_mismatch' });
    const traversal = await resign({ request: { ...grant.request, url: 'https://api.rest.test/v1/admin/keys' } });
    expect(await device.processJob({ ...job, grant: traversal })).toMatchObject({ reason: 'destination_mismatch' });
    const shell = await resign({ cap: 'shell.exec' });
    expect(await device.processJob({ ...job, grant: shell })).toMatchObject({ reason: 'wrong_type' });
    const body = await resign({ request: { ...grant.request, bodySha256: 'x' } });
    expect(await device.processJob({ ...job, grant: body })).toMatchObject({ reason: 'request_mismatch' });
    const otherOwner = await resign({ owner: 'user-2' });
    expect(await device.processJob({ ...job, grant: otherOwner })).toMatchObject({ reason: 'wrong_owner' });
    const expired = await resign({ exp: Date.now() - 1 });
    expect(await device.processJob({ ...job, grant: expired })).toMatchObject({ reason: 'expired' });
    // Each refusal reached the gateway as "not sent"; the device sent nothing anywhere.
    expect(errorOf(await pending)).toMatchObject({ code: 'device_refused', outcome: 'not_sent' });
    expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 0 });
    expect(h.rest.requests).toHaveLength(0);
  });
});

describe('API Vault device route: key rotation and revocation', () => {
  it('refuses the old key after a rotation and works with the new one', async () => {
    const { h, device } = await routed();
    const rotated = await device.rotate();
    expect(rotated.status).toBe(200);
    const old = await device.call('POST', `/devices/${device.id}/poll?waitMs=0`, {}, { key: rotated.previous });
    expect(old.json.error).toBe('device_key_unknown');
    const { result } = await withDevice(h.call('get_user', { id: '7' }), device);
    expect(result.structuredContent).toMatchObject({ status: 200 });
    expect((await auditRows(h, 'gateway.api_vault.device.rotate')).at(-1)?.detail).toMatchObject({
      keyId: rotated.next.keyId,
      previousKeyId: rotated.previous.keyId,
    });
  });

  it('ends a grant issued to the old key as not sent when the key rotates before it is used', async () => {
    const { h, device } = await routed();
    const pending = h.call('get_user', { id: '8' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await device.rotate()).status).toBe(200);
    expect(errorOf(await pending)).toMatchObject({ code: 'device_key_rotated', outcome: 'not_sent' });
    expect((await device.poll(0)).jobs).toHaveLength(0);
    expect(h.counts.deviceSends).toBe(0);
  });

  it('a rotation must be signed by the new key', async () => {
    const { device } = await routed();
    const answer = await device.call('POST', `/devices/${device.id}/key`, {
      publicKey: b64url(crypto.getRandomValues(new Uint8Array(32))),
      newKeySignature: 'A'.repeat(86),
    });
    expect(answer.json.error).toBe('invalid_key_proof');
  });

  it('a revocation before the device starts ends the grant unsent; after it starts the outcome is unknown', async () => {
    const { h, device } = await routed();
    const before = h.call('get_user', { id: '9' });
    await device.poll(2000);
    expect((await h.api('POST', `/api-devices/${device.id}/revoke`, h.manager)).json.endedUnsent).toBe(1);
    expect(errorOf(await before)).toMatchObject({ code: 'device_revoked', outcome: 'not_sent' });
    expect((await device.poll(0)).status).toBe(403);
    expect(h.counts.deviceSends).toBe(0);

    // A second device, revoked while it is sending.
    const second = await h.enrollDevice({
      afterStart: async () => {
        await h?.api('POST', `/api-devices/${second.id}/revoke`, h.manager);
      },
    });
    expect((await h.personalRoute(second.id)).status).toBe(200);
    await h.approveAll(h.connectionId);
    const during = h.call('get_user', { id: 'mid' });
    const outcome = await second.pollOnce(2000);
    const result = await during;
    expect(outcome).toMatchObject({ action: 'sent', resultStatus: 403 });
    expect(errorOf(result)).toMatchObject({ outcome: 'unknown' });
  });
});

describe('API Vault device route: one route per connection', () => {
  it('switching back to the cloud needs a fresh review, and the cloud never uses the device secret', async () => {
    const { h, device } = await routed();
    const toCloud = await h.route({ runtime: 'cloud' });
    expect(toCloud.json.route).toEqual({ runtime: 'cloud' });
    const quarantined = await h.call('get_user', { id: '1' });
    expect(quarantined.isError).toBe(true);
    await h.approveAll(h.connectionId);
    // The cloud credential is `none`: the cloud sends without any secret, never the device's.
    const cloud = await h.call('get_user', { id: '1' });
    expect(errorOf(cloud)).toMatchObject({ code: 'auth_required' });
    expect(h.rest.requests.at(-1)?.headers.authorization).toBeUndefined();
    // Back to the device: the earlier approvals are not reused.
    expect((await h.personalRoute(device.id)).status).toBe(200);
    const again = await h.call('get_user', { id: '1' });
    expect(again.isError).toBe(true);
    expect(h.counts.deviceSends).toBe(0);
  });
});

describe('API Vault device route: batches', () => {
  it('refuses a device-routed item inside api_call_batch before anything is queued or sent', async () => {
    const { h } = await routed();
    const answer = (await h.agent.callTool({
      name: 'api_call_batch',
      arguments: { calls: [{ server: 'billing', tool: 'get_user', arguments: { id: '1' } }] },
    })) as { structuredContent?: { items: { status: string; error?: { code: string } }[] } };
    expect(answer.structuredContent?.items[0]).toMatchObject({
      status: 'error',
      error: { code: 'device_route_unsupported' },
    });
    expect(await h.db.prepare('SELECT COUNT(*) AS n FROM api_device_jobs').first()).toEqual({ n: 0 });
    expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 0 });
  });
});

describe('API Vault device route: Workers Free query budget', () => {
  it('sends an approved call through the device, within the budget of the decision request', async () => {
    const { h, device } = await routed();
    const restoreTiming = setDeviceTimingForTests({ claimMs: 60_000, startMs: 60_000 });
    try {
      const held = h.payload(await h.call('create_item', { body: { label: 'one' } }));
      expect(held).toMatchObject({ status: 'approval_required' });
      h.queries.call = 0;
      const decided = h.side.run('call', () =>
        h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' }),
      );
      const { result } = await withDevice(decided, device);
      expect(result.json.approval).toMatchObject({ status: 'consumed', continuation: { status: 'success' } });
      expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 1 });
      // Each statement counts here, so this is above what a batch costs on D1. The wait for the device
      // reads its job a few times more or less, so the bound is not exact.
      expect(h.queries.call).toBeLessThan(50);
      const again = await h.call('create_item', { body: { label: 'one' } }, { approvalId: held.approvalId });
      expect(again.isError).toBeFalsy();
      expect(h.counts.deviceSends).toBe(1);
    } finally {
      restoreTiming();
    }
  });

  it('keeps a device call and each device request well under 50 D1 queries', async () => {
    const { h, device } = await routed();
    // The waiting call reads its job once per state it sees, and the poll claims once per read, so
    // the counts are pinned only when each step starts after the other side settled: the poll after
    // the call's first read (else the poll's first claim finds nothing), and the device's start after
    // the call read the claim (else one wake finds the call between reads and is lost). Long claim and
    // start windows keep the call's backoff from reading again on a timer while a loaded machine runs
    // the next step.
    const restoreTiming = setDeviceTimingForTests({ claimMs: 60_000, startMs: 60_000 });
    try {
      // Warm the caches a first call fills, then measure a second.
      await withDevice(h.call('get_user', { id: 'warm' }), device);
      h.queries.call = 0;
      h.queries.device = 0;
      const jobReads = () => h.statements.call.filter((sql) => sql.startsWith('SELECT id, owner, device_id')).length;
      const readsBefore = jobReads();
      const pending = h.call('get_user', { id: 'measured' });
      await until(() => jobReads() === readsBefore + 1);
      const polled = await device.poll(2000);
      const pollQueries = h.queries.device;
      await until(() => jobReads() === readsBefore + 2);
      const job = polled.jobs[0] as { jobId: string; grant: string; body: string | null };
      const before = h.queries.device;
      expect(await device.processJob(job)).toMatchObject({ action: 'sent' });
      const startAndResult = h.queries.device - before;
      expect((await pending).isError).toBeFalsy();
      const callQueries = h.queries.call;
      // An idle long poll spends at most its read cap plus the proof's statements.
      h.queries.device = 0;
      await device.poll(400);
      const idlePoll = h.queries.device;
      // Pinned (ADR 0041 Measurements): a change that adds queries updates the ADR with these.
      // The call; a poll that hands out a job (device read, lease batch of 3, claim, lease release);
      // start and result together; an idle long poll (device read, lease batch, at most 10 claims).
      expect({ callQueries, pollQueries, startAndResult }).toEqual({
        callQueries: 23,
        pollQueries: 6,
        startAndResult: 12,
      });
      expect(idlePoll).toBeLessThanOrEqual(14);
    } finally {
      restoreTiming();
    }
  });
});

/** Resolve once `ready` holds, checking after each turn of the event loop. */
async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !ready(); i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(ready()).toBe(true);
}
