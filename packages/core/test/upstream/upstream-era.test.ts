import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../../src/protocol/eras.js';
import {
  callTool,
  listAllTools,
  testConnection,
  type UpstreamCredential,
  UpstreamError,
  type UpstreamTarget,
} from '../../src/upstream/index.js';
import { isReservedMetaKey } from '../../src/upstream/upstream-client.js';
import {
  API_KEY,
  API_KEY_HEADER,
  createFakeUpstream,
  type FakeUpstreamOptions,
  UPSTREAM_URL,
} from './fake-upstream.js';

const apiKey: UpstreamCredential = { type: 'api_key', headers: { [API_KEY_HEADER]: API_KEY } };
const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';

function setup(options: FakeUpstreamOptions, protocolVersion?: string | null) {
  const upstream = createFakeUpstream({ requiredKey: API_KEY, ...options });
  const target: UpstreamTarget = { url: UPSTREAM_URL, credential: apiKey, fetch: upstream.fetch, protocolVersion };
  return { upstream, target };
}

/** The revision each request declared in its MCP-Protocol-Version header (null for the handshake). */
const declaredVersions = (requests: Headers[]) => requests.map((headers) => headers.get('mcp-protocol-version'));

async function failure(promise: Promise<unknown>): Promise<UpstreamError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UpstreamError);
  return error as UpstreamError;
}

describe('upstream protocol era selection', () => {
  it('keeps the legacy handshake for an upstream with no stored era, whatever it also supports', async () => {
    for (const era of ['dual', 'legacy'] as const) {
      const { upstream, target } = setup({ era });
      const result = await testConnection(target);
      expect(result.negotiatedVersion).toBe(LEGACY);
      // The handshake, its notification, the standalone stream GET and one tools/list page.
      expect(declaredVersions(upstream.requests)).toEqual([null, LEGACY, LEGACY, LEGACY]);
    }
  });

  it('pins the modern revision when an upstream refuses the legacy handshake naming it', async () => {
    const { upstream, target } = setup({ era: 'modern' });
    const result = await testConnection(target);
    expect(result.negotiatedVersion).toBe(MODERN);
    expect(result.tools.length).toBeGreaterThan(0);
    // The refused handshake, then server/discover and tools/list in the modern era.
    expect(declaredVersions(upstream.requests)).toEqual([null, MODERN, MODERN]);
  });

  it('opens a connection that last negotiated the modern revision in that era, with fewer requests', async () => {
    for (const era of ['modern', 'dual'] as const) {
      const { upstream, target } = setup({ era }, MODERN);
      const result = await callTool(target, { name: 'echo', arguments: { text: 'hi' } });
      expect(result.content).toEqual([{ type: 'text', text: 'hi' }]);
      expect(declaredVersions(upstream.requests)).toEqual([MODERN, MODERN]);
    }
  });

  it('calls a modern-only upstream with no stored era in three requests', async () => {
    const { upstream, target } = setup({ era: 'modern' });
    const result = await callTool(target, { name: 'echo', arguments: { text: 'hi' } });
    expect(result.content).toEqual([{ type: 'text', text: 'hi' }]);
    expect(upstream.requests).toHaveLength(3);
  });

  it('falls back to the legacy handshake when a stored modern era no longer answers', async () => {
    const { upstream, target } = setup({ era: 'legacy' }, MODERN);
    const listed = await listAllTools(target);
    expect(listed.negotiatedVersion).toBe(LEGACY);
    expect(listed.tools).toHaveLength(5);
    expect(declaredVersions(upstream.requests)[0]).toBe(MODERN);
  });

  it('costs one failed discovery when a stored modern era is stale: five requests for a call', async () => {
    const { upstream, target } = setup({ era: 'legacy' }, MODERN);
    await callTool(target, { name: 'echo', arguments: { text: 'x' } });
    // discover (refused), initialize, initialized, the standalone stream GET and the call.
    expect(declaredVersions(upstream.requests)).toEqual([MODERN, null, LEGACY, LEGACY, LEGACY]);
  });

  it('refuses an upstream that shares no revision, naming what it offered', async () => {
    const { target } = setup({ era: { only: ['2099-01-01', `${'x'.repeat(40)}`, '<script>'] } });
    const error = await failure(testConnection(target));
    expect(error.code).toBe('protocol_error');
    expect(error.status).toBe(-32022);
    expect(error.message).toContain('2099-01-01');
    expect(error.message).toContain(SUPPORTED_PROTOCOL_VERSIONS.join(', '));
    // Only short revision tokens from the untrusted refusal reach the message.
    expect(error.message).not.toContain('xxxxxxxxxx');
    expect(error.message).not.toContain('<script>');
  });

  it('does not treat an authentication refusal as an era mismatch', async () => {
    const upstream = createFakeUpstream({ requiredKey: 'another-key', era: 'modern' });
    const target: UpstreamTarget = { url: UPSTREAM_URL, credential: apiKey, fetch: upstream.fetch };
    const error = await failure(testConnection(target));
    expect(error.code).toBe('auth_required');
    expect(upstream.requests).toHaveLength(1);
  });
});

