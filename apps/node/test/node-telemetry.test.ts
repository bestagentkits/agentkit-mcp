import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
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

/** A loopback OTLP/HTTP collector that records each request. */
async function startCollector(status = 200) {
  const received: Received[] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        path: req.url ?? '',
        apiKey: req.headers['x-api-key'] as string | undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(status, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { received, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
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
    const server = await start({ OTEL_EXPORTER_OTLP_ENDPOINT: collector.url });
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${server.url}/api/v1/nothing-here`);
      expect(res.status).toBe(404);
      await res.text();
    }
    expect((await waitFor(collector.received, 3)).length).toBe(3);
  });
});
