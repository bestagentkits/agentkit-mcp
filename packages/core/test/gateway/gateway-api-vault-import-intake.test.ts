import { describe, expect, it } from 'vitest';
import { REST_BASE_URL } from '../upstream/fake-rest.js';
import { createGatewayHarness } from './gateway-harness.js';

const create = '/connections/rest-import/apply';
const spec = {
  openapi: '3.1.0',
  info: { title: 'Orders' },
  servers: [{ url: REST_BASE_URL, description: 'prod' }],
  paths: {
    '/orders': {
      get: { operationId: 'listOrders', responses: { '200': { description: 'OK' } } },
      post: { operationId: 'createOrder', responses: { '200': { description: 'OK' } } },
    },
  },
};
const aud = 'http://127.0.0.1:8787/mcp';

async function setup() {
  const h = await createGatewayHarness(
    {
      API_VAULT_ENABLED: 'true',
      UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true',
      MCP_RESOURCE_URL: aud,
      ALLOWED_HOSTS: 'gw.test',
    },
    { resolver: async () => ['93.184.216.34'], transferFetch: async () => Response.json(spec) },
  );
  return { ...h, mixed: await h.token('mcp:manage mcp:invoke', 'user-1', 'agent', { aud }) };
}

describe('API Vault import from a token that can also invoke', () => {
  it('previews and creates a new collection whose reads run and whose writes wait for approval', async () => {
    const h = await setup();
    const source = { openapiUrl: 'https://docs.rest.test/openapi.json' };
    const reviewed = await h.api('POST', '/connections/rest-import/preview', h.mixed, source);
    expect(reviewed.status).toBe(200);
    const made = await h.api('POST', create, h.mixed, { ...source, digest: reviewed.json.digest, name: 'orders' });
    expect(made.status).toBe(201);
    const [connection] = (await h.api('GET', '/connections', h.mixed)).json.items as { id: string }[];
    const tools = (await h.api('GET', `/connections/${connection?.id}/tools`, h.mixed)).json.items as {
      name: string;
      state: string;
    }[];
    expect(tools.map((tool) => [tool.name, tool.state]).sort()).toEqual([
      ['create_order', 'quarantined'],
      ['list_orders', 'active'],
    ]);
  });

  it('refuses a second environment, which approval would open to the same operations', async () => {
    const h = await setup();
    const document = JSON.stringify({
      ...spec,
      servers: [...spec.servers, { url: 'https://other.test', description: 'eu' }],
    });
    const source = { format: 'openapi', document };
    const reviewed = await h.api('POST', '/connections/rest-import/preview', h.mixed, source);
    const body = { ...source, digest: reviewed.json.digest, name: 'orders' };
    expect((await h.api('POST', create, h.mixed, body)).json.error).toBe('separation_of_duties');
    const one = await h.api('POST', create, h.mixed, { ...body, include: { environments: ['prod'] } });
    expect(one.status).toBe(201);
  });

  it('refuses credentials and changes to an existing collection', async () => {
    const h = await setup();
    const source = { format: 'openapi', document: JSON.stringify(spec) };
    const reviewed = await h.api('POST', '/connections/rest-import/preview', h.mixed, source);
    const body = { ...source, digest: reviewed.json.digest, name: 'orders' };
    const withSecret = await h.api('POST', create, h.mixed, {
      ...body,
      credentials: { prod: { type: 'bearer', token: 'x' } },
    });
    expect(withSecret.json.error).toBe('separation_of_duties');
    const merge = await h.api('POST', '/connections/c1/import/apply', h.mixed, body);
    expect(merge.json.error).toBe('separation_of_duties');
  });
});

describe('bulk approval of a collection', () => {
  it('approves the reviewed fingerprints and lists the stale one', async () => {
    const h = await setup();
    const source = { format: 'openapi', document: JSON.stringify(spec) };
    const reviewed = await h.api('POST', '/connections/rest-import/preview', h.mixed, source);
    await h.api('POST', create, h.mixed, { ...source, digest: reviewed.json.digest, name: 'orders' });
    const person = await h.token('mcp:manage', 'user-1', 'console', { aud });
    const [connection] = (await h.api('GET', '/connections', person)).json.items as { id: string }[];
    const base = `/connections/${connection?.id}/tools`;
    const [tool] = (
      (await h.api('GET', base, person)).json.items as { name: string; fingerprint: string; state: string }[]
    ).filter((item) => item.state === 'quarantined');
    const pick = { name: tool?.name, fingerprint: tool?.fingerprint };
    const approve = (token: string, tools: unknown, enabled = true) =>
      h.api('POST', `${base}/bulk`, token, { enabled, tools });
    expect((await approve(h.mixed, [pick])).json.error).toBe('separation_of_duties');
    // Without the in-process runner the request has a Worker Free budget: the rest comes back.
    const many = ['a', 'b', 'c', 'd'].map((name) => ({ name }));
    expect((await approve(person, many, false)).json.deferred).toEqual(['d']);
    const stale = await approve(person, [{ ...pick, fingerprint: 'sha256:old' }]);
    expect(stale.json.failed).toEqual([{ name: tool?.name, error: 'fingerprint_mismatch' }]);
    expect((await approve(person, [pick])).json.changed).toEqual([tool?.name]);
    expect((await approve(person, [{ name: tool?.name }], false)).json.changed).toEqual([tool?.name]);
    const listed = (await h.api('GET', base, person)).json.items as { name: string; enabled: boolean; state: string }[];
    const after = listed.find((item) => item.name === tool?.name);
    expect(after).toMatchObject({ enabled: false, state: 'active' });
  });
});
