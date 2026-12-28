import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { TokenVerificationUnavailableError } from '../src/auth/verifier.js';
import { parseConfig } from '../src/config.js';
import { createGatewayApp } from '../src/http-app.js';
import { BUILTIN_SKILL_FILES, createStaticSkillProvider } from '../src/index.js';
import { createGatewayModule } from '../src/modules/gateway/index.js';
import { wrapResourceUri } from '../src/modules/gateway/resource-uris.js';
import type { GatewayModule } from '../src/modules/module.js';
import { finishTraceWithResponse } from '../src/telemetry/instrument.js';
import { createOtlpExporter, encodeOtlpTraces } from '../src/telemetry/otlp-exporter.js';
import { createTracer, MAX_ATTRIBUTE_LENGTH, type SpanRecord } from '../src/telemetry/tracer.js';
import { createGatewayHarness, KEYRING, payload } from './gateway/gateway-harness.js';
import { createTestApp, ISSUER, RESOURCE, rpc } from './helpers.js';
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
    expect(config.otlp?.unauthenticatedSampleRatio).toBe(0);
  });

  it('turns metrics on only with OTEL_METRICS_EXPORTER=otlp, next to the traces endpoint', () => {
    const on = parseConfig(
      { ...BASE_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.test/otlp', OTEL_METRICS_EXPORTER: 'otlp' },
      { version: '1' },
    );
    expect(on.otlp?.metricsUrl).toBe('https://otel.test/otlp/v1/metrics');
    expect(parseConfig({ ...BASE_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }, { version: '1' }).otlp?.metricsUrl).toBe(
      undefined,
    );
    // Unsupported values and otlp without an endpoint are ignored with a warning, never a startup failure.
    expect(parseConfig({ ...BASE_ENV, OTEL_METRICS_EXPORTER: 'otlp' }, { version: '1' }).otlp).toBeUndefined();
    expect(
      parseConfig(
        { ...BASE_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_METRICS_EXPORTER: 'prometheus' },
        { version: '1' },
      ).otlp?.metricsUrl,
    ).toBeUndefined();
  });

  it('reads the unauthenticated sample ratio', () => {
    const config = parseConfig(
      { ...BASE_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '0.25' },
      { version: '1' },
    );
    expect(config.otlp?.unauthenticatedSampleRatio).toBe(0.25);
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
    [{ OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '0.5' }, 'OTEL_EXPORTER_OTLP_ENDPOINT is empty'],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '2' }, 'from 0 to 1'],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_UNAUTHENTICATED_SAMPLE_RATIO: 'all' }, 'from 0 to 1'],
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
    const trace = createTracer({ exporter, now: () => clock, unauthenticatedSampleRatio: 1 }).startTrace('POST /mcp', {
      a: 1,
    });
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
    const trace = createTracer({ exporter, maxSpans: 3, unauthenticatedSampleRatio: 1 }).startTrace('root');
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
      unauthenticatedSampleRatio: 1,
    }).startTrace('root');
    await expect(trace.finish()).resolves.toBeUndefined();
  });

  it('continues a valid inbound traceparent and names outbound parents with the sampled flag', async () => {
    const batches: SpanRecord[][] = [];
    const tracer = createTracer({
      exporter: { export: async (s) => void batches.push([...s]) },
      unauthenticatedSampleRatio: 0,
    });
    const trace = tracer.startTrace('root');
    const early = trace.startSpan('authorize', 'internal');
    early.end();
    expect(trace.continueFrom('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBe(false);
    expect(trace.continueFrom('01-0af7651916cd43dd8448eb211c80319c-00f067aa0ba902b7-01')).toBe(false);
    expect(trace.continueFrom('00-0af7651916cd43dd8448eb211c80319c-00f067aa0ba902b7-00')).toBe(true);
    expect(trace.continueFrom('00-11111111111111111111111111111111-2222222222222222-01')).toBe(false);
    const child = trace.startSpan('upstream', 'client');
    expect(child.traceparent()).toMatch(/^00-0af7651916cd43dd8448eb211c80319c-[0-9a-f]{16}-00$/);
    trace.markAuthenticated();
    expect(child.traceparent()?.endsWith('-01')).toBe(true);
    child.end();
    trace.root.end();
    await trace.finish();
    const [batch] = batches;
    expect(new Set(batch?.map((span) => span.traceId))).toEqual(new Set(['0af7651916cd43dd8448eb211c80319c']));
    expect(batch?.[0]?.parentSpanId).toBe('00f067aa0ba902b7');
  });

  it('exports an unauthenticated trace only inside the sample', async () => {
    const { batches, exporter } = capture();
    const none = createTracer({ exporter, unauthenticatedSampleRatio: 0 });
    await none.startTrace('anonymous').finish();
    expect(batches).toHaveLength(0);
    const signedIn = none.startTrace('authenticated');
    signedIn.markAuthenticated();
    await signedIn.finish();
    expect(batches.map((batch) => batch[0]?.name)).toEqual(['authenticated']);

    const draws = [0.05, 0.5];
    const tenth = createTracer({ exporter, unauthenticatedSampleRatio: 0.1, random: () => draws.shift() ?? 1 });
    await tenth.startTrace('sampled').finish();
    await tenth.startTrace('not sampled').finish();
    expect(batches.map((batch) => batch[0]?.name)).toEqual(['authenticated', 'sampled']);
    expect(() => createTracer({ exporter, unauthenticatedSampleRatio: 1.5 })).toThrow(RangeError);
  });

  it('always exports an unauthenticated trace whose root span ended as an error', async () => {
    const { batches, exporter } = capture();
    const tracer = createTracer({ exporter, unauthenticatedSampleRatio: 0 });
    const failed = tracer.startTrace('failed');
    failed.root.end('error');
    await failed.finish();
    const answered = tracer.startTrace('answered');
    answered.root.end('ok');
    await answered.finish();
    expect(batches.map((batch) => batch[0]?.name)).toEqual(['failed']);
  });
});

