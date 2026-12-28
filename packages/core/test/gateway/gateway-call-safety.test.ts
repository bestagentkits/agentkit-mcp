import { describe, expect, it, vi } from 'vitest';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { createTestApp, RESOURCE, rpc } from '../helpers.js';
import { API_KEY, createFakeUpstream } from '../upstream/fake-upstream.js';
import {
  auditRows,
  CREDENTIAL,
  createGatewayHarness,
  KEYRING,
  onlyAgentSends,
  payload,
  stubResolver,
  type ToolDef,
} from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const READ_ONLY = { readOnlyHint: true };

/** A catalogued tool with an arbitrary (possibly hostile) input schema. */
function toolWith(
  name: string,
  inputSchema: Record<string, unknown>,
  annotations: Record<string, unknown> = READ_ONLY,
): ToolDef {
  // The harness types schemas narrowly; these tests deliberately catalogue arbitrary ones.
  return { name, inputSchema, annotations } as unknown as ToolDef;
}

async function setup(tools: ToolDef[], env: Record<string, string> = {}) {
  const h = await createGatewayHarness(env);
  h.tools.current = tools;
  const manager = await h.token(MANAGE, 'user-1', 'console');
  expect((await h.addConnection(manager)).status).toBe(201);
  const agent = await h.mcp(await h.token(AGENT));
  const callRaw = (tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool, arguments: args, ...extra } });
  /** The gateway's JSON payload (error body or approval status); upstream results are not JSON. */
  const call = async (tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    payload(await callRaw(tool, args, extra));
  return { ...h, manager, agent, call, callRaw };
}

/** A raw 2026-07-28 `tools/call` of `mcp_call_tool` for the upstream `hang` tool. */
function modernCall(token: string) {
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const params = { name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'hang', arguments: {} }, _meta: meta };
  const req = rpc('tools/call', params);
  return {
    ...req,
    headers: {
      ...req.headers,
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'mcp_call_tool',
    },
  };
}

function nested(depth: number): Record<string, unknown> {
  let schema: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < depth; i++) schema = { type: 'object', properties: { a: schema } };
  return schema;
}

function refBomb(levels: number): Record<string, unknown> {
  const defs: Record<string, unknown> = { [`d${levels}`]: { type: 'object' } };
  for (let i = 0; i < levels; i++)
    defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i + 1}` }, { $ref: `#/$defs/d${i + 1}` }] };
  return { type: 'object', $defs: defs, $ref: '#/$defs/d0' };
}

