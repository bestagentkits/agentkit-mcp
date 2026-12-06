import { afterEach, describe, expect, it } from 'vitest';
import { configWarnings, egressPolicyOf, parseConfig } from '../src/config.js';
import { type LogLine, logLine, setLogLineSink, writeLog } from '../src/observability/log-line.js';
import { createTelemetryExporter } from '../src/telemetry/instrument.js';
import { createOtlpExporter, type OtlpExporterOptions, type OtlpLimits } from '../src/telemetry/otlp-exporter.js';
import type { SpanRecord } from '../src/telemetry/tracer.js';
import { connectClient, createTestApp, ISSUER, RESOURCE } from './helpers.js';

const BASE_ENV = { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER };
const OPT_IN = { OTEL_EXPORTER_OTLP_ALLOW_PRIVATE_NETWORKS: 'true' };
const ENDPOINT = 'https://otel.test';
// Token-shaped values built at run time, so no secret-looking literal sits in the source.
const COLLECTOR_KEY = btoa(`collector-key:${crypto.randomUUID()}`);
const JWT_LIKE = [
  btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
  btoa(JSON.stringify({ sub: crypto.randomUUID() })),
  btoa(crypto.randomUUID()),
]
  .map((part) => part.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'))
  .join('.');

interface Post {
  url: string;
  init: RequestInit;
  body: string;
}

/** A fake OTLP collector: records every POST and answers with `respond`. */
function fakeCollector(respond: (post: Post) => Promise<Response> = async () => new Response('{}')) {
  const posts: Post[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const post = { url: String(input), init: init ?? {}, body: String(init?.body ?? '') };
    posts.push(post);
    return respond(post);
  }) as typeof fetch;
  return { posts, fetch: fetchImpl, to: (path: string) => posts.filter((post) => post.url.endsWith(path)) };
}

const span = (overrides: Partial<SpanRecord> = {}): SpanRecord => ({
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  name: 'POST /mcp',
  kind: 'server',
  startMs: 1_000,
  endMs: 1_250,
  attributes: { 'mcp.method.name': 'tools/list', 'gateway.outcome': 'success' },
  status: 'ok',
  ...overrides,
});

const line = (correlation: Parameters<typeof logLine>[0]['correlation'] = {}): LogLine =>
  logLine(
    {
      severity: 'error',
      component: 'gateway.scheduled',
      event: 'catalog_refresh_failed',
      outcome: 'error',
      correlation,
    },
    Date.UTC(2026, 0, 1),
  );

function exporter(c: ReturnType<typeof fakeCollector>, options: Partial<OtlpExporterOptions> = {}) {
  return createOtlpExporter({
    url: `${ENDPOINT}/v1/traces`,
    metricsUrl: `${ENDPOINT}/v1/metrics`,
    logsUrl: `${ENDPOINT}/v1/logs`,
    headers: { 'x-api-key': COLLECTOR_KEY },
    resource: { 'service.name': 'agentkit-mcp' },
    fetch: c.fetch,
    warn: () => undefined,
    ...options,
  });
}

