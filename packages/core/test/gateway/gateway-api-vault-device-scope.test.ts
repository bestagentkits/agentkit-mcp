import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDeviceTimingForTests } from '../../src/apivault/device/device-model.js';
import { createReferenceDevice, type LocalVault } from '../apivault/reference-device.js';
import { CANARY, CANARY_ALT } from '../upstream/fake-rest.js';
import { errorOf, randomSeed } from './device-harness.js';
import { SHARING_ON, sharedWorkspace, sharingSetup } from './sharing-harness.js';

/**
 * Personal and organization secrets of the device route (ADR 0041 §7). A personal route resolves
 * the owner's own AK Vault entries and serves only the owner's own calls; an organization route
 * resolves only its shared vault and serves the members of the one workspace it names. The device
 * enforces the same split on its side: a personal grant never reads a shared vault, an organization
 * grant never reads personal entries.
 */

const VAULT_ID = 'vault_acme_0123456789';
let restore: () => void = () => undefined;
afterEach(() => {
  restore();
  vi.restoreAllMocks();
});

async function setup() {
  restore = setDeviceTimingForTests({
    claimMs: 900,
    startMs: 700,
    slackMs: 300,
    pollIntervalMs: 40,
    minPollIntervalMs: 40,
  });
  const h = await sharingSetup({
    env: { ...SHARING_ON, API_VAULT_DEVICE_ENABLED: 'true', API_VAULT_DEVICE_GRANT_KEY: randomSeed() },
    credential: { type: 'none' },
  });
  const ws = await sharedWorkspace(h);
  let sends = 0;
  const vault: LocalVault = {
    // A personal entry the API refuses, so a grant that wrongly read it would show as a 401.
    personal: new Map([
      ['billing/token', CANARY],
      ['billing/org-token', 'personal-value-the-api-refuses'],
    ]),
    shared: new Map([[VAULT_ID, new Map([['billing/org-token', CANARY]])]]),
    workspaceVaults: new Map([[ws.id, VAULT_ID]]),
  };
  const device = createReferenceDevice({
    fetchApp: h.fetchApp,
    token: await h.token('api-vault:device', 'owner-1', 'ak-cli'),
    vault,
    sendHttp: async (request) => {
      sends += 1;
      return (await h.rest.handle(request)) ?? new Response(null, { status: 502 });
    },
  });
  device.setOwner('owner-1');
  const enrolled = await device.enroll();
  const decided = await h.api('POST', `/api-devices/${device.id}/decision`, h.owner, {
    approve: true,
    keyId: enrolled.enrollmentCode,
  });
  expect(decided.status).toBe(200);
  await device.poll(0);
  const approveAll = async () => {
    const items = (await h.api('GET', `/connections/${h.connectionId}/tools?limit=100`, h.ownerReview)).json.items;
    for (const item of items.filter((entry: { state: string }) => entry.state === 'quarantined')) {
      await h.api('PATCH', `/connections/${h.connectionId}/tools/${item.name}`, h.ownerReview, {
        approve: true,
        fingerprint: item.fingerprint,
      });
    }
  };
  const route = async (body: Record<string, unknown>) => {
    const answer = await h.api('PUT', `/connections/${h.connectionId}/route`, h.owner, {
      runtime: 'device',
      deviceId: device.id,
      ...body,
    });
    await approveAll();
    return answer;
  };
  const ownCall = (tool: string, args: Record<string, unknown>) => h.call('owner-1', tool, args, {}, 'billing');
  return { h, ws, device, vault, route, ownCall, sends: () => sends };
}