describe('gateway: mcp_call_tool argument validation', () => {
  it('forwards valid arguments and refuses invalid ones with the failing path, without calling upstream', async () => {
    const schema = {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: 10 },
        items: { type: 'array', items: { $ref: '#/$defs/item' } },
      },
      required: ['text'],
      additionalProperties: false,
      $defs: { item: { type: 'object', properties: { 'a/b c': { type: 'number' } }, required: ['a/b c'] } },
    };
    const h = await setup([toolWith('echo', schema)]);
    expect((await h.callRaw('echo', { text: 'hi', items: [{ 'a/b c': 1 }] })).content).toEqual([
      { type: 'text', text: 'hi' },
    ]);

    const before = h.upstream.requests.length;
    const wrongType = await h.call('echo', { text: 5 });
    expect(wrongType.error.code).toBe('invalid_arguments');
    expect(wrongType.error.message).toContain('"/text"');
    const deep = await h.call('echo', { text: 'ok', items: [{ 'a/b c': 1 }, { 'a/b c': 'x' }] });
    expect(deep.error.message).toContain('"/items/1/a~1b c"');
    const missing = await h.call('echo', {});
    expect(missing.error.message).toContain('(root)');
    expect(missing.error.message).toContain('"required"');
    expect((await h.call('echo', { text: 'ok', extra: true })).error.code).toBe('invalid_arguments');
    expect(h.upstream.requests.length).toBe(before);

    const denied = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'denied');
    expect(denied).toHaveLength(4);
    expect(denied[0]?.detail).toMatchObject({ reason: 'invalid_arguments', keyword: 'type' });
    // Argument values never reach the audit trail.
    expect(JSON.stringify(denied)).not.toContain('"x"');
  });

  it('refuses invalid arguments before requesting or consuming an approval', async () => {
    const h = await setup([toolWith('fails', { type: 'object', properties: { n: { type: 'integer' } } }, {})]);
    expect((await h.call('fails', { n: 'one' })).error.code).toBe('invalid_arguments');
    const pending = await h.call('fails', { n: 1 });
    expect(pending.status).toBe('approval_required');
    const approver = await h.token(MANAGE, 'user-1', 'console');
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${pending.approvalId}/decision`, approver, { decision: 'approved' });
    // An invalid call carrying the approval is refused and leaves the approval usable.
    expect((await h.call('fails', { n: 1.5 }, { approvalId: pending.approvalId })).error.code).toBe(
      'invalid_arguments',
    );
    expect((await auditRows(h, 'gateway.approval.consume')).length).toBe(0);
    // The upstream `fails` tool answers isError with plain text: the approval was accepted and used.
    const used = await h.callRaw('fails', { n: 1 }, { approvalId: pending.approvalId });
    expect(used.content).toEqual([{ type: 'text', text: 'tool failed' }]);
  });

  it('accepts draft-07 schemas and treats an absent $schema as 2020-12', async () => {
    const h = await setup([
      toolWith('echo', {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        properties: { text: { type: 'string', pattern: '^(\\d{1,3}\\.){3}\\d{1,3}$' } },
      }),
      toolWith('search_pull_requests', { type: 'object', prefixItems: [], properties: { q: { const: 'a' } } }),
    ]);
    expect((await h.callRaw('echo', { text: '10.0.0.1' })).content).toEqual([{ type: 'text', text: '10.0.0.1' }]);
    expect((await h.call('echo', { text: 'nope' })).error.code).toBe('invalid_arguments');
    expect((await h.call('search_pull_requests', { q: 'b' })).error.message).toContain('"/q"');
  });

  it.each([
    ['a remote $ref', { type: 'object', properties: { a: { $ref: 'https://evil.test/schema.json' } } }, 'remote_ref'],
    ['a relative file $ref', { type: 'object', properties: { a: { $ref: 'other.json#/x' } } }, 'remote_ref'],
    ['deep nesting', nested(100), 'too_deep'],
    [
      'a huge enum',
      { type: 'object', properties: { a: { enum: Array.from({ length: 5000 }, (_, i) => i) } } },
      'too_large',
    ],
    [
      'a catastrophic pattern',
      { type: 'object', properties: { a: { type: 'string', pattern: '^(a+)+$' } } },
      'unsafe_pattern',
    ],
    ['an exponential $ref graph', refBomb(40), 'too_complex'],
    ['a same-instance $ref cycle', { type: 'object', anyOf: [{ $ref: '#' }] }, 'too_complex'],
    ['an unresolved local $ref', { type: 'object', properties: { a: { $ref: '#/$defs/missing' } } }, 'unresolved_ref'],
    ['$dynamicRef', { type: 'object', properties: { a: { $dynamicRef: '#node' } } }, 'unsupported_keyword'],
    [
      'a draft-03 dialect',
      { $schema: 'http://json-schema.org/draft-03/schema#', type: 'object' },
      'unsupported_dialect',
    ],
    [
      'a pattern reached only through a $ref',
      { type: 'object', properties: { a: { $ref: '#/x-hidden' } }, 'x-hidden': { type: 'string', pattern: '^(a+)+$' } },
      'unsafe_pattern',
    ],
  ])('refuses a schema with %s and never calls upstream', async (_label, schema, reason) => {
    const h = await setup([toolWith('echo', schema)]);
    const before = h.upstream.requests.length;
    const result = await h.call('echo', { a: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!' });
    expect(result.error.code).toBe('schema_unsupported');
    expect(result.error.message).toContain(`(${reason})`);
    expect(h.upstream.requests.length).toBe(before);
    const row = (await auditRows(h, 'gateway.tool.invoke')).at(-1);
    expect(row?.detail).toMatchObject({ reason: 'schema_unsupported', schemaReason: reason });
  });

  it('refuses arguments too large to validate', async () => {
    const h = await setup([toolWith('echo', { type: 'object' })]);
    const result = await h.call('echo', { list: Array.from({ length: 25_000 }, () => 1) });
    expect(result.error.code).toBe('invalid_arguments');
    expect(result.error.message).toContain('exceed');
  });
});

describe('gateway: mcp_call_tool result cap and progress', () => {
  it('refuses an oversized upstream result with too_large and audits it', async () => {
    const h = await setup([toolWith('big', { type: 'object', properties: { bytes: { type: 'integer' } } })]);
    const ok = await h.callRaw('big', { bytes: 1000 });
    expect(ok.isError).toBeFalsy();
    const refused = await h.call('big', { bytes: 3 * 1024 * 1024 });
    expect(refused.error.code).toBe('too_large');
    expect((await auditRows(h, 'gateway.tool.invoke')).at(-1)?.detail).toMatchObject({ code: 'too_large' });
  });

  it('applies the UPSTREAM_MAX_RESULT_BYTES cap from the instance configuration', async () => {
    const schema = { type: 'object', properties: { bytes: { type: 'integer' } } };
    const h = await setup([toolWith('big', schema)], { UPSTREAM_MAX_RESULT_BYTES: '10000' });
    expect((await h.callRaw('big', { bytes: 1000 })).isError).toBeFalsy();
    const refused = await h.call('big', { bytes: 50_000 });
    expect(refused.error.code).toBe('too_large');
    expect(refused.error.message).toContain('10000 bytes');
  });

  it('relays upstream progress to a caller that asked for it, scrubbed and in order', async () => {
    const h = await setup([toolWith('progress', { type: 'object' })]);
    const updates: Array<{ progress: number; total?: number; message?: string }> = [];
    const result = await h.agent.callTool(
      { name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'progress', arguments: {} } },
      { onprogress: (update) => updates.push(update) },
    );
    expect(result.content).toEqual([{ type: 'text', text: 'progressed' }]);
    // Relayed updates are throttled, so a fast burst may coalesce, but the first and the latest arrive in order.
    const values = updates.map((u) => u.progress);
    expect(values[0]).toBe(1);
    expect(values.at(-1)).toBe(3);
    expect(values).toEqual([...new Set(values)].sort((a, b) => a - b));
    expect(updates.at(-1)?.message).toBe('using [redacted] now');
    expect(JSON.stringify(updates)).not.toContain(API_KEY);
  });
});

describe('gateway: mcp_call_tool cancellation', () => {
  it('aborts the upstream request when the caller cancels', async () => {
    let upstreamAborted = false;
    let markHangStarted: () => void = () => undefined;
    const hangStarted = new Promise<void>((resolve) => {
      markHangStarted = resolve;
    });
    const db = openNodeSqlite();
    const upstream = createFakeUpstream({
      requiredKey: API_KEY,
      tools: () => [{ name: 'hang', inputSchema: { type: 'object' }, annotations: READ_ONLY }],
      onHangAborted: () => (upstreamAborted = true),
      onHangStarted: () => markHangStarted(),
    });
    const module = createGatewayModule({ fetch: upstream.fetch, resolver: stubResolver });
    const { issuer, fetchApp } = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
      { db, modules: [module] },
    );
    const manager = await issuer.sign({ scope: MANAGE, sub: 'user-1', client_id: 'console' });
    const added = await fetchApp('https://gw.test/api/v1/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${manager}` },
      body: JSON.stringify({ name: 'upstream', url: 'https://upstream.test/mcp', credential: CREDENTIAL }),
    });
    expect(added.status).toBe(201);
    // The caller disconnects mid-call. In stateless serving this is how cancellation reaches a call:
    // the SDK client's notifications/cancelled travels as a separate request to a fresh instance.
    const controller = new AbortController();
    const token = await issuer.sign({ scope: AGENT, sub: 'user-1', client_id: 'agent' });
    const response = fetchApp(RESOURCE, { ...modernCall(token), signal: controller.signal });
    // Cancel only once the call is waiting upstream; a fixed delay raced the call on a slow runner.
    void hangStarted.then(() => controller.abort());
    await response.then(
      (res) => res.body?.cancel(),
      () => undefined,
    );
    await vi.waitFor(() => expect(upstreamAborted).toBe(true), { timeout: 3000 });
  });
});