describe('OTLP export pipeline', () => {
  it('delivers traces, metrics and logs to the collector and records success', async () => {
    const c = fakeCollector();
    let clock = 5_000;
    const ex = exporter(c, { now: () => clock });
    await ex.export([span()]);
    ex.log(line({ requestId: 'req-1' }));
    clock = 6_000;
    await ex.flush();
    expect(c.posts.map((post) => post.url).sort()).toEqual([
      `${ENDPOINT}/v1/logs`,
      `${ENDPOINT}/v1/metrics`,
      `${ENDPOINT}/v1/traces`,
    ]);
    for (const post of c.posts) {
      expect(new Headers(post.init.headers).get('content-type')).toBe('application/json');
      expect(post.init.redirect).toBe('manual');
    }
    const logs = JSON.parse(c.to('/v1/logs')[0]?.body ?? '{}');
    const record = logs.resourceLogs[0].scopeLogs[0].logRecords[0];
    expect(record.severityNumber).toBe(17);
    expect(record.attributes).toContainEqual({ key: 'gateway.request.id', value: { stringValue: 'req-1' } });
    const metrics = JSON.parse(c.to('/v1/metrics')[0]?.body ?? '{}');
    expect(metrics.resourceMetrics[0].scopeMetrics[0].metrics[0].name).toBe('mcp.server.operation.duration');
    const health = ex.health();
    expect(health.traces).toMatchObject({ enabled: true, lastSuccessAt: 5_000, lastFailureAt: null, dropped: 0 });
    expect(health.logs).toMatchObject({ enabled: true, lastSuccessAt: 6_000, queuePressure: 0 });
  });

  it('queues the metrics of a trace left out of export without sending anything itself', async () => {
    const c = fakeCollector();
    const ex = exporter(c, { logsUrl: undefined });
    await ex.measure([span()]);
    await ex.measure([span()]);
    expect(c.posts).toEqual([]);
    expect(ex.health().metrics.queuePressure).toBeGreaterThan(0);
    await ex.export([span()]);
    const metrics = c.to('/v1/metrics');
    expect(metrics).toHaveLength(1);
    const points = JSON.parse(metrics[0]?.body ?? '{}').resourceMetrics[0].scopeMetrics[0].metrics[0].histogram
      .dataPoints;
    expect(points).toHaveLength(3);
    expect(c.to('/v1/traces')).toHaveLength(1);
  });

  it('sends nothing for a signal that is not configured', async () => {
    const c = fakeCollector();
    const ex = createOtlpExporter({ metricsUrl: `${ENDPOINT}/v1/metrics`, resource: {}, fetch: c.fetch });
    await ex.export([span()]);
    ex.log(line());
    await ex.flush();
    expect(c.posts.map((post) => post.url)).toEqual([`${ENDPOINT}/v1/metrics`]);
    expect(ex.health().traces.enabled).toBe(false);
    expect(ex.health().logs).toMatchObject({ enabled: false, dropped: 0, queuePressure: 0 });
  });

  it('backs off during a collector outage, retries a capped number of times, then drops and counts', async () => {
    let clock = 0;
    const c = fakeCollector(async () => {
      throw new TypeError('connect ECONNREFUSED');
    });
    const ex = exporter(c, {
      metricsUrl: undefined,
      logsUrl: undefined,
      now: () => clock,
      limits: { maxAttempts: 3, baseBackoffMs: 1_000, maxBackoffMs: 4_000 },
    });
    await ex.export([span()]);
    expect(c.posts).toHaveLength(1);
    // Backing off: a flush inside the backoff window sends nothing.
    clock = 500;
    await ex.flush();
    expect(c.posts).toHaveLength(1);
    clock = 1_000;
    await ex.flush();
    clock = 3_000;
    await ex.flush();
    expect(c.posts).toHaveLength(3);
    expect(ex.health().traces).toMatchObject({ lastFailureClass: 'network', lastFailureAt: 3_000, dropped: 1 });
    // The backoff doubles up to its cap: 4 s after the third failure, not 8 s.
    clock = 6_999;
    await ex.export([span()]);
    expect(c.posts).toHaveLength(3);
    clock = 7_000;
    await ex.flush();
    expect(c.posts).toHaveLength(4);
  });

  it('classifies 5xx and 429 as retryable and other 4xx as dropped at once', async () => {
    let status = 503;
    let clock = 0;
    const c = fakeCollector(async () => new Response('busy', { status }));
    const ex = exporter(c, { metricsUrl: undefined, logsUrl: undefined, now: () => clock });
    await ex.export([span()]);
    expect(ex.health().traces).toMatchObject({ lastFailureClass: 'http_5xx', dropped: 0 });
    status = 429;
    clock = 10_000;
    await ex.flush();
    expect(ex.health().traces).toMatchObject({ lastFailureClass: 'http_429', dropped: 0 });
    status = 400;
    clock = 20_000;
    await ex.flush();
    expect(ex.health().traces).toMatchObject({ lastFailureClass: 'http_4xx', dropped: 1 });
  });

  it('gives up on a slow collector at the timeout without holding the caller', async () => {
    const c = fakeCollector(
      (post) =>
        new Promise<Response>((_, reject) => {
          post.init.signal?.addEventListener('abort', () => reject(post.init.signal?.reason));
        }),
    );
    const ex = exporter(c, { metricsUrl: undefined, logsUrl: undefined, timeoutMs: 20 });
    const started = Date.now();
    await expect(ex.export([span()])).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(ex.health().traces.lastFailureClass).toBe('timeout');
  });

  it('drops and counts what does not fit a saturated queue, never blocking the caller', async () => {
    let clock = 0;
    let up = false;
    const c = fakeCollector(async () => new Response('{}', { status: up ? 200 : 503 }));
    const limits: Partial<OtlpLimits> = { maxQueueItems: 2, maxAttempts: 1 };
    const ex = exporter(c, { metricsUrl: undefined, url: undefined, now: () => clock, limits });
    ex.log(line());
    await ex.flush();
    expect(ex.health().logs).toMatchObject({ lastFailureClass: 'http_5xx', dropped: 1 });
    // Backing off now: lines queue up to the bound, the rest are dropped and counted.
    clock = 10;
    for (let i = 0; i < 5; i++) ex.log(line({ requestId: `req-${i}` }));
    await ex.flush();
    expect(c.posts).toHaveLength(1);
    expect(ex.health().logs).toMatchObject({ dropped: 4, lastDropAt: 10, dropping: true, queuePressure: 1 });
    // A later delivery clears the coarse signal; the drop time stays.
    up = true;
    clock = 120_000;
    await ex.flush();
    expect(ex.health().logs).toMatchObject({ lastDropAt: 10, lastSuccessAt: 120_000, dropping: false });
  });

  it('sends at most one bounded batch per signal per flush, draining a backlog over later flushes', async () => {
    const c = fakeCollector();
    const ex = exporter(c, { url: undefined, metricsUrl: undefined });
    for (let i = 0; i < 100; i++) ex.log(line({ requestId: `req-${i}` }));
    await ex.flush();
    const count = (post: Post | undefined) =>
      JSON.parse(post?.body ?? '{}').resourceLogs[0].scopeLogs[0].logRecords.length as number;
    expect(c.posts).toHaveLength(1);
    expect(count(c.posts[0])).toBe(64);
    expect(ex.health().logs.queuePressure).toBeGreaterThan(0);
    await ex.flush();
    expect(c.posts).toHaveLength(2);
    expect(count(c.posts[1])).toBe(36);
    expect(ex.health().logs).toMatchObject({ queuePressure: 0, dropped: 0 });
  });

  it('drops an item larger than one batch instead of queueing it', async () => {
    const c = fakeCollector();
    const ex = exporter(c, { metricsUrl: undefined, logsUrl: undefined, limits: { maxBatchBytes: 64 } });
    await ex.export([span()]);
    expect(c.posts).toEqual([]);
    expect(ex.health().traces.dropped).toBe(1);
  });

  it.each([
    ['link-local metadata', 'https://169.254.169.254/v1/traces'],
    ['loopback', 'https://127.0.0.1:4318/v1/traces'],
    ['a denied host', 'https://mcp.agentkit.best/v1/traces'],
    ['plain http', 'http://collector.example.com/v1/traces'],
  ])('refuses %s without sending anything', async (_label, url) => {
    const warnings: string[] = [];
    const c = fakeCollector();
    const ex = exporter(c, { url, metricsUrl: undefined, logsUrl: undefined, warn: (m) => warnings.push(m) });
    await ex.export([span()]);
    expect(c.posts).toEqual([]);
    expect(ex.health().traces).toMatchObject({ lastFailureClass: 'blocked_destination', dropped: 1 });
    expect(warnings).toEqual(['telemetry export failed: blocked destination']);
  });

  it('honors an explicit private-network destination policy', async () => {
    const c = fakeCollector();
    const ex = exporter(c, {
      url: 'http://127.0.0.1:4318/v1/traces',
      metricsUrl: undefined,
      logsUrl: undefined,
      destinationPolicy: { allowPrivateNetworks: true },
    });
    await ex.export([span()]);
    expect(c.posts).toHaveLength(1);
  });

  it.each([
    ['a loopback collector, without any opt-in', 'http://127.0.0.1:4318', {}, true],
    ['a private address, without the opt-in', 'https://10.0.0.5:4318', {}, false],
    ['a private address, with the collector opt-in', 'https://10.0.0.5:4318', OPT_IN, true],
    [
      'a cluster-internal name, with the collector opt-in',
      'https://otel.observability.svc.cluster.local:4318',
      OPT_IN,
      true,
    ],
    ['a bare service name, with the collector opt-in', 'https://otel-collector:4318', OPT_IN, true],
    ['link-local metadata, even with the collector opt-in', 'https://169.254.169.254', OPT_IN, false],
  ])('derives the collector policy from configuration: %s', async (_label, endpoint, extra, delivered) => {
    const c = fakeCollector();
    const config = parseConfig({ ...BASE_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, ...extra }, { version: '1' });
    const ex = createTelemetryExporter(config, { fetch: c.fetch, tuning: { warn: () => undefined } });
    await ex?.export([span()]);
    expect(c.posts).toHaveLength(delivered ? 1 : 0);
    expect(ex?.health().traces.lastFailureClass).toBe(delivered ? null : 'blocked_destination');
    // The collector opt-in never reaches the upstream policy.
    expect(egressPolicyOf(config).allowPrivateNetworks).toBe(false);
  });

  it('never follows a redirect', async () => {
    const c = fakeCollector(
      async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/' } }),
    );
    const ex = exporter(c, { metricsUrl: undefined, logsUrl: undefined });
    await ex.export([span()]);
    expect(c.posts).toHaveLength(1);
    expect(c.posts[0]?.init.redirect).toBe('manual');
    expect(ex.health().traces).toMatchObject({ lastFailureClass: 'redirect', dropped: 1 });
  });

  it('never leaks the collector key or a token-shaped value, and pseudonymizes connection ids', async () => {
    const warnings: string[] = [];
    const connectionId = crypto.randomUUID();
    const c = fakeCollector(async () => new Response(COLLECTOR_KEY, { status: 500 }));
    const ex = exporter(c, { warn: (m) => warnings.push(m), limits: { maxAttempts: 1 } });
    ex.log(line({ requestId: JWT_LIKE, connectionId }));
    await ex.flush();
    const body = c.to('/v1/logs')[0]?.body ?? '';
    expect(body).not.toBe('');
    expect(body).not.toContain(JWT_LIKE);
    expect(body).not.toContain(connectionId);
    expect(body).toContain('gateway.connection.hash');
    expect(body).not.toContain(COLLECTOR_KEY);
    expect(JSON.stringify(ex.health())).not.toContain(COLLECTOR_KEY);
    expect(warnings.join('\n')).not.toContain(COLLECTOR_KEY);
    expect(warnings).toEqual(['telemetry export failed: HTTP 500']);
  });
});