describe('upstream bridging', () => {
  it('drops protocol-reserved result _meta of the upstream hop and keeps vendor keys, in both eras', async () => {
    for (const protocolVersion of [null, MODERN]) {
      const { target } = setup({ era: 'dual' }, protocolVersion);
      const result = await callTool(target, { name: 'hop_meta' });
      expect(result._meta).toEqual({ 'com.example/kept': 'vendor value' });
    }
  });

  it('recognizes reserved _meta keys by the second prefix label, as the specification defines them', () => {
    for (const key of ['io.modelcontextprotocol/serverInfo', 'dev.mcp/x', 'org.modelcontextprotocol.api/y']) {
      expect(isReservedMetaKey(key)).toBe(true);
    }
    for (const key of ['progressToken', 'traceparent', 'tracestate', 'baggage'])
      expect(isReservedMetaKey(key)).toBe(true);
    for (const key of ['com.example.mcp/z', 'best.agentkit/server', 'plain', 'mcp/x']) {
      expect(isReservedMetaKey(key)).toBe(false);
    }
  });

  it('declares no client capabilities or extensions upstream, in either era', async () => {
    for (const protocolVersion of [null, MODERN]) {
      const clientCapabilities: unknown[] = [];
      const callMeta: Array<Record<string, unknown> | undefined> = [];
      const { target } = setup({ era: 'dual', clientCapabilities, callMeta }, protocolVersion);
      await callTool(target, { name: 'echo', arguments: { text: 'x' } });
      expect(clientCapabilities.length).toBeGreaterThan(0);
      for (const declared of clientCapabilities) expect(declared).toEqual({});
      // A call carries nothing but the protocol's own per-request fields.
      for (const meta of callMeta) {
        for (const key of Object.keys(meta ?? {})) expect(isReservedMetaKey(key)).toBe(true);
      }
    }
  });

  it('refuses a 2026 input_required answer instead of asking the gateway for input', async () => {
    const { target } = setup({ era: 'modern' }, MODERN);
    const error = await failure(callTool(target, { name: 'needs_input' }, { timeoutMs: 5000 }));
    expect(['tool_error', 'protocol_error']).toContain(error.code);
  });

  it('mirrors Mcp-Param headers to a 2026 upstream that requires them, within four requests', async () => {
    const seen: Array<string | null> = [];
    const handler = createMcpHandler(
      () => {
        const server = new McpServer({ name: 'headers', version: '1' });
        server.registerTool(
          'region',
          { inputSchema: z.object({ region: z.string().meta({ 'x-mcp-header': 'Region' }) }) },
          async ({ region }) => ({ content: [{ type: 'text', text: region }] }),
        );
        return server;
      },
      { legacy: 'reject' },
    );
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      seen.push(request.headers.get('mcp-method'));
      return handler.fetch(request);
    };
    const target: UpstreamTarget = { url: UPSTREAM_URL, credential: { type: 'none' }, fetch, protocolVersion: MODERN };
    const result = await callTool(target, { name: 'region', arguments: { region: 'eu' } });
    expect(result.content).toEqual([{ type: 'text', text: 'eu' }]);
    expect(seen.length).toBeLessThanOrEqual(4);
  });
});
