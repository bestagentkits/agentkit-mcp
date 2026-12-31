import { describe, expect, it } from 'vitest';
import { toB64url } from '../src/apivault/device/device-crypto.js';
import { hasScope, SCOPES } from '../src/auth/scopes.js';
import { CapabilitiesDocument, describeCapabilities, moduleTools, SKILLS_EXTENSION_ID } from '../src/capabilities.js';
import { parseConfig } from '../src/config.js';
import { resolveRuntime } from '../src/http-app.js';
import { ACCOUNT_TOOL_NAMES, ACCOUNT_TOOL_SCOPES, createAccountModule } from '../src/modules/account/index.js';
import {
  BUILD_WITH_AK_TOOL_NAMES,
  BUILD_WITH_AK_TOOL_SCOPES,
  createBuildWithAkModule,
} from '../src/modules/build-with-ak/index.js';
import {
  CONTRIBUTOR_TOOL_NAMES,
  CONTRIBUTOR_TOOL_SCOPES,
  createContributorModule,
} from '../src/modules/contributor/index.js';
import { createGatewayModule } from '../src/modules/gateway/index.js';
import { enforcedScopes, type GatewayModule } from '../src/modules/module.js';
import { EXTENSION_REGISTRY } from '../src/protocol/extensions.js';
import { openNodeSqlite } from '../src/store/node-sqlite.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../src/tools/diagnostics-tools.js';
import { r2Fixture } from './artifacts/artifact-fixtures.js';
import { KEYRING, SUBSCRIPTIONS_ON } from './gateway/gateway-harness.js';
import { connectClient, createTestApp, ISSUER, RESOURCE } from './helpers.js';

const URL_CAPABILITIES = 'https://gw.test/api/v1/capabilities';
const COLLECTOR_KEY = `collector-${crypto.randomUUID()}`;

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

