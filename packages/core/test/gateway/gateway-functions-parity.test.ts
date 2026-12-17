import { afterEach, describe, expect, it, vi } from 'vitest';
import { echoFunction, type FunctionSetup, setupFunctions } from './function-harness.js';
import { auditRows, type Payload, payload } from './gateway-harness.js';

/**
 * Direct and nested calls take the same governed path (ADR 0043): for each case, the code a direct
 * `mcp_call_tool` answers equals the code the same call answers inside a function, and both leave
 * the same `gateway.tool.invoke` audit row apart from the ids that name the call.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

const RELAY_SOURCE = `async function main(input, tools) {
  const r = await tools.call(input.server, input.tool, input.args);
  return { code: r.ok ? 'ok' : r.error.code };
}`;
const RELAY_IN = {
  type: 'object',
  properties: { server: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' } },
  required: ['server', 'tool', 'args'],
  additionalProperties: false,
};
const RELAY_OUT = {
  type: 'object',
  properties: { code: { type: 'string' } },
  required: ['code'],
  additionalProperties: false,
};
const DECLARED = ['echo', 'fails', 'hop_meta', 'search_pull_requests', 'missing_tool'].map((tool) => ({
  server: 'upstream',
  tool,
}));

interface Case {
  name: string;
  tool: string;
  args?: Record<string, unknown>;
  arrange?: (h: FunctionSetup) => Promise<void>;
  code: string;
}

const policy = (h: FunctionSetup, tool: string, action: string, effect: string) =>
  h.api('POST', '/policies', h.manager, { level: 'tool', target: `${h.connectionId}/${tool}`, action, effect });

const CASES: Case[] = [
  { name: 'an allowed read', tool: 'echo', args: { text: 'a' }, code: 'ok' },
  {
    name: 'an invoke deny policy',
    tool: 'echo',
    args: { text: 'a' },
    arrange: async (h) => void (await policy(h, 'echo', 'invoke', 'deny')),
    code: 'policy_denied',
  },
  {
    name: 'a discover deny policy',
    tool: 'echo',
    args: { text: 'a' },
    arrange: async (h) => void (await policy(h, 'echo', 'discover', 'deny')),
    code: 'tool_not_found',
  },
  { name: 'a write that needs approval', tool: 'hop_meta', args: { text: 'a' }, code: 'approval_required' },
  {
    name: 'a write allowed by policy',
    tool: 'hop_meta',
    args: { text: 'a' },
    arrange: async (h) => void (await policy(h, 'hop_meta', 'invoke', 'allow')),
    code: 'ok',
  },
  { name: 'invalid arguments', tool: 'echo', args: { text: 5 }, code: 'invalid_arguments' },
  { name: 'a tool the server does not have', tool: 'missing_tool', args: {}, code: 'tool_not_found' },
  {
    name: 'a quarantined tool',
    tool: 'echo',
    args: { text: 'a' },
    arrange: async (h) =>
      void (await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, { quarantine: true })),
    code: 'tool_not_found',
  },
  {
    name: 'a disabled tool',
    tool: 'echo',
    args: { text: 'a' },
    arrange: async (h) =>
      void (await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, { enabled: false })),
    code: 'tool_not_found',
  },
  {
    name: 'a disabled server',
    tool: 'echo',
    args: { text: 'a' },
    arrange: async (h) => void (await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { enabled: false })),
    code: 'server_not_found',
  },
];

/** The code a direct `mcp_call_tool` answered. */
function directCode(result: { isError?: boolean; structuredContent?: Payload }): string {
  if (!result.isError) return result.structuredContent?.status === 'approval_required' ? 'approval_required' : 'ok';
  return (payload(result).error as Payload | undefined)?.code ?? 'tool_error';
}

/**
 * The audit rows of nested or direct calls, without the ids that name one call or one harness (the
 * invocation, function call, approval and connection ids) or its timing.
 */
async function invokeRows(h: FunctionSetup) {
  const rows = await auditRows(h, 'gateway.tool.invoke');
  const text = JSON.stringify(
    rows.map(({ outcome, target, detail }) => {
      const {
        invocationId: _i,
        functionCall: _f,
        approvalId: _a,
        traceId: _t,
        spanId: _s,
        durationMs: _d,
        // Call-chain ids (ADR 0046): a nested call names its chain, a direct call has none.
        callSpanId: _cs,
        parentSpanId: _ps,
        chainKind: _ck,
        chainId: _ci,
        ...rest
      } = detail;
      return { outcome, target, detail: rest };
    }),
  );
  return JSON.parse(text.replaceAll(h.connectionId, '<connection>')) as unknown[];
}

