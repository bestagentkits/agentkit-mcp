import { describe, expect, it } from 'vitest';
import { jsonRpcOutcome, rpcMethodOf, traceStep, traceTokenExchange } from '../src/telemetry/instrument.js';
import { encodeOtlpTraces } from '../src/telemetry/otlp-exporter.js';
import {
  createTracer,
  type FinishedTrace,
  MAX_CORRELATION_IDS,
  MAX_LINKS_PER_SPAN,
  type SpanRecord,
} from '../src/telemetry/tracer.js';

function recorder() {
  const traces: FinishedTrace[] = [];
  return { traces, recorder: { record: async (trace: FinishedTrace) => void traces.push(trace) } };
}

describe('local trace recording', () => {
  it('nests spans under an explicit parent and caps retry links', async () => {
    const r = recorder();
    const trace = createTracer({ recorder: r.recorder, unauthenticatedSampleRatio: 0 }).startTrace('POST /mcp');
    trace.markAuthenticated('user-1');
    const upstream = trace.startSpan('upstream call_tool echo', 'client');
    const first = trace.startSpan('upstream request', 'client', {}, upstream);
    first.end('error');
    const retry = trace.startSpan('upstream request', 'client', {}, upstream);
    for (let i = 0; i <= MAX_LINKS_PER_SPAN; i++) retry.addLink(first.context());
    retry.addLink({ traceId: 'bad', spanId: 'bad' });
    retry.end('ok');
    upstream.end('ok');
    trace.root.end();
    await trace.finish();
    const spans = r.traces[0]?.spans ?? [];
    const [, up, one, two] = spans as SpanRecord[];
    expect(up?.parentSpanId).toBe(trace.root.context()?.spanId);
    expect(one?.parentSpanId).toBe(up?.spanId);
    expect(two?.parentSpanId).toBe(up?.spanId);
    // Capped: the links past the limit, the malformed one included, are not kept.
    expect(two?.links).toEqual(Array.from({ length: MAX_LINKS_PER_SPAN }, () => first.context()));
  });

  it('records only a trace a verified owner was named for, with correlation and outcome', async () => {
    const r = recorder();
    const tracer = createTracer({ recorder: r.recorder, unauthenticatedSampleRatio: 1 });
    const anonymous = tracer.startTrace('POST /mcp');
    expect(anonymous.recorded).toBe(false);
    anonymous.root.end();
    await anonymous.finish();
    const service = tracer.startTrace('POST /mcp');
    service.markAuthenticated(undefined);
    service.root.end();
    await service.finish();
    expect(r.traces).toEqual([]);

    const trace = tracer.startTrace('POST /mcp');
    trace.markAuthenticated('user-1');
    expect(trace.recorded).toBe(true);
    for (let i = 0; i < MAX_CORRELATION_IDS + 3; i++) trace.correlate('connection', `conn-${i}`);
    trace.correlate('invocation', 'inv-1');
    trace.correlate('invocation', 'inv-1');
    trace.correlate('invocation', 'has spaces and / slashes');
    trace.setOutcome('tool_error');
    trace.setOutcome('refused', 'default');
    trace.root.end();
    await trace.finish();
    // Sealed after finish: nothing changes the recorded trace.
    trace.setOutcome('success');
    expect(r.traces).toHaveLength(1);
    expect(r.traces[0]).toMatchObject({ owner: 'user-1', outcome: 'tool_error', invocationIds: ['inv-1'] });
    expect(r.traces[0]?.connectionIds).toHaveLength(MAX_CORRELATION_IDS);
    // Correlation ids never reach a span.
    expect(JSON.stringify(r.traces[0]?.spans)).not.toContain('conn-0');
  });

  it('finishes and still exports when the recorder throws', async () => {
    const exported: SpanRecord[][] = [];
    const trace = createTracer({
      exporter: { export: async (spans) => void exported.push([...spans]) },
      recorder: {
        record: () => {
          throw new Error('store down');
        },
      },
      unauthenticatedSampleRatio: 0,
    }).startTrace('POST /mcp');
    trace.markAuthenticated('user-1');
    trace.root.end();
    await expect(trace.finish()).resolves.toBeUndefined();
    expect(exported).toHaveLength(1);

    const rejecting = createTracer({
      recorder: { record: () => Promise.reject(new Error('store down')) },
      unauthenticatedSampleRatio: 0,
    }).startTrace('POST /mcp');
    rejecting.markAuthenticated('user-1');
    rejecting.root.end();
    await expect(rejecting.finish()).resolves.toBeUndefined();
  });

  it('encodes span links for OTLP only when present', () => {
    const base: SpanRecord = {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      name: 'upstream request',
      kind: 'client',
      startMs: 1,
      endMs: 2,
      status: 'ok',
      attributes: {},
    };
    const linked = { ...base, spanId: 'b7ad6b7169203332', links: [{ traceId: base.traceId, spanId: base.spanId }] };
    const body = JSON.stringify(encodeOtlpTraces([base, linked], {}));
    const spans = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
    expect(spans[0]).not.toHaveProperty('links');
    expect(spans[1].links).toEqual([{ traceId: base.traceId, spanId: base.spanId }]);
  });

  it('labels steps, waits, thrown errors and token cache results without recording messages', async () => {
    const r = recorder();
    const trace = createTracer({ recorder: r.recorder, unauthenticatedSampleRatio: 0 }).startTrace('POST /mcp');
    trace.markAuthenticated('user-1');
    await traceStep(trace, 'approval wait', async () => 'approved', {
      wait: true,
      label: (status) => ({ outcome: status }),
    });
    await expect(
      traceStep(trace, 'oauth renew', () => Promise.reject(new TypeError('secret detail')), {
        attributes: { 'gateway.oauth.grant': 'refresh_token' },
      }),
    ).rejects.toThrow(TypeError);
    await traceTokenExchange(trace, async (onCache) => {
      onCache('hit');
      return 'delegated';
    });
    expect(await traceStep(undefined, 'catalog lookup', async () => 42)).toBe(42);
    trace.root.end();
    await trace.finish();
    const spans = r.traces[0]?.spans ?? [];
    const named = (name: string) => spans.find((span) => span.name === name);
    expect(named('approval wait')?.attributes).toMatchObject({
      'gateway.wait': true,
      'gateway.step.outcome': 'approved',
    });
    expect(named('oauth renew')).toMatchObject({
      status: 'error',
      attributes: {
        'gateway.step.outcome': 'error',
        'error.type': 'TypeError',
        'gateway.oauth.grant': 'refresh_token',
      },
    });
    expect(named('token exchange')?.attributes['gateway.cache.result']).toBe('hit');
    expect(JSON.stringify(spans)).not.toContain('secret detail');
  });
});