describe('telemetry configuration per signal', () => {
  it('switches each signal on its own, with traces on by default once an endpoint is set', () => {
    const parse = (env: Record<string, string>) => parseConfig({ ...BASE_ENV, ...env }, { version: '1' }).otlp;
    expect(parse({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT })).toMatchObject({ tracesUrl: `${ENDPOINT}/v1/traces` });
    const logsOnly = parse({
      OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT,
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_LOGS_EXPORTER: 'otlp',
    });
    expect(logsOnly?.tracesUrl).toBeUndefined();
    expect(logsOnly?.metricsUrl).toBeUndefined();
    expect(logsOnly?.logsUrl).toBe(`${ENDPOINT}/v1/logs`);
    expect(parse({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_TRACES_EXPORTER: 'none' })).toBeUndefined();
  });

  it('warns when the collector is a destination the egress guard refuses, but not for loopback', () => {
    const warns = (endpoint: string, extra: Record<string, string> = {}) =>
      configWarnings(
        parseConfig({ ...BASE_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, ...extra }, { version: '1' }),
      ).some((warning) =>
        warning.startsWith('OTEL_EXPORTER_OTLP_ENDPOINT names a destination the egress guard refuses'),
      );
    expect(warns('https://10.0.0.5:4318')).toBe(true);
    expect(warns('https://10.0.0.5:4318', OPT_IN)).toBe(false);
    expect(warns('https://169.254.169.254', OPT_IN)).toBe(true);
    expect(warns('https://mcp.agentkit.best')).toBe(true);
    expect(warns('http://127.0.0.1:4318')).toBe(false);
    expect(warns(ENDPOINT)).toBe(false);
  });

  it.each([
    ['an unsupported exporter', { OTEL_TRACES_EXPORTER: 'console' }, undefined, 'names no exporter'],
    ['a list naming otlp', { OTEL_TRACES_EXPORTER: 'otlp,console' }, `${ENDPOINT}/v1/traces`, 'only otlp is used'],
    ['a list without otlp', { OTEL_TRACES_EXPORTER: 'console, zipkin' }, undefined, 'names no exporter'],
  ])('treats %s as the OpenTelemetry specification asks, with a warning', (_label, extra, tracesUrl, warning) => {
    const config = parseConfig(
      { ...BASE_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_METRICS_EXPORTER: 'otlp', ...extra },
      { version: '1' },
    );
    expect(config.otlp?.tracesUrl).toBe(tracesUrl);
    expect(config.otlp?.metricsUrl).toBe(`${ENDPOINT}/v1/metrics`);
    expect(configWarnings(config).filter((w) => w.startsWith('OTEL_TRACES_EXPORTER'))).toEqual([
      expect.stringContaining(warning),
    ]);
    expect(configWarnings(config).join('\n')).not.toContain('console');
  });

  it.each(['OTEL_TRACES_EXPORTER', 'OTEL_METRICS_EXPORTER', 'OTEL_LOGS_EXPORTER'])(
    'ignores %s=otlp without an endpoint, with a warning, instead of failing startup',
    (name) => {
      const config = parseConfig({ ...BASE_ENV, [name]: 'otlp' }, { version: '1' });
      expect(config.otlp).toBeUndefined();
      expect(configWarnings(config)).toEqual([
        `${name}=otlp is ignored: OTEL_EXPORTER_OTLP_ENDPOINT is empty, so nothing is exported.`,
      ]);
    },
  );
});

