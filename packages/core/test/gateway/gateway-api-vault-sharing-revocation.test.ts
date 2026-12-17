import { afterEach, describe, expect, it, vi } from 'vitest';
import { CANARY, REST_BASE_URL } from '../upstream/fake-rest.js';
import { type Payload, payload } from './gateway-harness.js';
import { OPERATIONS, sharedWorkspace, sharingSetup } from './sharing-harness.js';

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
