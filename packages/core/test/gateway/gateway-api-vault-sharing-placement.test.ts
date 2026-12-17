import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Payload, payload } from './gateway-harness.js';
import { type SharingSetup, sharedWorkspace, sharingSetup } from './sharing-harness.js';

/**
 * A member's own credential for a shared collection (ADR 0039) travels only where the collection
 * declares one: an environment without a credential takes none, and a credential of another type or
 * other header names is refused when it is set as well as at every call.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

async function approveQuarantined(h: SharingSetup) {
  const items = (await h.api('GET', `/connections/${h.connectionId}/tools?limit=100`, h.ownerReview)).json
    .items as Payload[];
  for (const item of items.filter((entry) => entry.state === 'quarantined')) {
    await h.api('PATCH', `/connections/${h.connectionId}/tools/${item.name}`, h.ownerReview, {
      approve: true,
      fingerprint: item.fingerprint,
    });
  }
}

describe('API Vault sharing: member credential placement', () => {
  it('refuses a member credential for an environment whose credential is none, and sends no member header', async () => {
    const h = await sharingSetup({ credential: { type: 'none' } });
    const ws = await sharedWorkspace(h);
    const set = await ws.setCredential('alice', {
      type: 'headers',
      headers: { 'X-HTTP-Method-Override': 'DELETE', 'X-Tenant': 'other-tenant' },
    });
    expect(set.status).toBe(409);
    expect(set.json.error).toBe('credential_not_declared');
    await h.call('alice', 'whoami');
    expect(h.sent()).toHaveLength(1);
    expect(h.sent()[0]?.headers['x-http-method-override']).toBeUndefined();
    expect(h.sent()[0]?.headers['x-tenant']).toBeUndefined();
  });

  it('sends none in a none environment even when a member credential was stored earlier', async () => {
    const h = await sharingSetup();
    const ws = await sharedWorkspace(h);
    expect((await ws.setCredential('alice')).status).toBe(200);
    // The owner then drops their credential to none: the stored member credential has nowhere to go.
    const updated = await h.api('PATCH', `/connections/${h.connectionId}`, h.owner, { credential: { type: 'none' } });
    expect(updated.status).toBeLessThan(300);
    await approveQuarantined(h);
    await h.call('alice', 'whoami');
    expect(h.sent()).toHaveLength(1);
    expect(h.sent()[0]?.headers.authorization).toBeUndefined();
  });

  it('refuses a member credential whose header names differ from the collection, when it is set', async () => {
    const h = await sharingSetup();
    const ws = await sharedWorkspace(h);
    const set = await ws.setCredential('alice', {
      type: 'headers',
      headers: { Authorization: 'Bearer synthetic', 'X-Extra': 'y' },
    });
    expect(set.status).toBe(400);
    expect(set.json.error).toBe('credential_mismatch');
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('auth_required');
    expect(h.sent()).toHaveLength(0);
  });

  it('still refuses at call time a credential that stopped matching after the owner changed theirs', async () => {
    const h = await sharingSetup();
    const ws = await sharedWorkspace(h);
    expect((await ws.setCredential('alice')).status).toBe(200);
    const updated = await h.api('PATCH', `/connections/${h.connectionId}`, h.owner, {
      credential: { type: 'api_key', headers: { 'X-Service-Key': 'synthetic-key' } },
    });
    expect(updated.status).toBeLessThan(300);
    await approveQuarantined(h);
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('credential_mismatch');
    expect(h.sent()).toHaveLength(0);
  });
});