describe('trace completion', () => {
  function pendingTrace() {
    const batches: SpanRecord[][] = [];
    const tracer = createTracer({
      exporter: { export: async (spans) => void batches.push([...spans]) },
      unauthenticatedSampleRatio: 1,
    });
    const background: Promise<unknown>[] = [];
    return {
      batches,
      background,
      trace: tracer.startTrace('GET /x'),
      hand: (work: Promise<unknown>) => void background.push(work),
    };
  }

  it('exports a buffered response whose body is never read', async () => {
    const { batches, background, trace, hand } = pendingTrace();
    const response = finishTraceWithResponse(trace, Response.json({ ok: true }), hand);
    await Promise.all(background);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.[0]?.attributes['http.response.status_code']).toBe(200);
    expect(response.bodyUsed).toBe(false);
  });

  it('exports a streamed response when it ends or is cancelled, not before', async () => {
    for (const consume of [(r: Response) => r.text(), (r: Response) => r.body?.cancel()]) {
      const { batches, background, trace, hand } = pendingTrace();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: message\ndata: {}\n\n'));
          controller.close();
        },
      });
      const response = finishTraceWithResponse(
        trace,
        new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
        hand,
      );
      await new Promise((r) => setTimeout(r, 5));
      expect(batches).toHaveLength(0);
      await consume(response);
      await Promise.all(background);
      expect(batches).toHaveLength(1);
    }
  });
});