describe('API Vault device route: personal and organization secrets', () => {
  it("a personal route serves the owner's own calls and refuses a workspace member's call", async () => {
    const { h, device, route, ownCall, sends } = await setup();
    const routed = await route({
      secretScope: 'personal',
      environments: { prod: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } } },
    });
    expect(routed.status).toBe(200);
    const own = ownCall('get_user', { id: '1' });
    expect(await device.pollOnce(2000)).toMatchObject({ action: 'sent' });
    expect((await own).structuredContent).toMatchObject({ status: 200 });
    // Alice, a caller in the workspace, can never make the owner's device resolve the owner's personal secret.
    const member = await h.call('alice', 'get_user', { id: '2' });
    expect(errorOf(member)).toMatchObject({ code: 'secret_scope_refused' });
    expect((await device.poll(0)).jobs).toHaveLength(0);
    expect(sends()).toBe(1);
  });

  it('an organization route resolves only its shared vault, for its own workspace', async () => {
    const { h, ws, device, route, sends } = await setup();
    const routed = await route({
      secretScope: 'organization',
      workspaceId: ws.id,
      vaultId: VAULT_ID,
      environments: { prod: { secretRef: 'akvault://billing/org-token', credential: { type: 'bearer' } } },
    });
    expect(routed.status).toBe(200);
    const member = h.call('alice', 'get_user', { id: '3' });
    expect(await device.pollOnce(2000)).toMatchObject({ action: 'sent', upstreamStatus: 200 });
    expect((await member).structuredContent).toMatchObject({ status: 200 });
    // The shared vault's value went upstream, never the personal entry of the same name.
    expect(h.rest.requests.at(-1)?.headers.authorization).toBe(`Bearer ${CANARY}`);
    // A share of the same collection in another workspace cannot use these organization secrets.
    await sharedWorkspace(h, {}, 'beta');
    const other = await h.call('alice', 'get_user', { id: '4' }, {}, 'S_beta_billing');
    expect(errorOf(other)).toMatchObject({ code: 'secret_scope_refused' });
    expect(sends()).toBe(1);
  });

  it('the device refuses an organization grant for a workspace it holds no vault for, and a personal grant never reads a shared vault', async () => {
    const { h, ws, device, vault, route, ownCall } = await setup();
    await route({
      secretScope: 'organization',
      workspaceId: ws.id,
      vaultId: VAULT_ID,
      environments: { prod: { secretRef: 'akvault://billing/org-token', credential: { type: 'bearer' } } },
    });
    vault.workspaceVaults.clear();
    const unmapped = ownCall('get_user', { id: '5' });
    expect(await device.pollOnce(2000)).toMatchObject({ action: 'refused', reason: 'secret_unavailable' });
    expect(errorOf(await unmapped)).toMatchObject({ code: 'device_refused', outcome: 'not_sent' });

    await route({
      secretScope: 'personal',
      environments: { prod: { secretRef: 'akvault://billing/only-shared', credential: { type: 'bearer' } } },
    });
    vault.shared.get(VAULT_ID)?.set('billing/only-shared', CANARY_ALT);
    const personal = ownCall('get_user', { id: '6' });
    expect(await device.pollOnce(2000)).toMatchObject({ action: 'refused', reason: 'secret_unavailable' });
    expect(errorOf(await personal)).toMatchObject({ code: 'device_refused' });
    expect(h.rest.requests).toHaveLength(0);
  });

  it('validates the route against the workspace, the vault and the scope', async () => {
    const { h, ws, route } = await setup();
    const prod = { prod: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } } };
    const noVault = await route({ secretScope: 'organization', workspaceId: ws.id, environments: prod });
    expect(noVault.json.error).toBe('invalid_route');
    const personalWithVault = await route({ secretScope: 'personal', vaultId: VAULT_ID, environments: prod });
    expect(personalWithVault.json.error).toBe('invalid_route');
    const notAdmin = await h.api('POST', '/api-workspaces', await h.manage('zed'), { slug: 'zeds', name: 'Z' });
    const foreign = await route({
      secretScope: 'organization',
      workspaceId: notAdmin.json.workspace.id,
      vaultId: VAULT_ID,
      environments: prod,
    });
    expect(foreign.json.error).toBe('not_found');
    const unknownEnvironment = await route({
      secretScope: 'personal',
      environments: { staging: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } } },
    });
    expect(unknownEnvironment.json.error).toBe('environment_not_found');
  });

  it('stops an organization route once its owner no longer administers the workspace, before anything is queued', async () => {
    const { h, ws, route, ownCall, sends } = await setup();
    const routed = await route({
      secretScope: 'organization',
      workspaceId: ws.id,
      vaultId: VAULT_ID,
      environments: { prod: { secretRef: 'akvault://billing/org-token', credential: { type: 'bearer' } } },
    });
    expect(routed.status).toBe(200);
    // The owner leaves the workspace after setting the route: the route row is unchanged.
    await h.db
      .prepare("DELETE FROM api_workspace_members WHERE workspace_id = ? AND subject = 'owner-1'")
      .bind(ws.id)
      .run();
    const own = await ownCall('get_user', { id: '7' });
    expect(errorOf(own)).toMatchObject({ code: 'secret_scope_refused' });
    // A member's call is refused too (the share no longer resolves once its owner left, or the scope refuses).
    expect((await h.call('alice', 'get_user', { id: '8' })).isError).toBe(true);
    const jobs = await h.db.prepare('SELECT COUNT(*) AS n FROM api_device_jobs').first<{ n: number }>();
    expect(jobs?.n).toBe(0);
    expect(sends()).toBe(0);
  });
});
