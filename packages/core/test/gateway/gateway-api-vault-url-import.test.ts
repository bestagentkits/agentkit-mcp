import { describe, expect, it } from 'vitest';
import { IMPORT_LIMITS } from '../../src/apivault/import/types.js';
import { bodyFieldsAllowed, consoleChange } from '../../src/console/routes.js';
import { CANARY, REST_BASE_URL } from '../upstream/fake-rest.js';
import { countRows, createGatewayHarness } from './gateway-harness.js';

const source = { openapiUrl: 'https://docs.rest.test/openapi.json' };
const preview = '/connections/rest-import/preview';
const create = '/connections/rest-import/apply';

function spec(path = '/orders') {
  return {
    openapi: '3.1.0',
    info: { title: 'Orders' },
    servers: [{ url: REST_BASE_URL, description: 'prod' }],
    paths: { [path]: { get: { operationId: 'listOrders', responses: { '200': { description: 'OK' } } } } },
  };
}

async function setup() {
  const requests: Request[] = [];
  let reply = () => Response.json(spec());
  let address = '93.184.216.34';
  const aud = 'http://127.0.0.1:8787/mcp';
  const h = await createGatewayHarness(
    {
      API_VAULT_ENABLED: 'true',
      UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true',
      MCP_RESOURCE_URL: aud,
      ALLOWED_HOSTS: 'gw.test',
    },
    {
      resolver: async () => [address],
      transferFetch: async (input, init) => {
        requests.push(new Request(input, init));
        return reply();
      },
    },
  );
  const manager = await h.token('mcp:manage', 'user-1', 'console', { aud });
  return {
    ...h,
    manager,
    requests,
    aud,
    respond: (next: () => Response) => {
      reply = next;
    },
    resolve: (next: string) => {
      address = next;
    },
    versions: () => countRows(h, 'SELECT COUNT(*) AS n FROM api_collection_versions'),
  };
}

describe('API Vault OpenAPI URL imports', () => {
  it('admits URL selection through the console without granting inline credential writes or operation removals', () => {
    for (const path of ['/rest-import', '/c1/import']) {
      const root = `/api/v1/connections${path}`;
      const shared = { ...source, environment: { baseUrl: REST_BASE_URL } };
      const fields = consoleChange('POST', `${root}/preview`)?.fields;
      expect(bodyFieldsAllowed(JSON.stringify(shared), fields)).toBe(true);
      expect(bodyFieldsAllowed(JSON.stringify({ ...shared, credentials: {} }), fields)).toBe(false);
      const applyFields = consoleChange('POST', `${root}/apply`)?.fields;
      const body = {
        ...shared,
        digest: 'a'.repeat(64),
        include: { operations: ['list_orders'] },
        ...(path === '/rest-import' ? { name: 'orders' } : { conflicts: { operations: {} } }),
      };
      expect(bodyFieldsAllowed(JSON.stringify(body), applyFields)).toBe(true);
      expect(bodyFieldsAllowed(JSON.stringify({ ...body, credentials: {} }), applyFields)).toBe(false);
      expect(bodyFieldsAllowed(JSON.stringify({ ...body, remove: [] }), applyFields)).toBe(false);
    }
  });

  it('fetches without credentials and checks the reviewed definitions again before creating or merging', async () => {
    const h = await setup();
    const reviewed = await h.api('POST', preview, h.manager, source);
    expect(reviewed.status).toBe(200);
    expect(reviewed.json.operations).toMatchObject([{ path: '/orders' }]);
    const body = { ...source, digest: reviewed.json.digest, name: 'orders' };
    const dry = await h.api('POST', `${create}?dryRun=true`, h.manager, body);
    expect(dry.json.dryRun).toBe(true);
    h.respond(() => Response.json(spec('/changed')));
    const stale = await h.api('POST', create, h.manager, body);
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('import_stale');
    expect(await h.versions()).toBe(0);

    h.respond(() => Response.json(spec()));
    const created = await h.api('POST', create, h.manager, body);
    expect(created.status).toBe(201);
    const path = `/connections/${created.json.connection.id}/import`;
    h.respond(() => Response.json(spec('/new')));
    const update = await h.api('POST', `${path}/preview`, h.manager, source);
    expect(update.status).toBe(200);
    const applied = await h.api('POST', `${path}/apply`, h.manager, {
      ...source,
      digest: update.json.digest,
      conflicts: { operations: { list_orders: { strategy: 'replace' } } },
    });
    expect(applied.json.applied.replaced).toEqual(['list_orders']);
    expect(await h.versions()).toBe(2);
    expect(h.requests).toHaveLength(6);
    for (const request of h.requests) {
      expect(request.url).toBe(source.openapiUrl);
      expect(request.method).toBe('GET');
      expect(request.headers.has('authorization')).toBe(false);
      expect(request.headers.has('cookie')).toBe(false);
    }
  });

  it('rejects ambiguous sources, credentials, private answers and scope failures before a document is requested', async () => {
    const h = await setup();
    const invoker = await h.token('mcp:manage mcp:invoke', 'user-1', 'agent', { aud: h.aud });
    expect((await h.api('POST', preview, invoker, source)).status).toBe(403);
    for (const body of [
      { ...source, document: spec() },
      { ...source, format: 'curl' },
      { openapiUrl: 'http://docs.rest.test/openapi.json' },
      { openapiUrl: 'https://127.0.0.1/openapi.json' },
      { openapiUrl: `https://docs.rest.test/openapi.json?access_token=${CANARY}` },
    ]) {
      const result = await h.api('POST', preview, h.manager, body);
      expect(result.status).toBe(400);
      expect(JSON.stringify(result.json)).not.toContain(CANARY);
    }
    h.resolve('10.0.0.5');
    expect((await h.api('POST', preview, h.manager, source)).status).toBe(400);
    expect(h.requests).toHaveLength(0);
    expect(await h.versions()).toBe(0);
  });

  it('rechecks DNS on apply and never follows a redirect, accepts an oversized body or echoes an upstream failure', async () => {
    const h = await setup();
    const reviewed = await h.api('POST', preview, h.manager, source);
    h.resolve('169.254.169.254');
    const refused = await h.api('POST', create, h.manager, { ...source, digest: reviewed.json.digest, name: 'orders' });
    expect(refused.status).toBe(400);
    expect(h.requests).toHaveLength(1);
    h.resolve('93.184.216.34');
    h.respond(() => Response.redirect('https://another.test/openapi.json'));
    expect((await h.api('POST', preview, h.manager, source)).status).toBe(400);
    expect(h.requests).toHaveLength(2);
    h.respond(() => new Response(CANARY, { status: 403 }));
    const failure = await h.api('POST', preview, h.manager, source);
    expect(JSON.stringify(failure.json)).not.toContain(CANARY);
    expect(failure.status).toBe(400);
    h.respond(() => new Response('x'.repeat(IMPORT_LIMITS.maxDocumentBytes + 1)));
    expect((await h.api('POST', preview, h.manager, source)).status).toBe(413);
    h.respond(() => Response.json({ item: [] }));
    expect((await h.api('POST', preview, h.manager, source)).status).toBe(400);
    expect(await h.versions()).toBe(0);
  });
});
