import { afterEach, describe, expect, it, vi } from 'vitest';
import { CANARY, REST_BASE_URL } from '../upstream/fake-rest.js';
import { type Payload, payload } from './gateway-harness.js';
import { OPERATIONS, type SharingSetup, sharedWorkspace, sharingSetup } from './sharing-harness.js';

type SharedWorkspace = Awaited<ReturnType<typeof sharedWorkspace>>;

/**
 * Rights that end must end everywhere (ADR 0039): a share whose owner is no longer an admin of the
 * workspace stops working.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault sharing: the share owner must stay an admin', () => {
  it('stops listing and calling a share once its owner loses admin, and restores it with the role', async () => {
    const h = await sharingSetup();
    const ws = await sharedWorkspace(h);
    const frank = await h.manage('frank');
    const frankReview = await h.manage('frank', 'console-review');
    const created = await h.api('POST', '/connections', frank, {
      kind: 'rest',
      name: 'frankapi',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: OPERATIONS.filter((operation) => operation.name === 'whoami'),
    });
    expect(created.status).toBe(201);
    const connectionId = created.json.connection.id as string;
    const tools = (await h.api('GET', `/connections/${connectionId}/tools?limit=100`, frankReview)).json
      .items as Payload[];
    for (const tool of tools) {
      await h.api('PATCH', `/connections/${connectionId}/tools/${tool.name}`, frankReview, {
        approve: true,
        fingerprint: tool.fingerprint,
      });
    }
    await h.api('POST', `/api-workspaces/${ws.id}/members`, h.owner, { subject: 'frank', roles: ['admin'] });
    const shared = await h.api('POST', `/api-workspaces/${ws.id}/shares`, frank, { connectionId, name: 'frank' });
    expect(shared.status).toBe(201);
    // Frank lends his credential to every member, so alice needs none of her own.
    const lent = await h.api('POST', `/api-workspaces/${ws.id}/shares/${shared.json.share.id}/delegations`, frank, {
      environmentId: (
        (await h.api('GET', `/connections/${connectionId}/environments`, frank)).json.items as Payload[]
      )[0]?.id,
      expiresInSeconds: 600,
    });
    expect(lent.status).toBe(201);
    const listed = async () =>
      JSON.stringify(await (await h.agentOf('alice')).callTool({ name: 'mcp_list_servers', arguments: {} }));
    const setRoles = async (roles: string[]) =>
      (await h.api('PATCH', `/api-workspaces/${ws.id}/members/frank`, h.owner, { roles })).status;

    expect(await listed()).toContain('S_acme_frank');
    expect((await h.call('alice', 'whoami', {}, {}, 'S_acme_frank')).isError ?? false).toBe(false);
    expect(h.sent()).toHaveLength(1);

    expect(await setRoles(['viewer'])).toBe(200);
    expect(await listed()).not.toContain('S_acme_frank');
    expect(payload(await h.call('alice', 'whoami', {}, {}, 'S_acme_frank')).error.code).toBe('server_not_found');
    expect(h.sent()).toHaveLength(1);

    expect(await setRoles(['admin'])).toBe(200);
    expect(await listed()).toContain('S_acme_frank');
  });
});

describe('API Vault sharing: revocation during a paged call', () => {
  const cases: Array<{
    name: string;
    delegated: boolean;
    revoke: (h: SharingSetup, ws: SharedWorkspace, delegationId: string) => Promise<{ status: number }>;
  }> = [
    {
      name: 'the delegation it sends the owner credential under is revoked',
      delegated: true,
      revoke: (h, ws, delegationId) => h.api('POST', `${ws.base}/delegations/${delegationId}/revoke`, h.owner),
    },
    {
      name: 'the member is removed from the workspace',
      delegated: false,
      revoke: (h, ws) => h.api('DELETE', `/api-workspaces/${ws.id}/members/alice`, h.owner),
    },
    {
      name: 'the member loses the caller role',
      delegated: true,
      revoke: (h, ws) => h.api('PATCH', `/api-workspaces/${ws.id}/members/alice`, h.owner, { roles: ['viewer'] }),
    },
  ];
  for (const { name, delegated, revoke } of cases) {
    it(`stops before the next page when ${name} during the first`, async () => {
      let armed = false;
      let revoked = 0;
      const self: { h?: SharingSetup; ws?: SharedWorkspace; delegationId: string } = { delegationId: '' };
      const h = await sharingSetup({
        onRequest: async (url) => {
          if (!armed || url.pathname !== '/v1/paged/cursor' || !self.h || !self.ws) return;
          armed = false;
          revoked = (await revoke(self.h, self.ws, self.delegationId)).status;
        },
      });
      const ws = await sharedWorkspace(h);
      if (delegated) {
        const granted = await ws.delegate({ member: 'alice' });
        expect(granted.status).toBe(201);
        self.delegationId = granted.json.delegation.id as string;
      } else {
        expect((await ws.setCredential('alice')).status).toBe(200);
      }
      Object.assign(self, { h, ws });
      armed = true;
      const result = await h.call('alice', 'list_items', {}, { page: { follow: 3 } });
      expect(revoked).toBeLessThan(300);
      expect(result.structuredContent?.status).toBe(200);
      expect(result.structuredContent?.pagination).toMatchObject({ pages: 1, stop: 'revoked', more: false });
      expect(h.sent().filter((request) => request.path === '/v1/paged/cursor')).toHaveLength(1);
    });
  }

  it('follows every page while the delegation stays live', async () => {
    const h = await sharingSetup();
    const ws = await sharedWorkspace(h);
    expect((await ws.delegate({ member: 'alice' })).status).toBe(201);
    const result = await h.call('alice', 'list_items', {}, { page: { follow: 3 } });
    expect(result.structuredContent?.pagination).toMatchObject({ pages: 3, more: false });
    expect(h.sent()).toHaveLength(3);
  });
});

describe('API Vault sharing: deleted workspace slugs', () => {
  it('keeps a deleted workspace slug for its owner, so a shared name never points at another owner', async () => {
    const h = await sharingSetup();
    const ws = await sharedWorkspace(h);
    expect((await h.api('DELETE', `/api-workspaces/${ws.id}`, h.owner)).status).toBe(204);
    const zed = await h.manage('zed');
    const taken = await h.api('POST', '/api-workspaces', zed, { slug: 'acme', name: 'Not Acme' });
    expect(taken.status).toBe(409);
    expect(taken.json.error).toBe('name_taken');
    expect((await h.api('GET', '/api-workspaces', zed)).json.items).toEqual([]);
    const again = await h.api('POST', '/api-workspaces', h.owner, { slug: 'acme', name: 'Acme again' });
    expect(again.status).toBe(201);
    // Deleting it a second time keeps the reservation with the same owner.
    expect((await h.api('DELETE', `/api-workspaces/${again.json.workspace.id}`, h.owner)).status).toBe(204);
    expect((await h.api('POST', '/api-workspaces', zed, { slug: 'acme', name: 'Not Acme' })).status).toBe(409);
  });
});
