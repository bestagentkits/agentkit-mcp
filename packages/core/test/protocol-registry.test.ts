import { SUPPORTED_PROTOCOL_VERSIONS as SDK_CLIENT_VERSIONS } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { APPS_EXTENSION_ID } from '../src/apps/mcp-apps.js';
import { CapabilitiesDocument } from '../src/capabilities.js';
import { EMA_EXTENSION_ID } from '../src/enterprise/ema-model.js';
import {
  eraOfVersion,
  PROTOCOL_ERAS,
  SUPPORTED_PROTOCOL_VERSIONS,
  UPSTREAM_ERA_VERSIONS,
  UPSTREAM_MODERN_VERSION,
  UPSTREAM_PROTOCOL_VERSIONS,
  upstreamEraOrder,
} from '../src/protocol/eras.js';
import {
  type AdapterDeps,
  assertDeclaredExtensions,
  attachExtensions,
  EXTENSION_REGISTRY,
  type ExtensionAdapter,
  nativeExtensionIds,
  registryProblems,
  SKILLS_EXTENSION_ID,
} from '../src/protocol/extensions.js';
import { createStaticSkillProvider } from '../src/skills/skill-provider.js';
import { TASKS_EXTENSION_ID } from '../src/tasks/mcp-tasks.js';
import { createGatewayHarness } from './gateway/gateway-harness.js';
import { createTestApp, rpc } from './helpers.js';

const MCP_URL = 'https://gw.test/mcp';
const CLIENT_INFO = { name: 'registry-test', version: '1' };

/** A 2026-era request whose `_meta` declares `capabilities` (a raw value, so tests can malform it). */
function modern(method: string, capabilities: unknown, params: Record<string, unknown> = {}) {
  const init = rpc(method, {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': capabilities,
      'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
    },
  });
  return { ...init, headers: { ...init.headers, 'mcp-protocol-version': '2026-07-28', 'mcp-method': method } };
}

function legacyInitialize(capabilities: unknown) {
  return rpc('initialize', { protocolVersion: '2025-11-25', capabilities, clientInfo: CLIENT_INFO });
}

/** The JSON-RPC message of a JSON or single-event SSE answer. */
async function message(
  res: Response,
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message?: string; data?: unknown } }> {
  const text = await res.text();
  const data = text.startsWith('{')
    ? text
    : (text
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice(6) ?? '{}');
  return JSON.parse(data);
}

