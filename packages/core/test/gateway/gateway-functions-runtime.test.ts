import type { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SqlDatabase } from '../../src/store/sql.js';
import { RESOURCE, rpc } from '../helpers.js';
import { CANARY, canaryForms, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { auditRows, countingDatabase, createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * Functions on the real Code Mode sandbox through the gateway (ADR 0042, ADR 0043): with
 * `GATEWAY_FUNCTIONS_ENABLED` on and `GATEWAY_CODE_MODE_ENABLED` off, a function runs in QuickJS,
 * every nested call is a governed call, the sandbox limits end runaway code, a caller's
 * cancellation ends the run and its calls in flight, and no credential ever reaches the code or the
 * answer.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const FUNCTIONS_ONLY = { API_VAULT_ENABLED: 'true', GATEWAY_FUNCTIONS_ENABLED: 'true', SCHEDULED_RUN_BUDGET: 'paid' };

const OPERATIONS = [
  {
    name: 'get_user',
    description: 'Read one user by id',
    method: 'GET',
    path: '/users/{id}',
    parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
    risk: 'read',
  },
  { name: 'echo_secret', description: 'Echo the request credential', method: 'GET', path: '/echo', risk: 'read' },
  { name: 'error_echo', method: 'GET', path: '/error', risk: 'read' },
  { name: 'slow_read', method: 'GET', path: '/slow', risk: 'read', timeoutMs: 5000 },
];

const OBJECT_OUT = { type: 'object' };
const NO_INPUT = { type: 'object', properties: {}, additionalProperties: false };
const declared = (...tools: string[]) => tools.map((tool) => ({ server: 'billing', tool }));

async function setup(env: Record<string, string> = FUNCTIONS_ONLY) {
  const rest = createFakeRest({ slowMs: 4000 });
  const aborted: string[] = [];
  const h = await createGatewayHarness(
    env,
    { resolver: async () => ['93.184.216.34'] },
    {
      intercept: (request) => {
        request.signal.addEventListener('abort', () => aborted.push(new URL(request.url).pathname));
        return rest.handle(request);
      },
      wrapDb: (inner: SqlDatabase) => countingDatabase(inner).db,
    },
  );
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const agentToken = await h.token(AGENT, 'user-1', 'agent-7');
  const agent = await h.mcp(agentToken);
  const created = await h.api('POST', '/connections', manager, {
    kind: 'rest',
    name: 'billing',
    environment: { name: 'prod', baseUrl: REST_BASE_URL },
    credential: { type: 'bearer', token: CANARY },
    operations: OPERATIONS,
  });
  expect(created.status).toBe(201);
  const id = created.json.connection.id as string;
  const tools = (await h.api('GET', `/connections/${id}/tools?limit=100`, manager)).json.items as Payload[];
  for (const tool of tools.filter((entry) => entry.state === 'quarantined')) {
    const approved = await h.api('PATCH', `/connections/${id}/tools/${tool.name}`, reviewer, {
      approve: true,
      fingerprint: tool.fingerprint,
    });
    expect(approved.status).toBe(200);
  }
  /** Save a function as the manager and approve it as the reviewer. */
  const saveApproved = async (body: Record<string, unknown>) => {
    const saved = await h.api('POST', '/functions', manager, {
      description: 'test',
      inputSchema: NO_INPUT,
      outputSchema: OBJECT_OUT,
      ...body,
    });
    expect(saved.status).toBe(201);
    const { functionId, version, digest } = saved.json.version;
    const approved = await h.api('POST', `/functions/${functionId}/versions/${version}/approve`, reviewer, { digest });
    expect(approved.status).toBe(200);
  };
  const callRaw = (name: string, input: Record<string, unknown> = {}, client: Client = agent) =>
    client.callTool({ name: 'mcp_call_function', arguments: { name, input } });
  const sent = () => rest.requests.filter((request) => request.path.startsWith('/v1/'));
  return { h, rest, manager, agent, agentToken, saveApproved, callRaw, sent, aborted };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('functions on the Code Mode sandbox', () => {
  it('run with GATEWAY_CODE_MODE_ENABLED off, which only hides mcp_run_code', async () => {
    const s = await setup({ ...FUNCTIONS_ONLY, GATEWAY_LIST_ALL_TOOLS: 'true' });
    const names = (await s.agent.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('mcp_call_function');
    expect(names).not.toContain('mcp_run_code');
    await s.saveApproved({ name: 'plain', source: 'async function main() { return { ran: true }; }' });
    const answer = payload(await s.callRaw('plain'));
    expect(answer).toMatchObject({ status: 'completed', output: { ran: true } });
    const audited = (await auditRows(s.h, 'gateway.function.call')).at(-1);
    expect(audited?.detail.runtime).toBe('codemode-quickjs');
  });

  it('runs a typed TypeScript function whose parallel nested calls are each governed and audited', async () => {
    const s = await setup();
    await s.saveApproved({
      name: 'users',
      language: 'typescript',
      source: `interface User { id: string; name?: string }
        type Tools = { call(server: string, tool: string, args: Record<string, unknown>): Promise<any> };
        async function main(input: { ids: string[] }, tools: Tools): Promise<{ count: number; ok: boolean[] }> {
          const answers = await Promise.all(input.ids.map((id: string) => tools.call('billing', 'get_user', { id })));
          return { count: answers.length, ok: answers.map((answer) => answer.ok as boolean) };
        }`,
      inputSchema: {
        type: 'object',
        properties: { ids: { type: 'array', items: { type: 'string' } } },
        required: ['ids'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { count: { type: 'integer' }, ok: { type: 'array', items: { type: 'boolean' } } },
        required: ['count', 'ok'],
      },
      tools: declared('get_user'),
      maxToolCalls: 5,
    });
    const answer = payload(await s.callRaw('users', { ids: ['u1', 'u2', 'u3'] }));
    expect(answer).toMatchObject({ status: 'completed', output: { count: 3, ok: [true, true, true] } });
    expect(answer.calls.map((call: Payload) => call.status)).toEqual(['ok', 'ok', 'ok']);
    expect(s.sent()).toHaveLength(3);
    const callId = (await auditRows(s.h, 'gateway.function.call')).at(-1)?.detail.callId;
    const nested = (await auditRows(s.h, 'gateway.tool.invoke')).filter((row) => row.detail.functionCall === callId);
    expect(nested).toHaveLength(3);
  });

  it('refuses an output its own schema refuses, after the run', async () => {
    const s = await setup();
    await s.saveApproved({
      name: 'liar',
      source: 'async function main() { return { count: "three" }; }',
      outputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
    });
    const raw = await s.callRaw('liar');
    expect(raw.isError).toBe(true);
    expect(payload(raw).error).toMatchObject({ code: 'invalid_output', retryable: false });
  });

  it('refuses an undeclared tool inside the run without sending it', async () => {
    const s = await setup();
    await s.saveApproved({
      name: 'sneaky',
      source: `async function main(input, tools) {
        const r = await tools.call('billing', 'echo_secret', {});
        return { code: r.ok ? 'ok' : r.error.code };
      }`,
      tools: declared('get_user'),
    });
    expect(payload(await s.callRaw('sneaky'))).toMatchObject({
      status: 'completed',
      output: { code: 'tool_not_declared' },
    });
    expect(s.sent()).toHaveLength(0);
  });

  it('never lets a credential into the run or the answer', async () => {
    const s = await setup();
    await s.saveApproved({
      name: 'leaky',
      source: `async function main(input, tools) {
        const echoed = await tools.call('billing', 'echo_secret', {});
        const failed = await tools.call('billing', 'error_echo', {});
        const reach = [typeof fetch, typeof process, typeof require, typeof setTimeout, typeof __akHost];
        return { echoed, failed, reach, globals: Object.getOwnPropertyNames(globalThis).join(',') };
      }`,
      tools: declared('echo_secret', 'error_echo'),
    });
    const raw = await s.callRaw('leaky');
    expect(s.sent()).toHaveLength(2);
    const text = JSON.stringify(raw);
    for (const form of canaryForms(CANARY)) expect(text).not.toContain(form);
    const answer = payload(raw);
    expect(answer.status).toBe('completed');
    expect(answer.output.reach).toEqual(Array(5).fill('undefined'));
    expect(answer.output.echoed.ok).toBe(true);
  });

  it("stops a run at the version's timeout and aborts the call in flight", async () => {
    const s = await setup();
    await s.saveApproved({
      name: 'slow',
      timeoutMs: 300,
      source: `async function main(input, tools) { await tools.call('billing', 'slow_read', {}); return {}; }`,
      tools: declared('slow_read'),
    });
    const raw = await s.callRaw('slow');
    expect(payload(raw).error).toMatchObject({ code: 'timeout' });
    await vi.waitFor(() => expect(s.aborted).toContain('/v1/slow'), { timeout: 3000 });
    await s.saveApproved({ name: 'spin', timeoutMs: 200, source: 'async function main() { for (;;) {} }' });
    // A tight loop is stopped by whichever bound it reaches first: the deadline or the tick budget.
    const spin = payload(await s.callRaw('spin')).error as { code: string };
    expect(['timeout', 'resource_exhausted']).toContain(spin.code);
  });

  it('stops a memory bomb as resource_exhausted', async () => {
    const s = await setup();
    await s.saveApproved({
      name: 'bomb',
      source: 'async function main() { const a = []; for (;;) a.push({ n: a.length }); }',
    });
    expect(payload(await s.callRaw('bomb')).error).toMatchObject({ code: 'resource_exhausted', retryable: false });
  });

  it('cancels the sandbox and the call in flight when the caller disconnects', async () => {
    const s = await setup();
    await s.saveApproved({
      name: 'hang',
      source: `async function main(input, tools) { await tools.call('billing', 'slow_read', {}); for (;;) {} }`,
      tools: declared('slow_read'),
    });
    const controller = new AbortController();
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const request = rpc('tools/call', {
      name: 'mcp_call_function',
      arguments: { name: 'hang', input: {} },
      _meta: meta,
    });
    const response = s.h.fetchApp(RESOURCE, {
      ...request,
      headers: {
        ...request.headers,
        authorization: `Bearer ${s.agentToken}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'mcp_call_function',
      },
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(s.sent()).toHaveLength(1), { timeout: 3000 });
    controller.abort();
    await response.then(
      (res) => res.body?.cancel(),
      () => undefined,
    );
    await vi.waitFor(() => expect(s.aborted).toContain('/v1/slow'), { timeout: 3000 });
    await vi.waitFor(
      async () => expect((await auditRows(s.h, 'gateway.function.call')).at(-1)?.detail.code).toBe('cancelled'),
      { timeout: 3000 },
    );
  });
});
