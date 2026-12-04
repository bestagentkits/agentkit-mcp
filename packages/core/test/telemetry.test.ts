import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { createOtlpExporter, encodeOtlpTraces } from '../src/telemetry/otlp-exporter.js';
import { createTracer, MAX_ATTRIBUTE_LENGTH, type SpanRecord } from '../src/telemetry/tracer.js';
import { createGatewayHarness, payload } from './gateway/gateway-harness.js';
import { ISSUER, RESOURCE, rpc } from './helpers.js';
import { API_KEY } from './upstream/fake-upstream.js';

const BASE_ENV = { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER };
const ENDPOINT = 'https://otel.test';
const COLLECTOR_KEY = `collector-${crypto.randomUUID()}`;

interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string; boolValue?: boolean; doubleValue?: number };
}
interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number };
}
interface Export {
  url: string;
  headers: Headers;
  body: string;
  spans: OtlpSpan[];
}

/** A fake collector that records every export request. */
function collector(respond: () => Promise<Response> = async () => new Response('{}', { status: 200 })) {
  const exports: Export[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? '');
    const parsed = JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };
    exports.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body,
      spans: parsed.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)),
    });
    return respond();
  }) as typeof fetch;
  return { exports, fetch: fetchImpl };
}

const attr = (span: OtlpSpan | undefined, key: string) => {
  const value = span?.attributes.find((a) => a.key === key)?.value;
  return value?.stringValue ?? (value?.intValue !== undefined ? Number(value.intValue) : value?.boolValue);
};

/** Wait until the background exports of `count` requests have landed. */
async function exportsOf(c: { exports: Export[] }, count: number): Promise<Export[]> {
  for (let i = 0; i < 100 && c.exports.length < count; i++) await new Promise((r) => setTimeout(r, 5));
  return c.exports;
}