/** The extension identifiers a discovery or initialize result advertises. */
function extensionKeys(msg: { result?: Record<string, unknown> }): string[] {
  return Object.keys((msg.result?.capabilities as { extensions?: object } | undefined)?.extensions ?? {});
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The extension identifiers an instance advertises to a client of each era. */
async function advertised(fetchApp: Fetch) {
  const legacy = await message(await fetchApp(MCP_URL, legacyInitialize({})));
  const discovered = await message(await fetchApp(MCP_URL, modern('server/discover', {})));
  return {
    legacy: extensionKeys(legacy),
    modern: extensionKeys(discovered),
    legacyResult: legacy.result,
    modernResult: discovered.result,
  };
}

async function adapterDeps(): Promise<AdapterDeps> {
  return { skills: await createStaticSkillProvider({}), principalFromContext: () => undefined };
}

describe('protocol eras', () => {
  it('derive the served revisions, newest first, and the upstream era order', () => {
    expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual(PROTOCOL_ERAS.flatMap((spec) => spec.versions));
    expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual(['2026-07-28', '2025-11-25']);
    expect(UPSTREAM_MODERN_VERSION).toBe('2026-07-28');
    // Upstreams may use any revision the SDK client negotiates, wider than the served list.
    expect(UPSTREAM_ERA_VERSIONS).toEqual({ modern: ['2026-07-28'], legacy: [...SDK_CLIENT_VERSIONS] });
    expect(UPSTREAM_PROTOCOL_VERSIONS).toEqual([...SDK_CLIENT_VERSIONS, '2026-07-28']);
    expect(UPSTREAM_PROTOCOL_VERSIONS).toContain('2025-06-18');
    expect(eraOfVersion('2026-07-28')).toBe('modern');
    expect(eraOfVersion('2025-11-25')).toBe('legacy');
    expect(eraOfVersion('2025-06-18')).toBeUndefined();
    expect(upstreamEraOrder(null)).toEqual(['legacy', 'modern']);
    expect(upstreamEraOrder('2025-06-18')).toEqual(['legacy', 'modern']);
    expect(upstreamEraOrder('2026-07-28')).toEqual(['modern', 'legacy']);
  });
});

describe('extension registry', () => {
  it('holds its invariants', () => {
    expect(registryProblems()).toEqual([]);
    expect(EXTENSION_REGISTRY.map((entry) => entry.id)).toContain(SKILLS_EXTENSION_ID);
  });

  it('reports a malformed registry', () => {
    // An entry served nowhere, with no adapter and a core fallback.
    const base = EXTENSION_REGISTRY.find((entry) => entry.id === 'io.modelcontextprotocol/events') as ExtensionAdapter;
    const problems = registryProblems([
      base,
      base,
      { ...base, id: 'no-prefix' },
      { ...base, id: 'com.example/native', downstream: { ...base.downstream, modern: { mode: 'native', note: '' } } },
      { ...base, id: 'com.example/adapter', attach: () => undefined },
      { ...base, id: 'com.example/tools', fallback: { kind: 'core', tools: ['x'], description: '' } },
    ]);
    expect(problems).toEqual([
      `${base.id}: listed twice`,
      'no-prefix: not a prefixed extension identifier',
      'com.example/native: native without an adapter',
      'com.example/adapter: has an adapter but is never served natively',
      'com.example/tools: compatibility tools must match a tools fallback',
    ]);
  });

  it('advertises exactly the native extensions on both eras, with optional modules on or off', async () => {
    const skillsOnly = await createTestApp({ AUTH_MODE: 'optional' });
    const gateway = await createGatewayHarness({ AUTH_MODE: 'optional' });
    for (const { fetchApp } of [skillsOnly, gateway]) {
      const seen = await advertised(fetchApp);
      expect(seen.legacy).toEqual([...nativeExtensionIds('legacy')]);
      expect(seen.modern).toEqual([...nativeExtensionIds('modern')]);
      expect(seen.legacy).toEqual([SKILLS_EXTENSION_ID]);
      // Tasks are not served in either form: no 2025 core capability, no 2026 extension.
      expect(seen.legacyResult?.capabilities).not.toHaveProperty('tasks');
      expect(seen.modernResult?.capabilities).not.toHaveProperty('tasks');
    }
  });

  it('lists every registry entry in the capability document, enabled exactly when served natively', async () => {
    const { fetchApp } = await createTestApp();
    const document = CapabilitiesDocument.parse(await (await fetchApp('https://gw.test/api/v1/capabilities')).json());
    for (const entry of EXTENSION_REGISTRY) {
      const listed = document.extensions.find((item) => item.id === entry.id);
      // An optional entry is served only when its feature is on, and this instance turns none on.
      const native =
        !entry.requires && (['modern', 'legacy'] as const).some((era) => entry.downstream[era].mode === 'native');
      expect(listed?.enabled).toBe(native);
      expect(listed?.negotiation).toBe(entry.negotiation);
    }
    const inCapabilities = document.extensions
      .filter((item) => item.enabled && item.negotiation === 'capabilities')
      .map((item) => item.id);
    expect(inCapabilities).toEqual([...nativeExtensionIds(undefined)]);
  });

  it('serves the optional Tasks extension on the 2026 era only, when the instance turns it on', async () => {
    const gateway = await createGatewayHarness({ AUTH_MODE: 'optional', MCP_TASKS_ENABLED: 'true' });
    const seen = await advertised(gateway.fetchApp);
    expect(seen.modern).toEqual([
      ...nativeExtensionIds('modern', EXTENSION_REGISTRY, {
        tasks: true,
        files: false,
        ema: false,
        apps: false,
        appsFederation: false,
      }),
    ]);
    expect(seen.modern).toEqual([SKILLS_EXTENSION_ID, TASKS_EXTENSION_ID]);
    expect(seen.legacy).toEqual([SKILLS_EXTENSION_ID]);
    const document = CapabilitiesDocument.parse(
      await (await gateway.fetchApp('https://gw.test/api/v1/capabilities')).json(),
    );
    expect(document.extensions.find((item) => item.id === TASKS_EXTENSION_ID)).toMatchObject({
      enabled: true,
      protocolVersions: ['2026-07-28'],
      condition: expect.stringContaining('MCP_TASKS_ENABLED'),
    });
    // A 2025-11-25 request is not told of the extension, yet every one of its methods keeps the
    // -32021 refusal, tasks/update included with the inputResponses it carries on 2026-07-28.
    const params = { taskId: 't-1', inputResponses: { k: { action: 'accept' } } };
    for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
      const refused = await message(await gateway.fetchApp(MCP_URL, rpc(method, params)));
      expect(refused.result, method).toBeUndefined();
      expect(refused.error).toEqual({
        code: -32021,
        message: 'Missing required client capability',
        data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
      });
    }
    // Without the gateway module (no database) the flag alone serves nothing.
    const skillsOnly = await createTestApp({ AUTH_MODE: 'optional', MCP_TASKS_ENABLED: 'true' });
    expect((await advertised(skillsOnly.fetchApp)).modern).toEqual([SKILLS_EXTENSION_ID]);
    const plain = CapabilitiesDocument.parse(
      await (await skillsOnly.fetchApp('https://gw.test/api/v1/capabilities')).json(),
    );
    expect(plain.extensions.find((item) => item.id === TASKS_EXTENSION_ID)).toMatchObject({ enabled: false });
  });

  it('serves the optional MCP Apps extension on the 2026 era only, when the instance turns it on', async () => {
    const gateway = await createGatewayHarness({ AUTH_MODE: 'optional', MCP_APPS_ENABLED: 'true' });
    const seen = await advertised(gateway.fetchApp);
    expect(seen.modern).toEqual([
      ...nativeExtensionIds('modern', EXTENSION_REGISTRY, {
        tasks: false,
        files: false,
        ema: false,
        apps: true,
        appsFederation: false,
      }),
    ]);
    expect(seen.modern).toEqual([SKILLS_EXTENSION_ID, APPS_EXTENSION_ID]);
    expect(seen.legacy).toEqual([SKILLS_EXTENSION_ID]);
    const document = CapabilitiesDocument.parse(
      await (await gateway.fetchApp('https://gw.test/api/v1/capabilities')).json(),
    );
    expect(document.extensions.find((item) => item.id === APPS_EXTENSION_ID)).toMatchObject({
      enabled: true,
      protocolVersions: ['2026-07-28'],
      condition: expect.stringContaining('MCP_APPS_ENABLED'),
    });
    // Off by default.
    const off = await createGatewayHarness({ AUTH_MODE: 'optional' });
    expect((await advertised(off.fetchApp)).modern).toEqual([SKILLS_EXTENSION_ID]);
  });

  it('serves Enterprise-Managed Authorization only in authorization metadata, never in capabilities', async () => {
    expect(
      nativeExtensionIds(undefined, EXTENSION_REGISTRY, {
        tasks: true,
        files: true,
        ema: true,
        apps: true,
        appsFederation: true,
      }).has(EMA_EXTENSION_ID),
    ).toBe(false);
    const gateway = await createGatewayHarness({
      AUTH_MODE: 'optional',
      EMA_ENABLED: 'true',
      EMA_ADMIN_SUBJECTS: 'admin-a',
    });
    const seen = await advertised(gateway.fetchApp);
    expect(seen.modern).toEqual([SKILLS_EXTENSION_ID]);
    expect(seen.legacy).toEqual([SKILLS_EXTENSION_ID]);
    const document = CapabilitiesDocument.parse(
      await (await gateway.fetchApp('https://gw.test/api/v1/capabilities')).json(),
    );
    expect(document.extensions.find((item) => item.id === EMA_EXTENSION_ID)).toMatchObject({
      enabled: true,
      negotiation: 'authorization',
      protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      condition: expect.stringContaining('EMA_ENABLED'),
      verified: false,
    });
    expect(document.auth.authorizationServers).toHaveLength(2);
    // Without the mode the registry still lists it, as not served and not yet verified.
    const off = CapabilitiesDocument.parse(
      await (
        await (await createGatewayHarness({ AUTH_MODE: 'optional' })).fetchApp('https://gw.test/api/v1/capabilities')
      ).json(),
    );
    expect(off.extensions.find((item) => item.id === EMA_EXTENSION_ID)).toMatchObject({
      enabled: false,
      protocolVersions: [],
      verified: false,
    });
  });

  it('refuses an extension advertised outside the adapters, such as by a module', () => {
    const server = new McpServer({ name: 't', version: '0' });
    server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });
    expect(() => assertDeclaredExtensions(server, 'modern', {})).toThrow(
      `extensions advertised without a native registry entry: ${TASKS_EXTENSION_ID}`,
    );
    expect(() =>
      assertDeclaredExtensions(server, 'legacy', { tasks: { get: async () => undefined, cancel: async () => false } }),
    ).toThrow(TASKS_EXTENSION_ID);
  });

  it('refuses an adapter that advertises an extension the registry does not declare', async () => {
    const sneaky: ExtensionAdapter = {
      ...(EXTENSION_REGISTRY[0] as ExtensionAdapter),
      id: 'com.example/declared',
      attach: (server) => server.server.registerCapabilities({ extensions: { 'com.example/undeclared': {} } }),
    };
    const server = new McpServer({ name: 't', version: '0' });
    const deps = await adapterDeps();
    expect(() => attachExtensions(server, 'modern', deps, [sneaky])).toThrow(
      'extensions advertised without a native registry entry: com.example/undeclared',
    );
  });

  it('refuses a native entry without an adapter', async () => {
    const { attach: _attach, ...bare } = EXTENSION_REGISTRY[0] as ExtensionAdapter;
    const server = new McpServer({ name: 't', version: '0' });
    const deps = await adapterDeps();
    expect(() => attachExtensions(server, 'legacy', deps, [bare])).toThrow(
      `extension ${SKILLS_EXTENSION_ID} is declared native but has no adapter`,
    );
  });
});

