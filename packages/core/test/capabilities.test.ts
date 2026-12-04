import { describe, expect, it } from 'vitest';
import {
  CapabilitiesDocument,
  describeCapabilities,
  GATEWAY_META_TOOLS,
  SKILLS_EXTENSION_ID,
} from '../src/capabilities.js';
import { parseConfig } from '../src/config.js';
import { createGatewayModule } from '../src/modules/gateway/index.js';
import { openNodeSqlite } from '../src/store/node-sqlite.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../src/tools/diagnostics-tools.js';
import { KEYRING } from './gateway/gateway-harness.js';
import { connectClient, createTestApp, ISSUER, RESOURCE } from './helpers.js';

const URL_CAPABILITIES = 'https://gw.test/api/v1/capabilities';
const COLLECTOR_KEY = 'synthetic-collector-secret-1234';

const brokenDb = {
  prepare: () => {
    throw new Error('database unreachable');
  },
  batch: async () => {
    throw new Error('database unreachable');
  },
} as never;

async function capabilitiesOf(built: Awaited<ReturnType<typeof createTestApp>>) {
  const res = await built.fetchApp(URL_CAPABILITIES);
  expect(res.status).toBe(200);
  const body = await res.json();
  return { res, body, parsed: CapabilitiesDocument.strict().parse(body) };
}

describe('capability registry', () => {
  it('is public: answers without a token even when AUTH_MODE is required', async () => {
    const built = await createTestApp();
    const { res, parsed } = await capabilitiesOf(built);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(parsed.auth).toEqual({
      mode: 'required',
      resource: RESOURCE,
      authorizationServers: [ISSUER],
      protectedResourceMetadata: 'https://gw.test/.well-known/oauth-protected-resource/mcp',
      scopesSupported: ['skills:read'],
    });
    expect(parsed.protocol).toEqual({
      versions: [...SUPPORTED_PROTOCOL_VERSIONS],
      transport: 'streamable-http',
      endpoint: RESOURCE,
      sessions: 'stateless',
    });
    expect(parsed.extensions).toEqual([
      {
        id: SKILLS_EXTENSION_ID,
        enabled: true,
        compatibilityTools: ['skills_search', 'skills_list_available', 'skills_read'],
      },
    ]);
  });

  it('describes a skills-only instance: no gateway tools, no upstream, telemetry off', async () => {
    const { parsed } = await capabilitiesOf(await createTestApp());
    expect(parsed.modules).toEqual([
      { id: 'skills', enabled: true, status: 'native Skills over MCP plus compatibility tools' },
      { id: 'gateway', enabled: false, status: 'not enabled on this instance' },
    ]);
    expect(parsed.tools.map((tool) => tool.name)).not.toContain('mcp_call_tool');
    expect(parsed.upstream).toBeNull();
    expect(parsed.telemetry).toEqual({ traces: false, protocol: null });
  });

  it('lists exactly the tools a caller holding every advertised scope sees over MCP', async () => {
    const built = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, UPSTREAM_REQUIRE_TOOL_APPROVAL: 'true' },
      { db: openNodeSqlite(), modules: [createGatewayModule()] },
    );
    const { parsed } = await capabilitiesOf(built);
    const metadata = await (await built.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(parsed.auth.scopesSupported).toEqual(metadata.scopes_supported);

    const token = await built.issuer.sign({ scope: parsed.auth.scopesSupported.join(' ') });
    const client = await connectClient(built.fetchApp, token);
    const served = (await client.listTools()).tools.map((tool) => tool.name).sort();
    await client.close();
    expect(parsed.tools.map((tool) => tool.name).sort()).toEqual(served);
    for (const { name, scope } of GATEWAY_META_TOOLS) expect(parsed.tools).toContainEqual({ name, scope });
    expect(parsed.upstream).toEqual({
      oauth: true,
      toolApprovalRequired: true,
      maxResultBytes: built.config.upstreamMaxResultBytes,
    });
  });

  it('hides gateway tools from a caller without their scope, matching the scope it names', async () => {
    const built = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
      { db: openNodeSqlite(), modules: [createGatewayModule()] },
    );
    const { parsed } = await capabilitiesOf(built);
    const token = await built.issuer.sign({ scope: 'skills:read mcp:discover' });
    const client = await connectClient(built.fetchApp, token);
    const served = (await client.listTools()).tools.map((tool) => tool.name).sort();
    await client.close();
    const expected = parsed.tools
      .filter((tool) => tool.scope === undefined || ['skills:read', 'mcp:discover'].includes(tool.scope))
      .map((tool) => tool.name)
      .sort();
    expect(served).toEqual(expected);
  });

  it('keeps answering while storage is down, and says the gateway is not running when unavailable', async () => {
    const down = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
      { db: brokenDb, modules: [createGatewayModule()] },
    );
    expect((await down.fetchApp('https://gw.test/api/v1/connections')).status).toBe(503);
    expect((await capabilitiesOf(down)).parsed.modules.find((m) => m.id === 'gateway')?.enabled).toBe(true);

    const unavailable = await createTestApp({ MODULES: 'gateway' }, { modules: [createGatewayModule()] });
    const { parsed } = await capabilitiesOf(unavailable);
    expect(parsed.modules.find((m) => m.id === 'gateway')).toEqual({
      id: 'gateway',
      enabled: false,
      status: 'unavailable: needs a database binding',
    });
    expect(parsed.upstream).toBeNull();
  });

  it('reports telemetry on without the collector endpoint, its headers or any key', async () => {
    const built = await createTestApp(
      {
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.test/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${COLLECTOR_KEY}`,
      },
      { db: openNodeSqlite(), modules: [createGatewayModule()], otlpFetch: async () => new Response(null) },
    );
    const res = await built.fetchApp(URL_CAPABILITIES);
    const text = await res.text();
    const parsed = CapabilitiesDocument.strict().parse(JSON.parse(text));
    expect(parsed.telemetry).toEqual({ traces: true, protocol: 'otlp/http-json' });
    expect(text).not.toContain('collector.example.test');
    expect(text).not.toContain(COLLECTOR_KEY);
    expect(text).not.toContain(JSON.parse(KEYRING).k1);
  });

  it('is a pure function of configuration and module state', () => {
    const config = parseConfig(
      { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, DEPLOY_ENV: 'test', APP_COMMIT: 'abc1234' },
      { version: '1.2.3' },
    );
    const inputs = { config, modules: [], scopes: ['skills:read'], protectedResourceMetadata: 'https://gw.test/m' };
    const document = describeCapabilities(inputs);
    expect(describeCapabilities(inputs)).toEqual(document);
    expect(document.server).toEqual({ name: 'agentkit-mcp', version: '1.2.3', environment: 'test', commit: 'abc1234' });
  });
});