/** Lists every tool, whatever the owner has set up (ADR 0086). */
const LIST_ALL = { GATEWAY_LIST_ALL_TOOLS: 'true' };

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
      ownerPinned: false,
      enterpriseManaged: null,
    });
    expect(parsed.protocol).toEqual({
      versions: [...SUPPORTED_PROTOCOL_VERSIONS],
      transport: 'streamable-http',
      endpoint: RESOURCE,
      sessions: 'stateless',
    });
    // Every registry entry is listed; only Skills over MCP is advertised in capabilities, and the
    // client credentials extension is accepted at the authorization layer.
    expect(parsed.extensions.map((entry) => entry.id)).toEqual(EXTENSION_REGISTRY.map((entry) => entry.id));
    expect(parsed.extensions[0]).toEqual({
      id: SKILLS_EXTENSION_ID,
      enabled: true,
      compatibilityTools: ['skills_search', 'skills_list_available', 'skills_read'],
      stage: 'beta',
      negotiation: 'capabilities',
      protocolVersions: ['2026-07-28', '2025-11-25'],
      degradesTo: 'Hosts without native skills search and read the same skills with the compatibility tools',
      upstream: 'not-forwarded',
    });
    expect(parsed.extensions.filter((entry) => entry.enabled).map((entry) => [entry.id, entry.negotiation])).toEqual([
      [SKILLS_EXTENSION_ID, 'capabilities'],
      ['io.modelcontextprotocol/oauth-client-credentials', 'authorization'],
    ]);
  });

  it('describes a skills-only instance: no gateway tools, no upstream, telemetry off', async () => {
    const { parsed } = await capabilitiesOf(await createTestApp());
    expect(parsed.modules).toEqual([
      {
        id: 'skills',
        enabled: true,
        status: 'native Skills over MCP plus compatibility tools',
        servicePrincipals: true,
        enterprisePrincipals: true,
      },
      {
        id: 'ssh',
        enabled: false,
        status: 'not enabled on this instance',
        servicePrincipals: false,
        enterprisePrincipals: false,
      },
      {
        id: 'swarm',
        enabled: false,
        status: 'not enabled on this instance',
        servicePrincipals: false,
        enterprisePrincipals: false,
      },
      {
        id: 'gateway',
        enabled: false,
        status: 'not enabled on this instance',
        servicePrincipals: true,
        enterprisePrincipals: true,
      },
      {
        id: 'build_with_ak',
        enabled: false,
        status: 'not enabled on this instance',
        servicePrincipals: false,
        enterprisePrincipals: false,
      },
      {
        id: 'account',
        enabled: false,
        status: 'not enabled on this instance',
        servicePrincipals: false,
        enterprisePrincipals: false,
      },
      {
        id: 'contributor',
        enabled: false,
        status: 'not enabled on this instance',
        servicePrincipals: false,
        enterprisePrincipals: false,
      },
    ]);
    expect(parsed.tools.map((tool) => tool.name)).not.toContain('mcp_call_tool');
    expect(parsed.upstream).toBeNull();
    expect(parsed.content).toEqual({ resources: true, prompts: false, completions: false, modules: [] });
    expect(parsed.telemetry).toEqual({ traces: false, metrics: false, logs: false, protocol: null });
  });

  it('records the scope each Build with AK tool needs and the module as a content source', async () => {
    const built = await createTestApp(
      {
        MODULES: 'build_with_ak',
        AGENTKIT_MCP_GATEWAY_CLIENT_ID: 'gateway-client',
        AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: 'x'.repeat(32),
        BUILD_WITH_AK_AUDIENCE: 'https://agentkit.best/api/build-with-ak',
      },
      { modules: [createBuildWithAkModule()] },
    );
    const { parsed } = await capabilitiesOf(built);
    expect(parsed.modules.find((entry) => entry.id === 'build_with_ak')?.enabled).toBe(true);
    const recorded = parsed.tools.filter((tool) => tool.module === 'build_with_ak');
    expect(recorded.map((tool) => tool.name).sort()).toEqual([...BUILD_WITH_AK_TOOL_NAMES].sort());
    for (const tool of recorded) {
      expect(tool).toEqual({
        name: tool.name,
        module: 'build_with_ak',
        scopes: [BUILD_WITH_AK_TOOL_SCOPES[tool.name]],
      });
    }
    expect(parsed.content).toEqual({ resources: true, prompts: true, completions: true, modules: ['build_with_ak'] });
    expect(parsed.auth.scopesSupported).toEqual(expect.arrayContaining(['build-with-ak:read', 'build-with-ak:write']));
    expect(parsed.upstream).toBeNull();
  });

  it('records the scopes each account and contributor tool needs', async () => {
    const built = await createTestApp(
      {
        MODULES: 'account,contributor',
        AGENTKIT_MCP_GATEWAY_CLIENT_ID: 'gateway-client',
        AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: 'x'.repeat(32),
        ACCOUNT_API_AUDIENCE: 'https://agentkit.best/api/account',
        CONTRIBUTOR_API_AUDIENCE: 'https://agentkit.best/api/contributor',
      },
      { modules: [createAccountModule(), createContributorModule()] },
    );
    const { parsed } = await capabilitiesOf(built);
    for (const [id, names, scopes] of [
      ['account', ACCOUNT_TOOL_NAMES, ACCOUNT_TOOL_SCOPES],
      ['contributor', CONTRIBUTOR_TOOL_NAMES, CONTRIBUTOR_TOOL_SCOPES],
    ] as const) {
      expect(parsed.modules.find((entry) => entry.id === id)?.enabled).toBe(true);
      const recorded = parsed.tools.filter((tool) => tool.module === id);
      expect(recorded.map((tool) => tool.name).sort()).toEqual([...names].sort());
      for (const tool of recorded) {
        expect(tool).toEqual({ name: tool.name, module: id, scopes: [...(scopes[tool.name] ?? [])].sort() });
      }
    }
    expect(parsed.content.modules).toEqual([]);
    expect([...parsed.auth.scopesSupported].sort()).toEqual(
      [
        'skills:read',
        'account:read',
        'account:licenses:read',
        'account:financial:read',
        'account:upgrades:write',
        'account:teams:read',
        'account:teams:manage',
        'account:security:read',
        'account:security:manage',
        'contributor:read',
        'contributor:write',
      ].sort(),
    );
  });

  it('lists exactly the tools a caller holding every advertised scope sees over MCP', async () => {
    const built = await createTestApp(
      // Every tool is listed here: the registry names what the gateway serves, not what this owner set up.
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, UPSTREAM_REQUIRE_TOOL_APPROVAL: 'true', ...LIST_ALL },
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
    const scopesOf = Object.fromEntries(parsed.tools.map((tool) => [tool.name, tool.scopes]));
    expect(scopesOf).toMatchObject({
      server_info: [],
      skills_read: ['skills:read'],
      mcp_list_servers: ['mcp:discover'],
      mcp_search_tools: ['mcp:discover'],
      mcp_diagnose: ['mcp:discover'],
      mcp_call_tool: ['mcp:invoke'],
      capabilities_search: ['mcp:discover'],
      decisions_route: ['mcp:discover'],
      decisions_test: ['mcp:discover'],
      decisions_get_config: ['mcp:discover'],
    });
    expect(parsed.upstream).toEqual({
      oauth: true,
      toolApprovalRequired: true,
      protocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07', '2026-07-28'],
      maxResultBytes: built.config.upstreamMaxResultBytes,
      exposure: {
        modes: ['on_demand', 'direct', 'hybrid'],
        defaultMode: 'hybrid',
        defaultHybridLimit: 20,
        maxHybridLimit: 50,
        maxDirectTools: 200,
        directToolScopes: ['mcp:discover', 'mcp:invoke'],
      },
      content: {
        firstPartyPrompts: expect.any(Array),
        firstPartyScopes: ['mcp:discover'],
        federatedScopes: ['mcp:discover', 'mcp:invoke'],
        pageSize: 100,
        maxItemsPerList: 50,
        maxCompletionValues: 100,
      },
    });
  });

  it('describes the content methods the MCP server advertises and the gateway prompts it lists', async () => {
    const built = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
      { db: openNodeSqlite(), modules: [createGatewayModule()] },
    );
    const { parsed } = await capabilitiesOf(built);
    expect(parsed.content).toEqual({ resources: true, prompts: true, completions: true, modules: ['gateway'] });
    const client = await connectClient(built.fetchApp, await built.issuer.sign({ scope: 'mcp:discover' }));
    const advertised = client.getServerCapabilities();
    expect(Boolean(advertised?.resources)).toBe(parsed.content.resources);
    expect(Boolean(advertised?.prompts)).toBe(parsed.content.prompts);
    expect(Boolean(advertised?.completions)).toBe(parsed.content.completions);
    const prompts = (await client.listPrompts()).prompts.map((prompt) => prompt.name).sort();
    await client.close();
    expect(prompts).toEqual([...(parsed.upstream?.content.firstPartyPrompts ?? [])].sort());
    expect(prompts.length).toBeGreaterThan(0);
  });

  it('hides gateway tools from a caller without their scope, matching the scopes it names', async () => {
    const built = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, ...LIST_ALL },
      { db: openNodeSqlite(), modules: [createGatewayModule()] },
    );
    const { parsed } = await capabilitiesOf(built);
    const token = await built.issuer.sign({ scope: 'skills:read mcp:discover' });
    const client = await connectClient(built.fetchApp, token);
    const served = (await client.listTools()).tools.map((tool) => tool.name).sort();
    await client.close();
    const expected = parsed.tools
      .filter((tool) => tool.scopes.every((scope) => ['skills:read', 'mcp:discover'].includes(scope)))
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
      servicePrincipals: true,
      enterprisePrincipals: true,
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
    expect(parsed.telemetry).toEqual({ traces: true, metrics: false, logs: false, protocol: 'otlp/http-json' });
    expect(text).not.toContain('collector.example.test');
    expect(text).not.toContain(COLLECTOR_KEY);
    expect(text).not.toContain(JSON.parse(KEYRING).k1);
  });

  it('serves the same document through server_info', async () => {
    const built = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
      { db: openNodeSqlite(), modules: [createGatewayModule()] },
    );
    const { body } = await capabilitiesOf(built);
    const client = await connectClient(built.fetchApp, await built.issuer.sign({ scope: 'skills:read' }));
    const summary = (await client.callTool({ name: 'server_info', arguments: {} })).structuredContent as Record<
      string,
      unknown
    >;
    const info = (await client.callTool({ name: 'server_info', arguments: { full: true } }))
      .structuredContent as Record<string, unknown>;
    const listed = (await client.listTools()).tools.find((tool) => tool.name === 'server_info');
    await client.close();
    expect(info.capabilities).toEqual(body);
    // The default answer is the short summary: the same fields without the registry.
    const { capabilities: _registry, ...short } = info;
    expect(summary).toEqual(short);
    // The registry is an open object in the output schema, so tools/list does not carry its schema.
    expect(listed?.outputSchema).toMatchObject({ properties: { capabilities: { type: 'object' } } });
    expect(JSON.stringify(listed?.outputSchema).length).toBeLessThan(1500);
    expect(info).toMatchObject({
      name: body.server.name,
      version: body.server.version,
      environment: body.server.environment,
      resource: body.auth.resource,
      authorizationServer: body.auth.authorizationServers[0],
      authMode: body.auth.mode,
      protocolVersions: body.protocol.versions,
      // The summary keeps its original three fields; the registry carries servicePrincipals too.
      modules: body.modules.map(({ id, enabled, status }: { id: string; enabled: boolean; status: string }) => ({
        id,
        enabled,
        status,
      })),
    });
  });

  it("reads a module's tools and their scopes from the module itself", () => {
    const probe: GatewayModule = {
      id: 'probe',
      description: 'probe module',
      scopes: [SCOPES.mcpDiscover, SCOPES.mcpInvoke],
      available: () => ({ ok: true }),
      registerTools(server, _services, principal) {
        const tool = (name: string) => server.registerTool(name, { description: name }, async () => ({ content: [] }));
        if (hasScope(principal, SCOPES.mcpDiscover)) tool('probe_look');
        if (hasScope(principal, SCOPES.mcpDiscover) && hasScope(principal, SCOPES.mcpInvoke)) tool('probe_act');
      },
    };
    const config = parseConfig(
      { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, DEPLOY_ENV: 'test', MODULES: 'probe' },
      { version: '1.2.3' },
    );
    const { capabilities } = resolveRuntime({ config, skills: undefined as never, modules: [probe] });
    expect(capabilities.tools.filter((tool) => tool.module === 'probe')).toEqual([
      { name: 'probe_look', module: 'probe', scopes: ['mcp:discover'] },
      { name: 'probe_act', module: 'probe', scopes: ['mcp:discover', 'mcp:invoke'] },
    ]);
    expect(capabilities.upstream).toBeNull();
  });

  it('lists the alternatives of a tool any one of several scopes unlocks', () => {
    const either: GatewayModule = {
      id: 'either',
      description: 'either module',
      scopes: [SCOPES.mcpDiscover, SCOPES.mcpInvoke, SCOPES.mcpManage],
      available: () => ({ ok: true }),
      registerTools(server, _services, principal) {
        const tool = (name: string) => server.registerTool(name, { description: name }, async () => ({ content: [] }));
        if (hasScope(principal, SCOPES.mcpDiscover) || hasScope(principal, SCOPES.mcpInvoke)) tool('either_read');
        if (
          hasScope(principal, SCOPES.mcpManage) &&
          (hasScope(principal, SCOPES.mcpDiscover) || hasScope(principal, SCOPES.mcpInvoke))
        ) {
          tool('either_manage');
        }
      },
    };
    const config = parseConfig(
      { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, DEPLOY_ENV: 'test', MODULES: 'either' },
      { version: '1.2.3' },
    );
    const { capabilities } = resolveRuntime({ config, skills: undefined as never, modules: [either] });
    expect(capabilities.tools.filter((tool) => tool.module === 'either')).toEqual([
      { name: 'either_read', module: 'either', scopes: [], scopesAnyOf: [['mcp:discover'], ['mcp:invoke']] },
      {
        name: 'either_manage',
        module: 'either',
        scopes: ['mcp:manage'],
        scopesAnyOf: [
          ['mcp:discover', 'mcp:manage'],
          ['mcp:invoke', 'mcp:manage'],
        ],
      },
    ]);
    expect(() => CapabilitiesDocument.strict().parse(capabilities)).not.toThrow();
  });

  it('probes a module enforcing more than eight scopes by its small subsets and the whole set', () => {
    const many = Array.from({ length: 10 }, (_, index) => `probe:s${index}`);
    const wide: GatewayModule = {
      id: 'wide',
      description: 'wide module',
      scopes: many as never,
      available: () => ({ ok: true }),
      registerTools(server, _services, principal) {
        const held = (index: number) => principal?.scopes.includes(many[index] as string) === true;
        const tool = (name: string) => server.registerTool(name, { description: name }, async () => ({ content: [] }));
        if (held(0)) tool('wide_one');
        if (held(1) && held(2)) tool('wide_pair');
        if (held(3) || held(4) || held(5)) tool('wide_any');
        // Three scopes at once: beyond the probed subset size, so listed as needing every scope.
        if (held(6) && held(7) && held(8)) tool('wide_three');
      },
    };
    const config = parseConfig(
      { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, DEPLOY_ENV: 'test', MODULES: 'wide' },
      { version: '1.2.3' },
    );
    const { capabilities } = resolveRuntime({ config, skills: undefined as never, modules: [wide] });
    expect(capabilities.modules.find((entry) => entry.id === 'wide')?.status).toBe('wide module');
    expect(capabilities.tools.filter((tool) => tool.module === 'wide')).toEqual([
      { name: 'wide_one', module: 'wide', scopes: ['probe:s0'] },
      { name: 'wide_pair', module: 'wide', scopes: ['probe:s1', 'probe:s2'] },
      { name: 'wide_any', module: 'wide', scopes: [], scopesAnyOf: [['probe:s3'], ['probe:s4'], ['probe:s5']] },
      { name: 'wide_three', module: 'wide', scopes: many },
    ]);
  });

  it('refuses a module enforcing too many scopes to probe before probing it', () => {
    const many = Array.from({ length: 32 }, (_, index) => `probe:s${index}`);
    let probes = 0;
    const huge: GatewayModule = {
      id: 'huge',
      description: 'huge module',
      scopes: many as never,
      available: () => ({ ok: true }),
      registerTools() {
        probes += 1;
      },
    };
    const config = parseConfig(
      { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, DEPLOY_ENV: 'test', MODULES: 'huge' },
      { version: '1.2.3' },
    );
    const original = console.error;
    console.error = () => undefined;
    try {
      const { services, capabilities } = resolveRuntime({ config, skills: undefined as never, modules: [huge] });
      expect(() => moduleTools(huge, services)).toThrow(/32 scopes needs 530 probes, more than 512/);
      expect(capabilities.modules.find((entry) => entry.id === 'huge')?.status).toContain('could not be listed');
    } finally {
      console.error = original;
    }
    expect(probes).toBe(0);
  });

  it('lists the same gateway tools with the reduced probe as with every subset, with every gateway scope on', () => {
    const gateway = createGatewayModule();
    const config = parseConfig(
      {
        MCP_RESOURCE_URL: RESOURCE,
        OAUTH_ISSUER: ISSUER,
        DEPLOY_ENV: 'test',
        MODULES: 'gateway',
        ...SUBSCRIPTIONS_ON,
        SUBSCRIPTION_SCHEDULING_ENABLED: 'true',
        OBSERVABILITY_ENABLED: 'true',
        OBSERVABILITY_OPERATOR_SUBJECTS: 'operator-1',
        EMA_ENABLED: 'true',
        EMA_ADMIN_SUBJECTS: 'admin-1',
        MCP_TASKS_ENABLED: 'true',
        ARTIFACTS_ENABLED: 'true',
        MCP_FILE_TRANSFER_ENABLED: 'true',
        MCP_APPS_ENABLED: 'true',
        API_VAULT_ENABLED: 'true',
        API_VAULT_DEVICE_ENABLED: 'true',
        API_VAULT_DEVICE_GRANT_KEY: toB64url(crypto.getRandomValues(new Uint8Array(32))),
      },
      { version: '1.2.3' },
    );
    const { services } = resolveRuntime({
      config,
      skills: undefined as never,
      db: openNodeSqlite(),
      artifactStorage: r2Fixture().storage,
      modules: [gateway],
    });
    const scopes = enforcedScopes(gateway, config);
    // Every scope the gateway can enforce, so the reduced probe (more than eight) is the one in use.
    expect(scopes).toEqual(gateway.scopes);
    expect(scopes).toHaveLength(13);
    const reduced = moduleTools(gateway, services);
    const names = reduced.map((tool) => tool.name);
    // Each flag's tools are listed, so the comparison covers them all.
    for (const name of [
      'observability_tenant_get_overview',
      'observability_operator_get_overview',
      'subscription_schedule',
      'mcp_refresh_catalog',
      'artifact_upload',
    ]) {
      expect(names).toContain(name);
    }
    expect(reduced).toEqual(moduleTools(gateway, services, { exhaustive: true }));
    // No tool falls back to needing every enforced scope (a requirement the reduced probe cannot see).
    expect(reduced.filter((tool) => tool.scopes.length === scopes.length)).toEqual([]);
    // The exhaustive probe lists every subset of the 13 scopes (8192 registrations).
  }, 60_000);

  it('lists a module whose tool registration fails without its tools instead of failing the app', async () => {
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    const throwing: GatewayModule = {
      id: 'throwing',
      description: 'throwing module',
      scopes: [SCOPES.mcpDiscover],
      available: () => ({ ok: true }),
      registerTools(_server, _services, principal) {
        if (principal?.subject !== 'user-1') throw new RangeError(`unexpected principal ${COLLECTOR_KEY}`);
      },
    };
    const asynchronous: GatewayModule = {
      id: 'asynchronous',
      description: 'asynchronous module',
      scopes: [SCOPES.mcpInvoke],
      available: () => ({ ok: true }),
      // Breaks the synchronous contract on purpose.
      registerTools: (async () => undefined) as unknown as GatewayModule['registerTools'],
    };
    try {
      const built = await createTestApp({ MODULES: 'throwing,asynchronous' }, { modules: [throwing, asynchronous] });
      const { parsed } = await capabilitiesOf(built);
      expect(parsed.modules.filter((m) => m.id !== 'skills')).toEqual([
        {
          id: 'throwing',
          enabled: true,
          status: 'throwing module; its tools could not be listed',
          servicePrincipals: false,
          enterprisePrincipals: false,
        },
        {
          id: 'asynchronous',
          enabled: true,
          status: 'asynchronous module; its tools could not be listed',
          servicePrincipals: false,
          enterprisePrincipals: false,
        },
      ]);
      expect(parsed.tools.filter((tool) => tool.module !== 'skills')).toEqual([]);
      expect(parsed.tools.map((tool) => tool.name)).toContain('server_info');
    } finally {
      console.error = original;
    }
    expect(errors).toEqual([
      ['capability probe failed', 'throwing', 'RangeError'],
      ['capability probe failed', 'asynchronous', 'TypeError'],
    ]);
    expect(JSON.stringify(errors)).not.toContain(COLLECTOR_KEY);
  });

  it('is a pure function of configuration and module state', () => {
    const config = parseConfig(
      { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, DEPLOY_ENV: 'test', APP_COMMIT: 'abc1234' },
      { version: '1.2.3' },
    );
    const { services, modules } = resolveRuntime({ config, skills: undefined as never });
    const inputs = {
      config,
      modules,
      services,
      scopes: ['skills:read'],
      protectedResourceMetadata: 'https://gw.test/m',
    };
    const document = describeCapabilities(inputs);
    expect(describeCapabilities(inputs)).toEqual(document);
    expect(document.server).toEqual({ name: 'agentkit-mcp', version: '1.2.3', environment: 'test', commit: 'abc1234' });
  });
});