describe('gateway OTLP pipeline', () => {
  afterEach(() => setLogLineSink(undefined));

  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  it('sends no telemetry at all when every signal is off, even with an endpoint set', async () => {
    const c = fakeCollector();
    const { fetchApp } = await createTestApp(
      {
        AUTH_MODE: 'optional',
        OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT,
        OTEL_TRACES_EXPORTER: 'none',
        OTEL_METRICS_EXPORTER: 'none',
        OTEL_LOGS_EXPORTER: 'none',
      },
      { otlpFetch: c.fetch, trackWork: () => undefined },
    );
    const client = await connectClient(fetchApp);
    await client.listTools();
    await client.close();
    writeLog({ severity: 'error', component: 'gateway.test', event: 'probe', outcome: 'error' });
    await settle();
    expect(c.posts).toEqual([]);
    const status = await fetchApp('https://gw.test/api/v1/capabilities');
    expect((await status.json()).telemetry).toEqual({ traces: false, metrics: false, logs: false, protocol: null });
  });

  it('counts every request in metrics whatever trace sampling decides, without a POST per anonymous hit', async () => {
    const c = fakeCollector();
    const { fetchApp, issuer } = await createTestApp(
      {
        AUTH_MODE: 'optional',
        OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT,
        OTEL_METRICS_EXPORTER: 'otlp',
        OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '0',
      },
      { otlpFetch: c.fetch },
    );
    // Anonymous MCP requests: the trace sample (0) exports none of their traces, and they send nothing.
    const anonymous = await connectClient(fetchApp);
    await anonymous.listTools();
    await anonymous.close();
    await settle();
    expect(c.posts).toEqual([]);
    // The next exported request's flush carries the anonymous requests' points too.
    const signedIn = await connectClient(fetchApp, await issuer.sign({ scope: 'skills:read' }));
    await signedIn.listTools();
    await signedIn.close();
    for (let i = 0; i < 100 && c.to('/v1/metrics').length === 0; i++) await settle();
    type Point = { attributes: { key: string; value: { stringValue: string } }[] };
    const methods = c
      .to('/v1/metrics')
      .flatMap((post) => JSON.parse(post.body).resourceMetrics[0].scopeMetrics[0].metrics)
      .flatMap((metric: { histogram: { dataPoints: Point[] } }) =>
        metric.histogram.dataPoints.map((point) => point.attributes.find((a) => a.key === 'mcp.method.name')?.value),
      )
      .map((value) => value?.stringValue);
    expect(methods.filter((method) => method === 'tools/list').length).toBeGreaterThanOrEqual(2);
    // Only the signed-in requests' traces were exported.
    const traced = c.to('/v1/traces').length;
    expect(traced).toBeGreaterThan(0);
  });

  it('exports log/v1 lines through the logs exporter only when it is on', async () => {
    const c = fakeCollector();
    const pending: Promise<unknown>[] = [];
    await createTestApp(
      { OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_LOGS_EXPORTER: 'otlp' },
      { otlpFetch: c.fetch, trackWork: (work) => void pending.push(work) },
    );
    writeLog({
      severity: 'warning',
      component: 'gateway.test',
      event: 'probe',
      outcome: 'error',
      correlation: { requestId: JWT_LIKE },
    });
    await Promise.all(pending);
    const posts = c.to('/v1/logs');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toContain('probe');
    expect(posts[0]?.body).not.toContain(JWT_LIKE);

    // An app built without logs export takes the process slot back.
    await createTestApp({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }, { otlpFetch: c.fetch });
    writeLog({ severity: 'warning', component: 'gateway.test', event: 'probe_again', outcome: 'error' });
    await settle();
    expect(c.to('/v1/logs')).toHaveLength(1);
  });
});