async function directly(c: Case) {
  const h = await setupFunctions();
  await c.arrange?.(h);
  const result = (await h.agent.callTool({
    name: 'mcp_call_tool',
    arguments: { server: 'upstream', tool: c.tool, arguments: c.args ?? {} },
  })) as { isError?: boolean; structuredContent?: Payload };
  return { code: directCode(result), rows: await invokeRows(h), upstream: [...h.upstreamCalls] };
}

async function nested(c: Case) {
  const h = await setupFunctions();
  await h.saveApproved(
    echoFunction({
      name: 'relay',
      source: RELAY_SOURCE,
      inputSchema: RELAY_IN,
      outputSchema: RELAY_OUT,
      tools: DECLARED,
    }),
  );
  await c.arrange?.(h);
  const result = await h.call({ name: 'relay', input: { server: 'upstream', tool: c.tool, args: c.args ?? {} } });
  const body = result.structuredContent as Payload;
  const code = body.status === 'approval_required' ? 'approval_required' : (body.output?.code as string);
  const rows = await invokeRows(h);
  const functionCall = (await auditRows(h, 'gateway.function.call')).at(-1)?.detail.callId;
  const nestedRows = (await auditRows(h, 'gateway.tool.invoke')).map((row) => row.detail.functionCall);
  return { code, rows, upstream: [...h.upstreamCalls], functionCall, nestedRows };
}

describe('reusable functions: direct and nested calls answer the same', () => {
  for (const c of CASES) {
    it(`answers ${c.code} for ${c.name} either way, with the same audit row`, async () => {
      const direct = await directly(c);
      const inner = await nested(c);
      expect(direct.code).toBe(c.code);
      expect(inner.code).toBe(direct.code);
      expect(inner.upstream).toEqual(direct.upstream);
      expect(inner.rows).toEqual(direct.rows);
      // Every nested row names the function call it ran in.
      expect(inner.nestedRows.length).toBeGreaterThan(0);
      for (const id of inner.nestedRows) expect(id).toBe(inner.functionCall);
    });
  }
});

describe('reusable functions: an approved retry consumes the approval either way', () => {
  const consumeRows = async (h: FunctionSetup) =>
    (await auditRows(h, 'gateway.approval.consume')).map(({ outcome, detail }) => {
      const {
        invocationId: _i,
        functionCall: _f,
        traceId: _t,
        spanId: _s,
        durationMs: _d,
        callSpanId: _cs,
        parentSpanId: _ps,
        chainKind: _ck,
        chainId: _ci,
        ...rest
      } = detail;
      return { outcome, detail: JSON.parse(JSON.stringify(rest).replaceAll(h.connectionId, '<connection>')) };
    });
  const approve = async (h: FunctionSetup, id: string) =>
    expect((await h.api('POST', `/approvals/${id}/decision`, h.manager, { decision: 'approved' })).status).toBe(200);

  it('runs the write once a person approved it, and records the same consumption', async () => {
    const args = { text: 'a' };
    const d = await setupFunctions();
    const first = payload(
      await d.agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'hop_meta', arguments: args },
      }),
    );
    await approve(d, first.approvalId);
    const retried = (await d.agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'hop_meta', arguments: args, approvalId: first.approvalId },
    })) as { isError?: boolean; structuredContent?: Payload };
    expect(directCode(retried)).toBe('ok');

    const n = await setupFunctions();
    await n.saveApproved(
      echoFunction({
        name: 'relay',
        source: RELAY_SOURCE,
        inputSchema: RELAY_IN,
        outputSchema: RELAY_OUT,
        tools: DECLARED,
      }),
    );
    const input = { server: 'upstream', tool: 'hop_meta', args };
    const held = (await n.call({ name: 'relay', input })).structuredContent as Payload;
    const approvalId = held.approvals[0].approvalId as string;
    await approve(n, approvalId);
    const done = (await n.call({ name: 'relay', input, approvals: [approvalId] })).structuredContent as Payload;
    expect(done.output).toEqual({ code: 'ok' });

    expect(n.upstreamCalls).toEqual(d.upstreamCalls);
    const directRows = (await consumeRows(d)).map((row) => ({ ...row, detail: { ...row.detail, approvalId: '<id>' } }));
    const nestedRows = (await consumeRows(n)).map((row) => ({ ...row, detail: { ...row.detail, approvalId: '<id>' } }));
    expect(nestedRows).toEqual(directRows);
    expect(nestedRows).toHaveLength(1);
  });
});