describe('telemetry configuration', () => {
  it('is off unless OTEL_EXPORTER_OTLP_ENDPOINT is set', () => {
    expect(parseConfig(BASE_ENV, { version: '1' }).otlp).toBeUndefined();
  });

  it('appends /v1/traces and keeps headers out of serialization', () => {
    const config = parseConfig(
      {
        ...BASE_ENV,
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.test/otlp/',
        OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${COLLECTOR_KEY},x-team=a%20b`,
      },
      { version: '1' },
    );
    expect(config.otlp?.tracesUrl).toBe('https://otel.test/otlp/v1/traces');
    expect(config.otlp?.headers).toEqual({ 'x-api-key': COLLECTOR_KEY, 'x-team': 'a b' });
    expect(JSON.stringify(config)).not.toContain(COLLECTOR_KEY);
  });

  it.each([
    [{ OTEL_EXPORTER_OTLP_HEADERS: 'x=1' }, 'OTEL_EXPORTER_OTLP_ENDPOINT is empty'],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel.test' }, 'must use https'],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: 'not a url' }, 'absolute URL'],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: `https://otel.test/?key=${COLLECTOR_KEY}` }, 'query'],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: COLLECTOR_KEY }, 'entry 1'],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: `ok=1,x=${COLLECTOR_KEY}%0d` }, 'entry 2'],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: `host=${COLLECTOR_KEY}` }, 'exporter owns'],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: 'a=1,A=2' }, 'repeats'],
  ])('refuses %o without echoing values', (env, message) => {
    let error: unknown;
    try {
      parseConfig({ ...BASE_ENV, ...env }, { version: '1' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(message);
    expect((error as Error).message).not.toContain(COLLECTOR_KEY);
  });

  it('allows plain http on loopback', () => {
    const config = parseConfig({ ...BASE_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' }, { version: '1' });
    expect(config.otlp?.tracesUrl).toBe('http://127.0.0.1:4318/v1/traces');
  });
});

describe('tracer', () => {
  function capture() {
    const batches: SpanRecord[][] = [];
    return { batches, exporter: { export: async (spans: readonly SpanRecord[]) => void batches.push([...spans]) } };
  }

  it('exports one batch per trace with parent links and deferred attributes', async () => {
    const { batches, exporter } = capture();
    let clock = 1000;
    const trace = createTracer({ exporter, now: () => clock }).startTrace('POST /mcp', { a: 1 });
    const child = trace.startSpan('upstream call_tool', 'client');
    trace.defer(Promise.resolve().then(() => child.setAttribute('late', 'yes')));
    clock = 1500;
    child.end('ok');
    trace.root.end();
    await Promise.all([trace.finish(), trace.finish()]);
    expect(batches).toHaveLength(1);
    const [root, span] = batches[0] ?? [];
    expect(root?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(span?.parentSpanId).toBe(root?.spanId);
    expect(span).toMatchObject({
      kind: 'client',
      startMs: 1000,
      endMs: 1500,
      status: 'ok',
      attributes: { late: 'yes' },
    });
  });

  it('bounds the batch, closes open spans and cuts long values', async () => {
    const { batches, exporter } = capture();
    const trace = createTracer({ exporter, maxSpans: 3 }).startTrace('root');
    for (let i = 0; i < 5; i++) trace.startSpan(`s${i}`, 'internal', { long: 'x'.repeat(1000) });
    await trace.finish();
    const spans = batches[0] ?? [];
    expect(spans).toHaveLength(3);
    expect(spans[0]?.attributes).toMatchObject({
      'gateway.telemetry.dropped_spans': 3,
      'gateway.span.unfinished': true,
    });
    expect(String(spans[1]?.attributes.long).length).toBe(MAX_ATTRIBUTE_LENGTH);
    // A span started after the export began is dropped rather than exported twice.
    trace.startSpan('late', 'internal').end();
    await trace.finish();
    expect(batches).toHaveLength(1);
  });

  it('never rejects when the exporter throws', async () => {
    const trace = createTracer({
      exporter: {
        export: async () => {
          throw new Error('boom');
        },
      },
    }).startTrace('root');
    await expect(trace.finish()).resolves.toBeUndefined();
  });
});

describe('OTLP/HTTP JSON exporter', () => {
  const span: SpanRecord = {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'GET /api/v1/policies',
    kind: 'server',
    startMs: 1700000000123,
    endMs: 1700000000456,
    status: 'error',
    attributes: { 'http.response.status_code': 503, ok: false, ratio: 0.5, route: '/x' },
  };

  it('encodes spans in the OTLP JSON mapping', () => {
    const body = encodeOtlpTraces([span], { 'service.name': 'agentkit-mcp' });
    const encoded = body.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(body.resourceSpans[0]?.resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'agentkit-mcp' } },
    ]);
    expect(encoded).toEqual({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      name: 'GET /api/v1/policies',
      kind: 2,
      startTimeUnixNano: '1700000000123000000',
      endTimeUnixNano: '1700000000456000000',
      attributes: [
        { key: 'http.response.status_code', value: { intValue: '503' } },
        { key: 'ok', value: { boolValue: false } },
        { key: 'ratio', value: { doubleValue: 0.5 } },
        { key: 'route', value: { stringValue: '/x' } },
      ],
      status: { code: 2 },
    });
  });

  it('posts JSON with the configured headers and a timeout', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const exporter = createOtlpExporter({
      url: `${ENDPOINT}/v1/traces`,
      headers: { 'x-api-key': COLLECTOR_KEY },
      resource: {},
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push({ url, ...(init ? { init } : {}) });
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    await exporter.export([span]);
    await exporter.export([]);
    expect(seen).toHaveLength(1);
    const headers = new Headers(seen[0]?.init?.headers);
    expect(seen[0]?.url).toBe(`${ENDPOINT}/v1/traces`);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-api-key')).toBe(COLLECTOR_KEY);
    expect(seen[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('swallows failures and logs them by status or name, at most once a minute', async () => {
    const warnings: string[] = [];
    let clock = 0;
    let mode: 'reject' | 'status' = 'reject';
    const exporter = createOtlpExporter({
      url: `${ENDPOINT}/v1/traces`,
      headers: { 'x-api-key': COLLECTOR_KEY },
      resource: {},
      now: () => clock,
      warn: (message) => warnings.push(message),
      fetch: (async () => {
        if (mode === 'reject') throw new TypeError(`connect failed ${COLLECTOR_KEY}`);
        return new Response('nope', { status: 500 });
      }) as typeof fetch,
    });
    await expect(exporter.export([span])).resolves.toBeUndefined();
    await exporter.export([span]);
    clock = 61_000;
    mode = 'status';
    await exporter.export([span]);
    expect(warnings).toEqual(['telemetry export failed: TypeError', 'telemetry export failed: HTTP 500']);
  });
});

describe('gateway tracing', () => {
  const SECRET_ARGUMENT = `argument-${crypto.randomUUID()}`;
  const CLIENT_IP = '203.0.113.77';

  async function traced(respond?: () => Promise<Response>) {
    const c = collector(respond);
    const h = await createGatewayHarness(
      { OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${COLLECTOR_KEY}` },
      {},
      { otlpFetch: c.fetch },
    );
    return { c, h };
  }

  it('exports nothing when telemetry is off', async () => {
    const c = collector();
    const h = await createGatewayHarness({}, {}, { otlpFetch: c.fetch });
    const manager = await h.token('mcp:manage');
    expect((await h.addConnection(manager)).status).toBe(201);
    const client = await h.mcp(await h.token('mcp:invoke'));
    await client.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
    });
    await client.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(c.exports).toEqual([]);
  });

  it('traces an MCP tool call with an upstream child span and no private content', async () => {
    const { c, h } = await traced();
    const manager = await h.token('mcp:manage');
    const added = await h.addConnection(manager);
    const connectionId = added.json.connection.id as string;
    const invoker = await h.token('mcp:invoke');
    const before = (await exportsOf(c, 1)).length;

    const res = await h.fetchApp(RESOURCE, {
      ...rpc('tools/call', {
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { text: SECRET_ARGUMENT } },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      }),
      headers: {
        ...rpc('tools/call').headers,
        authorization: `Bearer ${invoker}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'mcp_call_tool',
        'cf-connecting-ip': CLIENT_IP,
      },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(SECRET_ARGUMENT);
    const exported = (await exportsOf(c, before + 1)).slice(before);
    expect(exported).toHaveLength(1);
    const call = exported[0] as Export;
    expect(call.url).toBe(`${ENDPOINT}/v1/traces`);
    expect(call.headers.get('x-api-key')).toBe(COLLECTOR_KEY);

    const root = call.spans.find((span) => !span.parentSpanId);
    const upstream = call.spans.find((span) => span.name === 'upstream call_tool echo');
    expect(root?.name).toBe('POST /mcp');
    expect(root?.kind).toBe(2);
    expect(attr(root, 'mcp.method.name')).toBe('tools/call');
    expect(attr(root, 'mcp.protocol.version')).toBe('2026-07-28');
    expect(attr(root, 'http.response.status_code')).toBe(200);
    expect(upstream?.parentSpanId).toBe(root?.spanId);
    expect(upstream?.kind).toBe(3);
    expect(attr(upstream, 'gen_ai.tool.name')).toBe('echo');
    expect(attr(upstream, 'gateway.outcome')).toBe('success');
    expect(attr(upstream, 'gateway.connection.hash')).toMatch(/^[0-9a-f]{16}$/);
    expect(Number(attr(upstream, 'gateway.upstream.response_bytes'))).toBeGreaterThan(0);
    expect(BigInt(upstream?.endTimeUnixNano ?? 0)).toBeGreaterThanOrEqual(BigInt(upstream?.startTimeUnixNano ?? 0));

    for (const forbidden of [SECRET_ARGUMENT, invoker, manager, API_KEY, CLIENT_IP, connectionId, 'user-1']) {
      expect(call.body).not.toContain(forbidden);
    }
  });

  it('traces a legacy-era tool call the same way', async () => {
    const { c, h } = await traced();
    await h.addConnection(await h.token('mcp:manage'));
    const before = (await exportsOf(c, 1)).length;
    const res = await h.fetchApp(RESOURCE, {
      ...rpc('tools/call', {
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'x' } },
      }),
      headers: {
        ...rpc('tools/call').headers,
        authorization: `Bearer ${await h.token('mcp:invoke')}`,
        'mcp-protocol-version': '2025-11-25',
      },
    });
    expect(res.status).toBe(200);
    await res.text();
    const call = (await exportsOf(c, before + 1))[before] as Export;
    expect(call.spans.map((span) => span.name)).toEqual(['POST /mcp', 'upstream call_tool echo']);
    expect(attr(call.spans[0], 'mcp.protocol.version')).toBe('2025-11-25');
  });

  it('traces management requests by route template, with test and refresh spans', async () => {
    const { c, h } = await traced();
    const manager = await h.token('mcp:manage');
    const added = await h.addConnection(manager);
    expect(added.status).toBe(201);
    const id = added.json.connection.id as string;
    expect((await h.api('GET', `/connections/${id}`, manager)).status).toBe(200);
    expect((await h.api('GET', '/connections/missing', manager)).status).toBe(404);
    const [create, read, missing] = await exportsOf(c, 3);
    expect(create?.spans.map((span) => span.name)).toEqual([
      'POST /api/v1/connections',
      'upstream test',
      'upstream refresh',
    ]);
    expect(attr(create?.spans[0], 'http.response.status_code')).toBe(201);
    expect(attr(create?.spans[2], 'gateway.outcome')).toBe('success');
    expect(read?.spans[0]?.name).toBe('GET /api/v1/connections/:id');
    expect(attr(read?.spans[0], 'http.route')).toBe('/api/v1/connections/:id');
    expect(attr(missing?.spans[0], 'http.response.status_code')).toBe(404);
    for (const exported of [create, read]) expect(exported?.body).not.toContain(id);
  });

  it('records an upstream failure code on the span', async () => {
    const { c, h } = await traced();
    const manager = await h.token('mcp:manage');
    const added = await h.addConnection(manager);
    const id = added.json.connection.id as string;
    const patched = await h.api('PATCH', `/connections/${id}`, manager, {
      credential: { type: 'api_key', headers: { 'X-Api-Key': 'synthetic-wrong-key' } },
    });
    expect(patched.json.error.code).toBe('auth_required');
    const exported = await exportsOf(c, 2);
    expect(exported[1]?.spans[0]?.name).toBe('PATCH /api/v1/connections/:id');
    const span = exported[1]?.spans.find((s) => s.name === 'upstream test');
    expect(attr(span, 'gateway.outcome')).toBe('auth_required');
    expect(attr(span, 'error.type')).toBe('auth_required');
    expect(span?.status.code).toBe(2);
  });

  it('never fails or delays a request when the collector is down', async () => {
    for (const respond of [
      async () => {
        throw new TypeError('collector unreachable');
      },
      async () => new Response('down', { status: 503 }),
      () => new Promise<Response>(() => undefined),
    ]) {
      const { c, h } = await traced(respond);
      const manager = await h.token('mcp:manage');
      const listed = await h.api('GET', '/policies', manager);
      expect(listed.status).toBe(200);
      const client = await h.mcp(await h.token('skills:read'));
      const info = await client.callTool({ name: 'server_info', arguments: {} });
      expect(payload(info).name).toBe('agentkit-mcp');
      await client.close();
      expect((await exportsOf(c, 1)).length).toBeGreaterThan(0);
    }
  });
});
