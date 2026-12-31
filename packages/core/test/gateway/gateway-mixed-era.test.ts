import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { nativeExtensionIds, SKILLS_EXTENSION_ID } from '../../src/protocol/extensions.js';
import { RESOURCE } from '../helpers.js';
import type { FakeUpstreamOptions } from '../upstream/fake-upstream.js';
import { createGatewayHarness, defaultTools, payload, type ToolDef } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';

/** Extensions a modern upstream may advertise; none of them may reach a client as the gateway's. */
const UPSTREAM_EXTENSIONS = {
  [SKILLS_EXTENSION_ID]: {},
  'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
  'io.modelcontextprotocol/tasks': {},
};

/** A tool definition carrying the fields a 2025-11-25 or 2026 upstream may add, which must not be relayed. */
const decoratedTool = {
  name: 'hop_meta',
  description: 'Answers with reserved and vendor _meta',
  inputSchema: OBJECT,
  annotations: { readOnlyHint: true },
  _meta: { 'io.modelcontextprotocol/ui': { resourceUri: 'ui://upstream/app' }, 'com.example/tool': 1 },
  execution: { taskSupport: 'optional' as const },
  icons: [{ src: 'https://upstream.test/icon.png' }],
} as ToolDef;

/** An MCP client of one era against the gateway: `auto` negotiation reaches 2026-07-28, else 2025-11-25. */
async function connect(
  fetchApp: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  token: string,
  era: 'modern' | 'legacy',
): Promise<Client> {
  const client = new Client(
    { name: `mixed-era-${era}`, version: '1.0.0' },
    {
      capabilities: {
        // A client declaring extensions the gateway does not serve must not change what it is told.
        extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
      },
      ...(era === 'modern' ? { versionNegotiation: { mode: 'auto' as const } } : {}),
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    fetch: fetchApp as typeof fetch,
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

async function setup(era: NonNullable<FakeUpstreamOptions['era']>) {
  const callMeta: Array<Record<string, unknown> | undefined> = [];
  const h = await createGatewayHarness({}, {}, { era, extensions: UPSTREAM_EXTENSIONS, callMeta });
  h.tools.current = [...defaultTools(), decoratedTool];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const profile = await h.api('POST', '/profiles', manager, { name: 'p', isDefault: true, mode: 'direct' });
  expect(profile.status).toBe(201);
  return { ...h, callMeta, connection: added.json.connection, agentToken: await h.token(AGENT, 'user-1', 'agent') };
}

const UPSTREAMS = [
  { era: 'legacy', negotiated: LEGACY },
  { era: 'dual', negotiated: LEGACY },
  { era: 'modern', negotiated: MODERN },
] as const;

describe('protocol era bridging through the gateway', () => {
  for (const upstream of UPSTREAMS) {
    it(`serves a ${upstream.era}-era upstream to clients of both eras`, async () => {
      const h = await setup(upstream.era);
      expect(h.connection.status).toBe('connected');
      expect(h.connection.negotiatedVersion).toBe(upstream.negotiated);
      for (const clientEra of ['modern', 'legacy'] as const) {
        const client = await connect(h.fetchApp, h.agentToken, clientEra);
        expect(client.getNegotiatedProtocolVersion()).toBe(clientEra === 'modern' ? MODERN : LEGACY);

        // Only the registry's native extensions are advertised; the upstream's never are.
        const capabilities = client.getServerCapabilities();
        expect(Object.keys(capabilities?.extensions ?? {})).toEqual([...nativeExtensionIds(clientEra)]);
        expect(capabilities).not.toHaveProperty('tasks');

        // The listed upstream tool is rebuilt: no execution, icons or upstream _meta.
        const listed = (await client.listTools()).tools.find((tool) => tool.name === 'upstream__hop_meta');
        expect(listed).toBeDefined();
        expect(listed).not.toHaveProperty('execution');
        expect(listed).not.toHaveProperty('icons');
        expect(Object.keys(listed?._meta ?? {}).every((key) => key.startsWith('best.agentkit/'))).toBe(true);

        const echoed = await client.callTool({
          name: 'upstream__echo',
          arguments: { text: `via ${clientEra}` },
          _meta: { 'com.example/client': 'not for the upstream' },
        });
        expect(echoed.content).toEqual([{ type: 'text', text: `via ${clientEra}` }]);

        // The upstream hop's reserved _meta is dropped; a vendor key passes through.
        const result = await client.callTool({ name: 'upstream__hop_meta', arguments: {} });
        const meta = result._meta ?? {};
        expect(meta['com.example/kept']).toBe('vendor value');
        expect(meta).not.toHaveProperty('dev.mcp/hop');
        expect(meta).not.toHaveProperty('traceparent');
        const serverInfo = meta['io.modelcontextprotocol/serverInfo'] as { name?: string } | undefined;
        if (serverInfo) expect(serverInfo.name).toBe('agentkit-mcp');

        const info = payload(await client.callTool({ name: 'server_info', arguments: { full: true } }));
        const advertised = (info.capabilities.extensions as Array<{ id: string; enabled: boolean }>)
          .filter((entry) => entry.enabled)
          .map((entry) => entry.id);
        expect(advertised).not.toContain('io.modelcontextprotocol/ui');
        expect(advertised).not.toContain('io.modelcontextprotocol/tasks');
        await client.close();
      }
      // The client's own _meta never reaches the upstream; only the protocol's fields do.
      expect(h.callMeta.length).toBeGreaterThan(0);
      for (const meta of h.callMeta) expect(meta ?? {}).not.toHaveProperty('com.example/client');
      // The connection view stores the version and server info, never the upstream's extensions.
      const view = await h.api('GET', `/connections/${h.connection.id}`, await h.token(MANAGE, 'user-1', 'console'));
      expect(JSON.stringify(view.json)).not.toContain('io.modelcontextprotocol/ui');
    });
  }

  const STALE = [
    { era: 'legacy', stored: MODERN, works: LEGACY, firstCall: [MODERN, null, LEGACY, LEGACY], nextCall: 4 },
    { era: 'modern', stored: LEGACY, works: MODERN, firstCall: [null, MODERN, MODERN], nextCall: 2 },
  ] as const;

  for (const stale of STALE) {
    it(`stores the working era after a call to a ${stale.era}-era upstream stored as ${stale.stored}`, async () => {
      const h = await setup(stale.era);
      await h.db
        .prepare('UPDATE upstream_connections SET negotiated_version = ? WHERE id = ?')
        .bind(stale.stored, h.connection.id)
        .run();
      const client = await connect(h.fetchApp, h.agentToken, 'modern');
      const callEcho = async (text: string) => {
        const before = h.upstream.requests.length;
        const result = await client.callTool({ name: 'upstream__echo', arguments: { text } });
        return { result, sent: h.upstream.requests.slice(before) };
      };

      // The stale era costs one refused request, refunded to the allowance: no budget_exceeded.
      const first = await callEcho('first');
      expect(first.result.isError).toBeFalsy();
      expect(first.result.content).toEqual([{ type: 'text', text: 'first' }]);
      expect(first.sent.map((headers) => headers.get('mcp-protocol-version'))).toEqual([...stale.firstCall]);

      // The era that worked is stored at once, so the next call opens in it.
      const view = await h.api('GET', `/connections/${h.connection.id}`, await h.token(MANAGE, 'user-1', 'console'));
      expect(view.json.connection.negotiatedVersion).toBe(stale.works);
      const next = await callEcho('next');
      expect(next.result.content).toEqual([{ type: 'text', text: 'next' }]);
      expect(next.sent).toHaveLength(stale.nextCall);
      await client.close();
    });
  }
});
