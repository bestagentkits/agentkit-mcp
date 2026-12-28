import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SqlDatabase } from '../../src/store/sql.js';
import { RESOURCE, rpc } from '../helpers.js';
import { countRows, createGatewayHarness, payload } from './gateway-harness.js';

/** Local traces are recorded only when the observability surface is on. */
const ON = { OBSERVABILITY_ENABLED: 'true' };
const SHARED_TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const CALLER_PARENT = '00f067aa0ba902b7';
const READ = 'observability:read';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

/** The success sample never draws, so only failures and refusals are stored: no setup request is. */
const NO_SAMPLE = { traceStore: { random: () => 1 } };

async function setup(env: Record<string, string> = ON, extra: Parameters<typeof createGatewayHarness>[2] = {}) {
  const h = await createGatewayHarness(env, {}, { ...NO_SAMPLE, ...extra });
  for (const sub of ['user-1', 'user-2']) {
    const manager = await h.token('mcp:manage', sub, 'console');
    const added = await h.addConnection(manager);
    expect(added.status).toBe(201);
    // The failing tool has no risk hints, so it would wait for approval without an explicit allow.
    const target = `${added.json.connection.id}/fails`;
    const allow = await h.api('POST', '/policies', manager, {
      level: 'tool',
      target,
      action: 'invoke',
      effect: 'allow',
    });
    expect(allow.status).toBe(201);
  }
  return h;
}

/** One stateless mcp_call_tool request with optional HTTP trace headers; returns the JSON-RPC answer. */
async function call(h: Harness, sub: string, tool: string, headers: Record<string, string> = {}) {
  const request = rpc('tools/call', {
    name: 'mcp_call_tool',
    arguments: { server: 'upstream', tool, arguments: { text: 'x' } },
  });
  const res = await h.fetchApp(RESOURCE, {
    ...request,
    headers: { ...request.headers, authorization: `Bearer ${await h.token('mcp:invoke', sub)}`, ...headers },
  });
  expect(res.status).toBe(200);
  const body = await res.text();
  const json = res.headers.get('content-type')?.includes('text/event-stream')
    ? body
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .at(-1)
    : body;
  return JSON.parse(json ?? '{}') as { result?: { isError?: boolean } };
}

const MCP_ROWS = "SELECT COUNT(*) AS n FROM trace_summaries WHERE owner = ? AND name = 'POST /mcp' AND outcome = ?";