describe('response classification helpers', () => {
  it('tells JSON-RPC errors and tool errors apart', () => {
    expect(jsonRpcOutcome('{"jsonrpc":"2.0","id":1,"error":{"code":-32601}}')).toBe('jsonrpc_error');
    expect(jsonRpcOutcome('{"jsonrpc":"2.0","id":1,"result":{"isError":true}}')).toBe('tool_error');
    expect(jsonRpcOutcome('[{"result":{}},{"error":{}}]')).toBe('jsonrpc_error');
    expect(jsonRpcOutcome('{"jsonrpc":"2.0","id":1,"result":{"isError":false}}')).toBeUndefined();
    expect(jsonRpcOutcome('not json')).toBeUndefined();
    expect(jsonRpcOutcome('null')).toBeUndefined();
  });

  it('names the JSON-RPC method of an outgoing body without reading parameters', () => {
    expect(rpcMethodOf('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}')).toBe('tools/call');
    expect(rpcMethodOf('[{"method":"tools/list"}]')).toBe('(batch)');
    expect(rpcMethodOf('{"method":"has spaces"}')).toBe('(none)');
    expect(rpcMethodOf(`{"params":"${'x'.repeat(600)}","method":"tools/call"}`)).toBe('(none)');
    expect(rpcMethodOf(undefined)).toBe('(none)');
    expect(rpcMethodOf(new Uint8Array([1]))).toBe('(none)');
  });
});
