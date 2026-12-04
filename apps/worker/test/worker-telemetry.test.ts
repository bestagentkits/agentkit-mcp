import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index.js';

const env: Env = {
  MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
  OAUTH_ISSUER: 'https://staging.agentkit.best',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'staging',
};

const initialize = () =>
  new Request('https://staging.mcp.agentkit.best/mcp', {
    method: 'POST',
    headers: {
      host: 'staging.mcp.agentkit.best',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    }),
  });

/** Records every global fetch: on this path the only outbound request is the trace export. */
function stubFetch() {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    calls.push(String(input instanceof Request ? input.url : input));
    return new Response(null, { status: 200 });
  });
  return calls;
}

function executionContext() {
  const pending: Promise<unknown>[] = [];
  return { pending, ctx: { waitUntil: (work: Promise<unknown>) => void pending.push(work) } };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('worker telemetry', () => {
  it('makes no export request when OTEL_EXPORTER_OTLP_ENDPOINT is unset', async () => {
    const calls = stubFetch();
    const { pending, ctx } = executionContext();
    const res = await worker.fetch(initialize(), env, ctx);
    expect(res.status).toBe(200);
    await res.text();
    await Promise.all(pending);
    expect(calls).toEqual([]);
    expect(pending).toEqual([]);
  });

  it('exports no trace of an anonymous request by default', async () => {
    const calls = stubFetch();
    const { pending, ctx } = executionContext();
    const res = await worker.fetch(initialize(), { ...env, OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.test' }, ctx);
    expect(res.status).toBe(200);
    await res.text();
    await Promise.all(pending);
    expect(calls).toEqual([]);
  });

  it('hands one export per invocation to waitUntil, after the response body', async () => {
    const calls = stubFetch();
    const { pending, ctx } = executionContext();
    // The request is anonymous, so it is exported only inside the unauthenticated sample.
    const traced = { ...env, OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.test', OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '1' };
    const res = await worker.fetch(initialize(), traced, ctx);
    expect(res.status).toBe(200);
    expect(pending).toHaveLength(1);
    expect(calls).toEqual([]); // nothing is sent before the body is read
    expect(await res.text()).toContain('agentkit-mcp');
    await Promise.all(pending);
    expect(calls).toEqual(['https://otel.test/v1/traces']);
  });

  it('serves the request when the collector fails', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('collector unreachable');
    });
    const { pending, ctx } = executionContext();
    const res = await worker.fetch(
      initialize(),
      { ...env, OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.test', OTEL_UNAUTHENTICATED_SAMPLE_RATIO: '1' },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('agentkit-mcp');
    await expect(Promise.all(pending)).resolves.toBeDefined();
  });
});
