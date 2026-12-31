import { describe, expect, it } from 'vitest';
import { createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { createGatewayHarness, type Payload } from './gateway-harness.js';

const spec = {
  openapi: '3.1.0',
  info: { title: 'Orders' },
  servers: [{ url: REST_BASE_URL }],
  components: { securitySchemes: { key: { type: 'http', scheme: 'bearer' } } },
  security: [{ key: [] }],
  paths: {
    '/items': {
      get: { operationId: 'listItems', responses: { '200': { description: 'OK' } } },
      post: { operationId: 'createItem', responses: { '200': { description: 'OK' } } },
    },
  },
};
const aud = 'http://127.0.0.1:8787/mcp';

describe('importing an API in chat and trying it there', () => {
  it('answers what to do next: the credential, a call to try and one link for the writes', async () => {
    const rest = createFakeRest();
    const h = await createGatewayHarness(
      {
        API_VAULT_ENABLED: 'true',
        UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true',
        MCP_RESOURCE_URL: aud,
        ALLOWED_HOSTS: 'gw.test',
        CONSOLE_ENABLED: 'true',
      },
      { resolver: async () => ['93.184.216.34'], transferFetch: async () => Response.json(spec) },
      { intercept: rest.handle },
    );
    const agent = await h.mcp(await h.token('mcp:discover mcp:invoke mcp:manage', 'user-1', 'chat', { aud }));
    const call = async (name: string, args: Payload) =>
      (await agent.callTool({ name, arguments: args })) as { structuredContent?: Payload; content: Payload[] };
    const source = { openapiUrl: 'https://docs.rest.test/openapi.json' };
    const preview = await call('api_import', { action: 'preview', ...source });
    const applied = (
      await call('api_import', {
        action: 'apply',
        ...source,
        digest: preview.structuredContent?.digest,
        name: 'orders',
      })
    ).structuredContent as Payload;
    const link = `http://127.0.0.1:8787/console/api-vault/${applied.connection.id}/enable`;
    const steps = applied.nextSteps as Payload;
    expect(steps).toMatchObject({
      ready: ['list_items'],
      waiting: 1,
      waitingOperations: ['create_item'],
      needsCredential: true,
    });
    expect(steps.enableUrl).toBe(`${link}/_waiting`);
    expect(steps.next).toContain('api_credential_request');
    expect(steps.next).toContain('"tool":"list_items"');

    const refused = await call('mcp_call_tool', { server: 'orders', tool: 'create_item', arguments: {} });
    expect(JSON.stringify(refused.content)).toContain(`${link}/create_item`);
    expect(rest.count()).toBe(0);

    // Changing the collection from this connection is refused, and the answer says what does work.
    const added = await call('api_operations', {
      action: 'create',
      collection: 'orders',
      definition: { name: 'ping', method: 'GET', path: '/ping', risk: 'read' },
    });
    expect(JSON.stringify(added.content)).toContain('another name');
    expect(JSON.stringify(added.content)).toContain(`/console/api-vault/${applied.connection.id}`);
  });
});