/** Waits for the owner's MCP request traces with this outcome, written after the response. */
async function stored(h: Harness, owner: string, count: number, outcome = 'tool_error') {
  for (let i = 0; i < 200; i++) {
    if (((await countRows(h, MCP_ROWS, owner, outcome)) ?? 0) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`expected ${count} stored ${outcome} traces of ${owner}`);
}

const window = () => ({
  since: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  until: new Date().toISOString(),
});

afterEach(() => vi.restoreAllMocks());

describe('trace explorer', () => {
  it('stores a tool error trace and serves the same answer over REST and the tools', async () => {
    const h = await setup();
    const answer = await call(h, 'user-1', 'fails');
    expect(answer.result?.isError).toBe(true);
    await stored(h, 'user-1', 1);

    const bearer = await h.token(READ);
    const { since, until } = window();
    const qs = `since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}&error=true`;
    const page = await h.api('GET', `/observability/traces?${qs}`, bearer);
    expect(page.status).toBe(200);
    expect(page.json.items).toHaveLength(1);
    const item = page.json.items[0];
    expect(item).toMatchObject({ outcome: 'tool_error', error: true, kept: 'error', name: 'POST /mcp' });
    expect(item.invocationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(item.connectionIds).toHaveLength(1);
    expect(item.timing.upstreamMs + item.timing.overheadMs).toBeLessThanOrEqual(item.durationMs + 1);

    const client = await h.mcp(bearer);
    const tool = async (name: string, args: Record<string, unknown>) =>
      payload(await client.callTool({ name, arguments: args }));
    expect(await tool('observability_search_traces', { since, until, error: true })).toEqual(page.json);

    const view = await h.api('GET', `/observability/traces/${item.traceId}`, bearer);
    expect(view.status).toBe(200);
    expect(await tool('observability_get_trace', { traceId: item.traceId })).toEqual(view.json);
    const names = view.json.spans.map((span: { name: string }) => span.name);
    expect(names[0]).toBe('POST /mcp');
    expect(names).toContain('catalog lookup');
    expect(names).toContain('upstream request');
    const attempt = view.json.spans.find((span: { name: string }) => span.name === 'upstream request');
    expect(attempt.depth).toBeGreaterThanOrEqual(2);
    expect(attempt.kind).toBe('client');
    // The related audit rows are the caller's records of this invocation.
    expect(view.json.related.invocationIds).toEqual([item.invocationId]);
    expect(view.json.related.audit.length).toBeGreaterThan(0);
    for (const record of view.json.related.audit) {
      expect(record.correlation.invocationId).toBe(item.invocationId);
    }

    const missing = await h.api('GET', `/observability/traces/${'0'.repeat(31)}1`, bearer);
    expect(missing.status).toBe(404);
    const notFound = payload(
      await client.callTool({ name: 'observability_get_trace', arguments: { traceId: `${'0'.repeat(31)}1` } }),
    );
    expect(notFound.error.code).toBe('not_found');
  });

  it('never lets a forged traceparent reach another owner, and ignores malformed baggage', async () => {
    const h = await setup();
    await call(h, 'user-1', 'fails', { traceparent: `00-${SHARED_TRACE}-${CALLER_PARENT}-01` });
    // user-2 names user-1's trace id and sends a malformed baggage header.
    await call(h, 'user-2', 'fails', {
      traceparent: `00-${SHARED_TRACE}-${CALLER_PARENT}-01`,
      baggage: '=;;,,%%%==not baggageÿ',
    });
    await stored(h, 'user-1', 1);
    await stored(h, 'user-2', 1);

    const one = await h.api('GET', `/observability/traces/${SHARED_TRACE}`, await h.token(READ, 'user-1'));
    const two = await h.api('GET', `/observability/traces/${SHARED_TRACE}`, await h.token(READ, 'user-2'));
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    expect(one.json.requests).toHaveLength(1);
    expect(two.json.requests).toHaveLength(1);
    expect(one.json.requests[0].spanId).not.toBe(two.json.requests[0].spanId);
    const spanIds = (view: { spans: { spanId: string }[] }) => new Set(view.spans.map((span) => span.spanId));
    for (const id of spanIds(two.json)) expect(spanIds(one.json).has(id)).toBe(false);
    expect(one.json.related.invocationIds).not.toEqual(two.json.related.invocationIds);
    expect(JSON.stringify(two.json)).not.toContain('not baggage');

    // A third person sees nothing, and the search never lists another owner's rows.
    const three = await h.api('GET', `/observability/traces/${SHARED_TRACE}`, await h.token(READ, 'user-3'));
    expect(three.status).toBe(404);
    const { since, until } = window();
    const qs = `since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}&traceId=${SHARED_TRACE}`;
    const page = await h.api('GET', `/observability/traces?${qs}`, await h.token(READ, 'user-3'));
    expect(page.json.items).toEqual([]);

    // A cursor sealed for one owner does not open for another.
    await call(h, 'user-1', 'fails');
    await stored(h, 'user-1', 2);
    const first = await h.api(
      'GET',
      `/observability/traces?since=${encodeURIComponent(since)}&limit=1`,
      await h.token(READ, 'user-1'),
    );
    const cursor = first.json.nextCursor as string;
    expect(cursor).toEqual(expect.any(String));
    const stolen = await h.api(
      'GET',
      `/observability/traces?since=${encodeURIComponent(since)}&limit=1&cursor=${encodeURIComponent(cursor)}`,
      await h.token(READ, 'user-2'),
    );
    expect(stolen.status).toBe(400);
    expect(stolen.json.error).toBe('invalid_cursor');
  });

  it('keeps requests working when the trace store fails', async () => {
    const failing = (db: SqlDatabase): SqlDatabase => ({
      ...db,
      prepare: (sql) => {
        if (/INTO trace_summaries/i.test(sql)) failingWrites.next = true;
        return db.prepare(sql);
      },
      batch: (statements) => {
        const isTrace = failingWrites.next;
        failingWrites.next = false;
        if (failingWrites.armed && isTrace) {
          failingWrites.rejected += 1;
          return Promise.reject(new Error('trace store down'));
        }
        return db.batch(statements);
      },
    });
    const failingWrites = { armed: false, next: false, rejected: 0 };
    const h = await setup(ON, { wrapDb: failing });
    failingWrites.armed = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    {
      const answer = await call(h, 'user-1', 'echo');
      expect(answer.result?.isError).toBeFalsy();
      const failed = await call(h, 'user-1', 'fails');
      expect(failed.result?.isError).toBe(true);
      for (let i = 0; i < 200 && failingWrites.rejected < 1; i++) await new Promise((r) => setTimeout(r, 5));
      expect(failingWrites.rejected).toBeGreaterThanOrEqual(1);
      const page = await h.api('GET', '/observability/traces', await h.token(READ));
      expect(page.status).toBe(200);
      expect(page.json.items).toEqual([]);
      expect(await countRows(h, "SELECT COUNT(*) AS n FROM trace_summaries WHERE name = 'POST /mcp'")).toBe(0);
      // The status reports the failed writes, not just that storage is on.
      const status = await h.api('GET', '/observability/telemetry', await h.token(READ));
      expect(status.json.localTraces).toMatchObject({ storing: true, recording: { scope: 'process' } });
      expect(status.json.localTraces.recording).not.toHaveProperty('stored');
      expect(status.json.localTraces.recording.failed).toBeGreaterThanOrEqual(1);
      expect(status.json.localTraces.recording.lastFailureAt).toEqual(expect.any(String));
    }
  });

  it('samples successful requests through the injected draw', async () => {
    const h = await setup(ON, { traceStore: { random: () => 0 } });
    expect((await call(h, 'user-1', 'echo')).result?.isError).toBeFalsy();
    await stored(h, 'user-1', 1, 'success');
    const page = await h.api(
      'GET',
      `/observability/traces?since=${encodeURIComponent(window().since)}`,
      await h.token(READ),
    );
    const mcp = page.json.items.filter((item: { name: string }) => item.name === 'POST /mcp');
    expect(mcp).toMatchObject([{ outcome: 'success', kept: 'sample', error: false }]);
  });

  it('requires observability:read and the surface flag', async () => {
    const h = await setup();
    const refused = await h.api('GET', '/observability/traces', await h.token('mcp:manage mcp:invoke'));
    expect(refused.status).toBe(403);
    const off = await setup({});
    expect((await off.api('GET', '/observability/traces', await off.token(READ))).status).toBe(404);
    // With the surface off nothing is stored.
    await call(off, 'user-1', 'fails');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await countRows(off, 'SELECT COUNT(*) AS n FROM trace_summaries')).toBe(0);
  });
});