describe('trace completion of a dropped streamed body', () => {
  it('finishes the trace when the registry reports the unread body collected', async () => {
    // Capture the registry the module creates instead of waiting on the garbage collector.
    const registered: { target: object; held: () => void }[] = [];
    let collect: ((held: () => void) => void) | undefined;
    class CapturingRegistry {
      constructor(callback: (held: () => void) => void) {
        collect = callback;
      }
      register(target: object, held: () => void) {
        registered.push({ target, held });
      }
    }
    vi.stubGlobal('FinalizationRegistry', CapturingRegistry);
    vi.resetModules();
    try {
      const fresh = await import('../src/telemetry/instrument.js');
      const tracer = await import('../src/telemetry/tracer.js');
      const batches: SpanRecord[][] = [];
      const trace = tracer
        .createTracer({
          exporter: { export: async (spans) => void batches.push([...spans]) },
          unauthenticatedSampleRatio: 1,
        })
        .startTrace('POST /mcp');
      const background: Promise<unknown>[] = [];
      const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) });
      const response = fresh.finishTraceWithResponse(
        trace,
        new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
        (work) => void background.push(work),
      );
      expect(registered).toHaveLength(1);
      expect(registered[0]?.target).toBe(response.body);
      await new Promise((r) => setTimeout(r, 5));
      expect(batches).toHaveLength(0);
      collect?.(registered[0]?.held as () => void);
      await Promise.all(background);
      expect(batches).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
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
    expect(call.spans.map((span) => span.name).filter((name) => name !== 'upstream request')).toEqual([
      'POST /mcp',
      'authorize',
      'catalog lookup',
      'policy invoke',
      'upstream call_tool echo',
    ]);
    const named = (name: string) => call.spans.find((span) => span.name === name);
    expect(attr(call.spans[0], 'mcp.protocol.version')).toBe('2025-11-25');
    expect(attr(named('authorize'), 'gateway.auth.outcome')).toBe('authenticated');
    expect(attr(named('catalog lookup'), 'gateway.step.outcome')).toBe('found');
    expect(attr(named('policy invoke'), 'gateway.policy.effect')).toBe('allow');
    expect(typeof attr(named('policy invoke'), 'gateway.policy.reason')).toBe('string');
    // Each upstream HTTP request is a child of the upstream span, numbered in order; none is a metric operation.
    const upstream = named('upstream call_tool echo');
    const attempts = call.spans.filter((span) => span.name === 'upstream request');
    expect(attempts.length).toBeGreaterThan(0);
    for (const [index, attempt] of attempts.entries()) {
      expect(attempt.parentSpanId).toBe(upstream?.spanId);
      expect(Number(attr(attempt, 'gateway.upstream.attempt'))).toBe(index + 1);
      expect(attr(attempt, 'mcp.method.name')).toBeUndefined();
    }
    expect(attempts.map((attempt) => attr(attempt, 'gateway.upstream.rpc_method'))).toContain('tools/call');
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
    expect(create?.spans.map((span) => span.name).filter((name) => name !== 'upstream request')).toEqual([
      'POST /api/v1/connections',
      'authorize',
      'upstream test',
      'upstream refresh',
    ]);
    expect(attr(create?.spans[0], 'http.response.status_code')).toBe(201);
    expect(
      attr(
        create?.spans.find((span) => span.name === 'upstream refresh'),
        'gateway.outcome',
      ),
    ).toBe('success');
    expect(read?.spans[0]?.name).toBe('GET /api/v1/connections/:id');
    expect(attr(read?.spans[0], 'http.route')).toBe('/api/v1/connections/:id');
    expect(attr(missing?.spans[0], 'http.response.status_code')).toBe(404);
    for (const exported of [create, read]) expect(exported?.body).not.toContain(id);
  });

  it('labels the catalog routes by template and traces a federated resource read with an upstream span', async () => {
    const c = collector();
    const h = await createGatewayHarness(
      { OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT },
      {},
      { otlpFetch: c.fetch, content: {} },
    );
    const manager = await h.token('mcp:manage');
    const added = await h.addConnection(manager);
    expect(added.status).toBe(201);
    const id = added.json.connection.id as string;
    // New content waits for approval; approve it in storage so no extra request is traced.
    await h.db.prepare("UPDATE catalog_items SET approved_fingerprint = fingerprint, state = 'active'").run();
    expect((await h.api('GET', `/resources?connectionId=${id}`, manager)).status).toBe(200);
    expect((await h.api('GET', '/prompts', manager)).status).toBe(200);
    const listed = await exportsOf(c, 3);
    expect(listed.slice(1, 3).map((e) => e.spans[0]?.name)).toEqual(['GET /api/v1/resources', 'GET /api/v1/prompts']);
    for (const exported of listed) expect(exported.body).not.toContain(id);

    const res = await h.fetchApp(RESOURCE, {
      ...rpc('resources/read', { uri: wrapResourceUri('upstream', 'file:///notes/readme.md') }),
      headers: {
        ...rpc('resources/read').headers,
        authorization: `Bearer ${await h.token('mcp:discover mcp:invoke')}`,
        'mcp-protocol-version': '2025-11-25',
      },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('text of file:///notes/readme.md');
    const read = (await exportsOf(c, 4))[3] as Export;
    expect(read.spans.map((span) => span.name).filter((name) => name !== 'upstream request')).toEqual([
      'POST /mcp',
      'authorize',
      'upstream read_resource',
    ]);
    const upstream = read.spans[2];
    expect(attr(upstream, 'mcp.method.name')).toBe('resources/read');
    expect(attr(upstream, 'gateway.outcome')).toBe('success');
    expect(Number(attr(upstream, 'gateway.upstream.response_bytes'))).toBeGreaterThan(0);
    expect(read.body).not.toContain('readme.md');
    expect(read.body).not.toContain(API_KEY);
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

  async function anonymousRequests(h: Awaited<ReturnType<typeof createGatewayHarness>>) {
    const statuses: number[] = [];
    for (const [url, init] of [
      ['https://gw.test/api/v1/capabilities', {}],
      ['https://gw.test/api/v1/not-a-route', {}],
      ['https://gw.test/api/v1/policies', {}],
      [RESOURCE, rpc('tools/list')],
    ] as const) {
      const res = await h.fetchApp(url, init);
      statuses.push(res.status);
      await res.text();
    }
    expect(statuses).toEqual([200, 401, 401, 401]);
  }

  it('exports nothing for requests that resolve no principal, by default', async () => {
    const { c, h } = await traced();
    await anonymousRequests(h);
    await new Promise((r) => setTimeout(r, 30));
    expect(c.exports).toEqual([]);
    const listed = await h.api('GET', '/policies', await h.token('mcp:manage'));
    expect(listed.status).toBe(200);
    const [exported] = await exportsOf(c, 1);
    expect(exported?.spans[0]?.name).toBe('GET /api/v1/policies');
  });

  it('exports the configured sample of unauthenticated requests', async () => {
    const c = collector();
    const h = await createGatewayHarness(
      { OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '1' },
      {},
      { otlpFetch: c.fetch },
    );
    await anonymousRequests(h);
    const exported = await exportsOf(c, 4);
    expect(exported.map((e) => e.spans[0]?.name)).toEqual([
      'GET /api/v1/capabilities',
      'GET unmatched',
      'GET /api/v1/policies',
      'POST /mcp',
    ]);
    expect(attr(exported[3]?.spans[0], 'http.response.status_code')).toBe(401);
  });

  it('labels a route registered with app.all by its template', async () => {
    const c = collector();
    const things: GatewayModule = {
      id: 'things',
      description: 'things module',
      scopes: [],
      available: () => ({ ok: true }),
      registerRoutes(app, services) {
        app.all('/api/v1/things/:id', async (ctx) => {
          const principal = await services.authenticate(ctx.req.raw);
          return principal instanceof Response ? principal : ctx.json({ ok: true });
        });
      },
    };
    const { issuer, fetchApp } = await createTestApp(
      { MODULES: 'things', OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT },
      { modules: [things], otlpFetch: c.fetch },
    );
    const res = await fetchApp('https://gw.test/api/v1/things/thing-42', {
      method: 'PUT',
      headers: { authorization: `Bearer ${await issuer.sign({ scope: 'skills:read' })}` },
    });
    expect(res.status).toBe(200);
    const [exported] = await exportsOf(c, 1);
    expect(exported?.spans[0]?.name).toBe('PUT /api/v1/things/:id');
    expect(attr(exported?.spans[0], 'http.route')).toBe('/api/v1/things/:id');
    expect(exported?.body).not.toContain('thing-42');
  });

  it.each([false, true])(
    'names a trace after the route that answered, not a later catch-all (own error handler: %s)',
    async (ownErrorHandler) => {
      const things: GatewayModule = {
        id: 'things',
        description: 'things module',
        scopes: [],
        available: () => ({ ok: true }),
        registerRoutes(app, services) {
          const api = new Hono();
          api.use('*', async (ctx, next) => {
            const principal = await services.authenticate(ctx.req.raw);
            if (principal instanceof Response) return principal;
            if (ctx.req.header('x-refuse')) return ctx.json({ error: 'refused' }, 403);
            await next();
          });
          api.get('/search', (ctx) => ctx.json({ ok: true }));
          api.get('/:id', (ctx) => ctx.json({ ok: true }));
          api.on(['PUT', 'DELETE'], '/:id/parts/:part', (ctx) => ctx.json({ ok: true }));
          api.all('/:id/any', (ctx) => ctx.json({ ok: true }));
          api.all('*', (ctx) => ctx.json({ error: 'not_found' }, 404));
          // With an error handler of its own, Hono wraps every handler of the mounted sub-app.
          if (ownErrorHandler) api.onError((_error, ctx) => ctx.json({ error: 'internal' }, 500));
          app.route('/api/v1/things', api);
        },
      };
      const c = collector();
      const { issuer, fetchApp } = await createTestApp(
        { MODULES: 'things', OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT },
        { modules: [things], otlpFetch: c.fetch },
      );
      const authorization = `Bearer ${await issuer.sign({ scope: 'skills:read' })}`;
      const cases = [
        { method: 'GET', path: '/thing-42', status: 200, route: '/:id' },
        { method: 'GET', path: '/search', status: 200, route: '/search' },
        { method: 'DELETE', path: '/thing-42/parts/part-7', status: 200, route: '/:id/parts/:part' },
        { method: 'PATCH', path: '/thing-42/any', status: 200, route: '/:id/any' },
        { method: 'GET', path: '/thing-42/no-such', status: 404, route: '/*' },
        // Refused by middleware: named after the route it was headed for, never the middleware.
        { method: 'GET', path: '/thing-42', status: 403, route: '/:id', headers: { 'x-refuse': '1' } },
      ];
      for (const { method, path, status, headers } of cases) {
        const res = await fetchApp(`https://gw.test/api/v1/things${path}`, {
          method,
          headers: { authorization, ...headers },
        });
        expect(res.status).toBe(status);
      }
      const exported = await exportsOf(c, cases.length);
      expect(exported.map((e) => [e.spans[0]?.name, attr(e.spans[0], 'http.route')])).toEqual(
        cases.map(({ method, route }) => [`${method} /api/v1/things${route}`, `/api/v1/things${route}`]),
      );
      for (const { body } of exported) expect(body).not.toMatch(/thing-42|part-7|no-such/);
    },
  );

  it('exports server failures given before authentication with the default ratio', async () => {
    const c = collector();
    const brokenDb = {
      prepare: () => {
        throw new Error('database unreachable');
      },
      batch: async () => {
        throw new Error('database unreachable');
      },
    } as never;
    const storageDown = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT },
      { db: brokenDb, modules: [createGatewayModule()], otlpFetch: c.fetch },
    );
    const guarded = await storageDown.fetchApp('https://gw.test/api/v1/policies');
    expect(guarded.status).toBe(503);
    await guarded.text();

    const keysDown = createGatewayApp({
      config: parseConfig({ ...BASE_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }, { version: '1' }),
      skills: await createStaticSkillProvider(BUILTIN_SKILL_FILES),
      verifyAccessToken: async () => {
        throw new TokenVerificationUnavailableError('key set unreachable');
      },
      otlpFetch: c.fetch,
    });
    const verifying = await keysDown.fetch(
      new Request(RESOURCE, {
        ...rpc('tools/list'),
        headers: { ...rpc('tools/list').headers, authorization: 'Bearer t' },
      }),
    );
    expect(verifying.status).toBe(503);
    await verifying.text();

    const exported = await exportsOf(c, 2);
    expect(exported.map((e) => [e.spans[0]?.name, attr(e.spans[0], 'http.response.status_code')])).toEqual([
      ['GET /api/v1/policies', 503],
      ['POST /mcp', 503],
    ]);
    expect(exported.every((e) => e.spans[0]?.status.code === 2)).toBe(true);
  });

  it('hands the export of a request whose handler threw to waitUntil', async () => {
    const c = collector();
    const config = parseConfig(
      {
        ...BASE_ENV,
        OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT,
        // The malformed token below never resolves a principal; sample it so its trace is exported.
        OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '1',
      },
      { version: '1' },
    );
    const app = createGatewayApp({
      config,
      skills: await createStaticSkillProvider(BUILTIN_SKILL_FILES),
      // A verifier answering with a malformed AuthInfo makes the handler throw outside the MCP SDK.
      verifyAccessToken: async (token) => ({
        token,
        clientId: 'client-1',
        scopes: undefined as unknown as string[],
        expiresAt: Math.floor(Date.now() / 1000) + 600,
        resource: new URL(RESOURCE),
      }),
      otlpFetch: c.fetch,
    });
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (work: Promise<unknown>) => void pending.push(work), passThroughOnException() {} };
    const res = await app.fetch(
      new Request(RESOURCE, {
        ...rpc('tools/list'),
        headers: { ...rpc('tools/list').headers, authorization: 'Bearer t' },
      }),
      {},
      ctx as never,
    );
    expect(res.status).toBe(500);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(c.exports).toHaveLength(1);
    expect(attr(c.exports[0]?.spans[0], 'error.type')).toBe('TypeError');
    expect(c.exports[0]?.spans[0]?.status.code).toBe(2);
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