describe('extension negotiation with clients', () => {
  it('serves a client declaring unsupported extensions without changing what it advertises', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const declared = {
      extensions: {
        'io.modelcontextprotocol/tasks': {},
        'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        'com.example/unknown': { revision: '99' },
      },
    };
    const legacy = await message(await fetchApp(MCP_URL, legacyInitialize({ ...declared, tasks: {} })));
    expect(legacy.result?.capabilities).toMatchObject({ extensions: { [SKILLS_EXTENSION_ID]: {} } });
    expect(extensionKeys(legacy)).toEqual([SKILLS_EXTENSION_ID]);
    const discovered = await message(await fetchApp(MCP_URL, modern('server/discover', declared)));
    expect(extensionKeys(discovered)).toEqual([SKILLS_EXTENSION_ID]);
  });

  it('answers methods of unsupported extensions with method not found on both eras', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const tasks = { extensions: { 'io.modelcontextprotocol/tasks': {} } };
    const modernTasks = modern('tasks/get', tasks, { taskId: 't-1' });
    const cases = [
      { ...modernTasks, headers: { ...modernTasks.headers, 'mcp-name': 't-1' } },
      modern('events/list', { extensions: { 'io.modelcontextprotocol/events': {} } }),
      rpc('tasks/list', {}),
      rpc('events/list', {}),
    ];
    for (const init of cases) {
      const answer = await message(await fetchApp(MCP_URL, init));
      expect(answer.result).toBeUndefined();
      expect(answer.error?.code).toBe(-32601);
    }
  });

  it('refuses malformed extension metadata without a result, on both eras', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    for (const extensions of ['not-an-object', [], { [SKILLS_EXTENSION_ID]: 5 }]) {
      const res = await fetchApp(MCP_URL, modern('server/discover', { extensions }));
      expect(res.status).toBe(400);
      expect((await message(res)).error?.code).toBe(-32602);
      // The 2025 path rejects it too (the pinned SDK answers -32603 there rather than -32602).
      const legacy = await message(await fetchApp(MCP_URL, legacyInitialize({ extensions })));
      expect(legacy.result).toBeUndefined();
      expect(legacy.error?.code).toBeLessThan(-32000);
    }
  });
});
