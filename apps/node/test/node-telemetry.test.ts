import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BUILTIN_SKILL_FILES,
  createGatewayApp,
  createStaticSkillProvider,
  type GatewayModule,
  parseConfig,
} from '@agentkit-mcp/core';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningServer, startNodeServer } from '../src/index.js';

const BASE_ENV = {
  MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp',
  OAUTH_ISSUER: 'https://as.test',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'node-test',
  AGENTKIT_MCP_HOST: '127.0.0.1',
  PORT: '0',
  DATABASE_PATH: ':memory:',
};

const COLLECTOR_KEY = `collector-${crypto.randomUUID()}`;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

interface Received {
  path: string;
  apiKey: string | undefined;
  body: string;
}

/** A loopback OTLP/HTTP collector that records each request and answers after `delayMs`. */
async function startCollector(status = 200, delayMs = 0) {
  const received: Received[] = [];
  const answered = { count: 0 };
  const server: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        path: req.url ?? '',
        apiKey: req.headers['x-api-key'] as string | undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' }).end('{}', () => {
          answered.count += 1;
        });
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { received, answered, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function start(env: Record<string, string>): Promise<RunningServer> {
  const server = await startNodeServer({ ...BASE_ENV, ...env });
  closers.push(() => server.close());
  return server;
}

async function waitFor(received: Received[], count: number) {
  for (let i = 0; i < 200 && received.length < count; i++) await new Promise((r) => setTimeout(r, 5));
  return received;
}

describe('Node adapter telemetry', () => {
  it('exports a request trace to an OTLP/HTTP collector in the background', async () => {
    const collector = await startCollector();
    const server = await start({
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
      OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${COLLECTOR_KEY}`,
      // An unmatched path resolves no principal, so it is exported only inside this sample.
      OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '1',
    });
    const res = await fetch(`${server.url}/api/v1/capabilities-not-a-route`);
    expect(res.status).toBe(404);
    await res.text();
    const [received] = await waitFor(collector.received, 1);
    expect(received?.path).toBe('/v1/traces');
    expect(received?.apiKey).toBe(COLLECTOR_KEY);
    const body = JSON.parse(received?.body ?? '{}');
    const span = body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(span.name).toBe('GET unmatched');
    expect(body.resourceSpans[0].resource.attributes).toContainEqual({
      key: 'service.name',
      value: { stringValue: 'agentkit-mcp' },
    });
    expect(received?.body).not.toContain('127.0.0.1');
  });

  it('keeps serving when the collector answers errors', async () => {
    const collector = await startCollector(500);
    const server = await start({ OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '1' });
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${server.url}/api/v1/nothing-here`);
      expect(res.status).toBe(404);
      await res.text();
    }
    // The first failure backs export off: later traces wait in the bounded queue instead of
    // adding a request per hit to a failing collector, and every request is still served.
    expect((await waitFor(collector.received, 1)).length).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(collector.received).toHaveLength(1);
  });

  it('exports no trace of unauthenticated requests by default', async () => {
    const collector = await startCollector();
    const server = await start({ OTEL_EXPORTER_OTLP_ENDPOINT: collector.url });
    for (const path of ['/api/v1/capabilities', '/api/v1/nothing-here']) {
      const res = await fetch(`${server.url}${path}`);
      await res.text();
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(collector.received).toEqual([]);
  });

  it('flushes a pending export before close resolves', async () => {
    const collector = await startCollector(200, 300);
    const server = await startNodeServer({
      ...BASE_ENV,
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
      OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '1',
    });
    const res = await fetch(`${server.url}/api/v1/capabilities`);
    await res.text();
    await server.close();
    expect(collector.received).toHaveLength(1);
    expect(collector.answered.count).toBe(1);
  });

  it('exports the trace of a request whose client aborted without reading the body', async () => {
    const collector = await startCollector();
    const server = await start({ OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '1' });
    const aborted = new AbortController();
    const res = await fetch(`${server.url}/api/v1/capabilities`, { signal: aborted.signal });
    expect(res.status).toBe(200);
    aborted.abort();
    const [received] = await waitFor(collector.received, 1);
    expect(JSON.parse(received?.body ?? '{}').resourceSpans[0].scopeSpans[0].spans[0].name).toBe(
      'GET /api/v1/capabilities',
    );
  });

  it('exports the trace of a streamed tool call whose client aborted mid-stream', async () => {
    const collector = await startCollector();
    let release: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A tool that never answers keeps the event stream open until the client goes away.
    const slow: GatewayModule = {
      id: 'slow',
      description: 'slow module',
      scopes: [],
      available: () => ({ ok: true }),
      registerTools(server) {
        server.registerTool('slow_wait', { description: 'waits' }, async () => {
          release();
          return new Promise(() => undefined);
        });
      },
    };
    const config = parseConfig(
      {
        ...BASE_ENV,
        MODULES: 'slow',
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
        OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '1',
      },
      { version: '1' },
    );
    const app = createGatewayApp({
      config,
      skills: await createStaticSkillProvider(BUILTIN_SKILL_FILES),
      modules: [slow],
    });
    const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const created = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(created));
    });
    closers.push(
      () =>
        new Promise((resolve) => {
          if ('closeAllConnections' in server) server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    const { port } = server.address() as AddressInfo;
    const aborted = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:8787',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'slow_wait', arguments: {} },
      }),
      signal: aborted.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    await started;
    await new Promise((r) => setTimeout(r, 20));
    expect(collector.received).toEqual([]);
    aborted.abort();
    const [received] = await waitFor(collector.received, 1);
    const spans = JSON.parse(received?.body ?? '{}').resourceSpans[0].scopeSpans[0].spans;
    expect(spans[0].name).toBe('POST /mcp');
  });
});
