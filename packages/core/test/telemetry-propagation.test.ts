import { describe, expect, it } from 'vitest';
import { OPERATION_DURATION_BUCKETS } from '../src/telemetry/otlp-exporter.js';
import { createGatewayHarness } from './gateway/gateway-harness.js';
import { RESOURCE, rpc } from './helpers.js';

const ENDPOINT = 'https://otel.test';
const INBOUND_TRACE = '0af7651916cd43dd8448eb211c80319c';
const INBOUND_PARENT = 'b7ad6b7169203331';
const BAGGAGE = `user=${crypto.randomUUID()}`;

interface Posted {
  url: string;
  body: string;
}

/** A collector that keeps every export body, traces and metrics alike. */
function collector() {
  const posted: Posted[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    posted.push({ url: String(input), body: String(init?.body ?? '') });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return { posted, fetch: fetchImpl };
}

async function settle(posted: Posted[], count: number) {
  for (let i = 0; i < 100 && posted.length < count; i++) await new Promise((r) => setTimeout(r, 5));
}

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;
/** Mints a token for `scope`; a person's token by default. */
type Sign = (h: Harness, scope: string) => Promise<string>;

const SERVICE_CLIENT = 'aksvc_TTTTTTTTTTTTTTTTTTTTTT';
const SERVICE_OWNER_ID = `owner-${crypto.randomUUID()}`;
/** A client credentials token as the AgentKit authorization server issues it for this gateway. */
const serviceSign: Sign = (h, scope) =>
  h.issuer.sign(
    {
      sub: SERVICE_CLIENT,
      client_id: SERVICE_CLIENT,
      principal_type: 'service',
      owner_type: 'user',
      owner_id: SERVICE_OWNER_ID,
      scope,
    },
    { expiresIn: '60s' },
  );

async function setup(env: Record<string, string> = {}, sign: Sign = (h, scope) => h.token(scope)) {
  const c = collector();
  const h = await createGatewayHarness({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, ...env }, {}, { otlpFetch: c.fetch });
  expect((await h.addConnection(await sign(h, 'mcp:manage'))).status).toBe(201);
  const invoker = await sign(h, 'mcp:invoke');
  /** A 2026-era mcp_call_tool whose `_meta` carries trace context, with other carriers in headers. */
  const call = async (meta: Record<string, string>, headers: Record<string, string> = {}) => {
    const res = await h.fetchApp(RESOURCE, {
      ...rpc('tools/call', {
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'x' } },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          ...meta,
        },
      }),
      headers: {
        ...rpc('tools/call').headers,
        authorization: `Bearer ${invoker}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'mcp_call_tool',
        ...headers,
      },
    });
    expect(res.status).toBe(200);
    await res.text();
  };
  return { c, h, call, invoker };
}

type Span = { traceId: string; spanId: string; parentSpanId?: string; name: string };
const spansOf = (body: string): Span[] =>
  (JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] }).resourceSpans.flatMap((r) =>
    r.scopeSpans.flatMap((s) => s.spans),
  );

describe('W3C trace context', () => {
  it('continues the trace a request carries in _meta and propagates only traceparent upstream', async () => {
    const { c, h, call } = await setup();
    const before = c.posted.length;
    const sentBefore = h.upstream.requests.length;
    await call(
      { traceparent: `00-${INBOUND_TRACE}-${INBOUND_PARENT}-01`, tracestate: 'vendor=meta', baggage: BAGGAGE },
      { traceparent: '00-11111111111111111111111111111111-2222222222222222-01', baggage: BAGGAGE },
    );
    await settle(c.posted, before + 1);
    const spans = spansOf(c.posted[before]?.body ?? '{}');
    const root = spans.find((span) => span.name === 'POST /mcp');
    const upstream = spans.find((span) => span.name === 'upstream call_tool echo');
    expect(root).toMatchObject({ traceId: INBOUND_TRACE, parentSpanId: INBOUND_PARENT });
    expect(upstream?.traceId).toBe(INBOUND_TRACE);

    const sent = h.upstream.requests.slice(sentBefore);
    expect(sent.length).toBeGreaterThan(0);
    for (const headers of sent) {
      expect(headers.get('traceparent')).toBe(`00-${INBOUND_TRACE}-${upstream?.spanId}-01`);
      expect(headers.get('tracestate')).toBeNull();
      expect(headers.get('baggage')).toBeNull();
    }
    // Baggage is never recorded either.
    expect(c.posted[before]?.body).not.toContain(BAGGAGE);
  });

  it('falls back to the HTTP traceparent header and ignores a malformed one', async () => {
    const { c, call } = await setup();
    let before = c.posted.length;
    await call({}, { traceparent: `00-${INBOUND_TRACE}-${INBOUND_PARENT}-00` });
    await settle(c.posted, before + 1);
    expect(spansOf(c.posted[before]?.body ?? '{}')[0]).toMatchObject({
      traceId: INBOUND_TRACE,
      parentSpanId: INBOUND_PARENT,
    });

    before = c.posted.length;
    await call({ traceparent: 'not-a-traceparent' });
    await settle(c.posted, before + 1);
    const root = spansOf(c.posted[before]?.body ?? '{}')[0];
    expect(root?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root?.traceId).not.toBe(INBOUND_TRACE);
    expect(root?.parentSpanId).toBeUndefined();
  });

  it("continues a service principal's trace without recording its client, owner or token", async () => {
    const { c, h, call, invoker } = await setup({ OTEL_METRICS_EXPORTER: 'otlp' }, serviceSign);
    const before = c.posted.length;
    const sentBefore = h.upstream.requests.length;
    await call({ traceparent: `00-${INBOUND_TRACE}-${INBOUND_PARENT}-01`, baggage: BAGGAGE });
    await settle(c.posted, before + 2);
    const exported = c.posted.slice(before);
    const traces = exported.find((post) => post.url === `${ENDPOINT}/v1/traces`);
    expect(spansOf(traces?.body ?? '{}').find((span) => span.name === 'POST /mcp')).toMatchObject({
      traceId: INBOUND_TRACE,
      parentSpanId: INBOUND_PARENT,
    });
    expect(exported.map((post) => post.url).sort()).toEqual([`${ENDPOINT}/v1/metrics`, `${ENDPOINT}/v1/traces`]);
    for (const post of exported) {
      for (const forbidden of [SERVICE_CLIENT, SERVICE_OWNER_ID, invoker, BAGGAGE]) {
        expect(post.body).not.toContain(forbidden);
      }
    }
    const sent = h.upstream.requests.slice(sentBefore);
    expect(sent.length).toBeGreaterThan(0);
    for (const headers of sent) {
      expect(headers.get('traceparent')).toMatch(new RegExp(`^00-${INBOUND_TRACE}-[0-9a-f]{16}-01$`));
      expect(headers.get('baggage')).toBeNull();
    }
  });

  it('sends no traceparent upstream when telemetry is off', async () => {
    const h = await createGatewayHarness();
    expect((await h.addConnection(await h.token('mcp:manage'))).status).toBe(201);
    expect(h.upstream.requests.every((headers) => headers.get('traceparent') === null)).toBe(true);
  });
});

describe('OTLP metrics', () => {
  it('posts MCP operation duration histograms next to the traces when OTEL_METRICS_EXPORTER=otlp', async () => {
    const { c, call } = await setup({ OTEL_METRICS_EXPORTER: 'otlp' });
    const before = c.posted.length;
    await call({});
    await settle(c.posted, before + 2);
    const metrics = c.posted.slice(before).find((post) => post.url === `${ENDPOINT}/v1/metrics`);
    expect(metrics).toBeDefined();
    const body = JSON.parse(metrics?.body ?? '{}') as {
      resourceMetrics: {
        scopeMetrics: {
          metrics: {
            name: string;
            unit: string;
            histogram: { aggregationTemporality: number; dataPoints: { count: string; explicitBounds: number[] }[] };
          }[];
        }[];
      }[];
    };
    const found = body.resourceMetrics.flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics));
    expect(found.map((metric) => metric.name).sort()).toEqual([
      'mcp.client.operation.duration',
      'mcp.server.operation.duration',
    ]);
    for (const metric of found) {
      expect(metric.unit).toBe('s');
      expect(metric.histogram.aggregationTemporality).toBe(1);
      expect(metric.histogram.dataPoints[0]).toMatchObject({ count: '1', explicitBounds: OPERATION_DURATION_BUCKETS });
    }
    // Tool names, hashed ids and byte counts stay in the traces only.
    for (const absent of ['echo', 'gateway.connection.hash', 'response_bytes']) {
      expect(metrics?.body).not.toContain(absent);
    }
  });

  it('names a random per-instance service.instance.id on every trace and metrics export', async () => {
    const { c, call } = await setup({ OTEL_METRICS_EXPORTER: 'otlp' });
    const before = c.posted.length;
    await call({});
    await call({});
    await settle(c.posted, before + 4);
    type Resource = { resource: { attributes: { key: string; value: { stringValue?: string } }[] } };
    const ids = c.posted.slice(before).map((post) => {
      const body = JSON.parse(post.body) as { resourceSpans?: Resource[]; resourceMetrics?: Resource[] };
      const [resource] = body.resourceSpans ?? body.resourceMetrics ?? [];
      return resource?.resource.attributes.find((attribute) => attribute.key === 'service.instance.id')?.value
        .stringValue;
    });
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('posts no metrics by default', async () => {
    const { c, call } = await setup();
    const before = c.posted.length;
    await call({});
    await settle(c.posted, before + 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(c.posted.slice(before).map((post) => post.url)).toEqual([`${ENDPOINT}/v1/traces`]);
  });
});
