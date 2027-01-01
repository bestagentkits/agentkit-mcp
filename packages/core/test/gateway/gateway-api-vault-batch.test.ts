import type { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BATCH_APPROVED_ITEM_QUERIES,
  BATCH_ITEM_QUERIES,
  BATCH_WAIT_QUERIES,
  batchCallLimit,
  MAX_BATCH_CALLS,
} from '../../src/modules/gateway/api-call-batch-tool.js';
import { CALL_WAIT_MS } from '../../src/modules/gateway/limits.js';
import { WORKERS_FREE_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { CANARY, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import {
  countingDatabase,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  onlyAgentSends,
  type Payload,
  payload,
  stoppedClock,
} from './gateway-harness.js';

/**
 * `api_call_batch` (ADR 0038): a batch is only a transport. Each item is its own governed call, so
 * an approval, a policy refusal and the per-owner call limit apply to each item on its own, an
 * approval never covers another item, and every item answers its own result or error envelope.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { API_VAULT_ENABLED: 'true' };
const MINUTE = 60_000;
const PAID = { ...ON, SCHEDULED_RUN_BUDGET: 'paid' };

const OPERATIONS = [
  {
    name: 'get_user',
    method: 'GET',
    path: '/users/{id}',
    parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
    risk: 'read',
  },
  {
    name: 'create_item',
    method: 'POST',
    path: '/items',
    body: { required: true, schema: { type: 'object', properties: { label: { type: 'string' } } } },
    risk: 'write',
  },
];

type Options = Parameters<typeof createGatewayHarness>[1];

async function setup(env: Record<string, string> = ON, options: Options = {}) {
  const rest = createFakeRest();
  let counter: { calls: number } | undefined;
  const wrapDb = (inner: SqlDatabase) => {
    const counting = countingDatabase(inner);
    counter = counting.counter;
    return counting.db;
  };
  const h = await createGatewayHarness(
    env,
    { resolver: async () => ['93.184.216.34'], ...options },
    { intercept: rest.handle, wrapDb },
  );
  /** D1 calls the app made so far, as Workers Free counts them (a batch is one). */
  const queries = () => counter?.calls ?? 0;
  const manager = await h.token(MANAGE, 'user-1', 'console');
  // The client that wrote an operation never approves it.
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent-7'));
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
  const batch = async (calls: Record<string, unknown>[], extra: Record<string, unknown> = {}, client: Client = agent) =>
    payload(await client.callTool({ name: 'api_call_batch', arguments: { calls, ...extra } }));
  const item = (tool: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
    server: 'billing',
    tool,
    arguments: args,
    ...extra,
  });
  // Each approved call is left to the agent here; the gateway sending it is gateway-approved-call's.
  const decide = async (approvalId: string) => {
    await onlyAgentSends(h);
    return h.api('POST', `/approvals/${approvalId}/decision`, manager, { decision: 'approved' });
  };
  return { h, rest, id, manager, agent, batch, item, decide, queries };
}

async function toolNames(client: Client) {
  return (await client.listTools()).tools.map((tool) => tool.name);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('api_call_batch', () => {
  it('is offered only to an invoking token, and only with API_VAULT_ENABLED', async () => {
    const { h, agent } = await setup({ ...ON, GATEWAY_LIST_ALL_TOOLS: 'true' });
    expect(await toolNames(agent)).toContain('api_call_batch');
    const manager = await h.mcp(await h.token(MANAGE, 'user-1', 'console'));
    expect(await toolNames(manager)).not.toContain('api_call_batch');
    const off = await createGatewayHarness({ GATEWAY_LIST_ALL_TOOLS: 'true' });
    expect(await toolNames(await off.mcp(await off.token(AGENT)))).not.toContain('api_call_batch');
  });

  it('runs each item in order as its own call with its own history row', async () => {
    const s = await setup();
    const answer = await s.batch([s.item('get_user', { id: '1' }), s.item('get_user', { id: '2' })]);
    expect(answer.summary).toEqual({ total: 2, ok: 2, error: 0, approvalRequired: 0, skipped: 0 });
    expect(answer.items.map((entry: Payload) => [entry.index, entry.status, entry.result.status])).toEqual([
      [0, 'ok', 200],
      [1, 'ok', 200],
    ]);
    expect(s.rest.count()).toBe(2);
    const history = await s.h.api('GET', '/api-history?fields=operation,outcome', s.manager);
    expect(history.json.items).toEqual([
      { operation: 'get_user', outcome: 'success' },
      { operation: 'get_user', outcome: 'success' },
    ]);
  });

  it('never lets an approval cross items: each held item gets its own, bound to its exact call', async () => {
    const s = await setup();
    const one = { body: { label: 'one' } };
    const two = { body: { label: 'two' } };
    const held = await s.batch([
      s.item('get_user', { id: '1' }),
      s.item('create_item', one),
      s.item('create_item', two),
    ]);
    expect(held.items.map((entry: Payload) => entry.status)).toEqual(['ok', 'approval_required', 'approval_required']);
    const [first, second] = [held.items[1].approvalId as string, held.items[2].approvalId as string];
    expect(first).not.toBe(second);
    expect(held.items[1].error).toMatchObject({ code: 'approval_required', retryable: false });
    expect(s.rest.count()).toBe(1);

    // A person approves the first call only.
    expect((await s.decide(first)).status).toBe(200);

    // The approval of call one does not cover call two, in this batch or any other.
    const crossed = await s.batch([s.item('create_item', two, { approvalId: first })]);
    expect(crossed.items[0].status).not.toBe('ok');
    expect(s.rest.count()).toBe(1);

    // Two items naming one approval are refused before either runs.
    const twice = await s.batch([
      s.item('create_item', one, { approvalId: first }),
      s.item('create_item', one, { approvalId: first }),
    ]);
    expect(twice.error).toMatchObject({ code: 'invalid_request', retryable: false });
    expect(s.rest.count()).toBe(1);

    // An item without the approval is still held while the approved one runs once.
    const mixed = await s.batch([s.item('create_item', one, { approvalId: first }), s.item('create_item', one)]);
    expect(mixed.items.map((entry: Payload) => entry.status)).toEqual(['ok', 'approval_required']);
    expect(s.rest.count()).toBe(2);

    // A used approval is spent.
    const again = await s.batch([s.item('create_item', one, { approvalId: first })]);
    expect(again.items[0].status).not.toBe('ok');
    expect(s.rest.count()).toBe(2);
  });

  it('refuses a denied item with the shared envelope while the others run', async () => {
    const s = await setup();
    expect(
      (await s.h.api('PUT', `/connections/${s.id}/policy`, s.manager, { operation: 'create_item', mode: 'deny' }))
        .status,
    ).toBe(200);
    const answer = await s.batch([s.item('create_item', { body: { label: 'x' } }), s.item('get_user', { id: '1' })]);
    expect(answer.items[0]).toMatchObject({
      status: 'error',
      error: { code: 'policy_denied', message: expect.any(String), retryable: false },
    });
    expect(answer.items[1].status).toBe('ok');
    expect(s.rest.count()).toBe(1);

    const stopped = await s.batch([s.item('create_item', { body: { label: 'x' } }), s.item('get_user', { id: '1' })], {
      stopOnError: true,
    });
    expect(stopped.items.map((entry: Payload) => entry.status)).toEqual(['error', 'skipped']);
    // Resending the batch would run the failed item's predecessors again: only the skipped item may go again.
    expect(stopped.items[1].error).toMatchObject({
      code: 'skipped',
      retryable: false,
      remediation: expect.stringContaining('only the skipped items'),
    });
    expect(s.rest.count()).toBe(1);
  });

  it('charges every item to the per-owner call limit', async () => {
    const s = await setup(ON, { now: stoppedClock(), rateLimits: { tool_call: [{ windowMs: MINUTE, limit: 2 }] } });
    const answer = await s.batch([
      s.item('get_user', { id: '1' }),
      s.item('get_user', { id: '2' }),
      s.item('get_user', { id: '3' }),
    ]);
    expect(answer.items.map((entry: Payload) => entry.status)).toEqual(['ok', 'ok', 'error']);
    expect(answer.items[2].error).toMatchObject({ code: 'rate_limited', retryable: true });
    expect(s.rest.count()).toBe(2);
  });

  it('waits for the call limit once for the whole batch, where the queries that adds still fit', async () => {
    const clock = { at: Date.UTC(2026, 11, 23, 9) };
    const options = {
      now: () => clock.at,
      sleep: async (ms: number) => {
        clock.at += ms;
      },
      callWaitMs: CALL_WAIT_MS,
      rateLimits: { tool_call: [{ windowMs: 10_000, limit: 1 }] },
    };
    const s = await setup(PAID, options);
    const reads = (n: number) => Array.from({ length: n }, (_, i) => s.item('get_user', { id: String(i) }));
    const started = clock.at;
    const before = s.queries();
    const answer = await s.batch(reads(5));
    // One window each until the shared wait is used up; the rest say when to come back.
    expect(answer.items.map((entry: Payload) => entry.status)).toEqual(['ok', 'ok', 'ok', 'error', 'error']);
    expect(answer.items[4].error).toMatchObject({ code: 'rate_limited', retryable: true });
    expect(clock.at - started).toBeLessThanOrEqual(CALL_WAIT_MS);
    expect(s.queries() - before).toBeLessThanOrEqual(5 * (BATCH_ITEM_QUERIES + BATCH_WAIT_QUERIES));
  });

  it('pins the D1 cost of each item, so a Free batch fits the per-invocation limit', async () => {
    const s = await setup();
    const reads = (n: number) => Array.from({ length: n }, (_, i) => s.item('get_user', { id: String(i) }));
    const writes = (n: number) =>
      Array.from({ length: n }, (_, i) => s.item('create_item', { body: { label: `item ${i}` } }));
    let before = s.queries();
    expect((await s.batch(reads(3))).summary.ok).toBe(3);
    const read = s.queries() - before;
    before = s.queries();
    const held = await s.batch(writes(3));
    expect(held.summary.approvalRequired).toBe(3);
    const hold = s.queries() - before;
    for (const entry of held.items.slice(0, 2)) expect((await s.decide(entry.approvalId)).status).toBe(200);
    before = s.queries();
    const approved = await s.batch(
      writes(2).map((entry, i) => ({ ...entry, approvalId: held.items[i].approvalId as string })),
    );
    expect(approved.summary.ok).toBe(2);
    const write = s.queries() - before;
    // Per item, a D1 batch counted as one query (as Workers counts it); the batch adds nothing.
    // A change here must follow BATCH_ITEM_QUERIES and BATCH_APPROVED_ITEM_QUERIES.
    expect({ read: read / 3, hold: hold / 3, write: write / 2 }).toEqual({ read: 14, hold: 15, write: 19 });
    expect(Math.max(read, hold) / 3).toBeLessThanOrEqual(BATCH_ITEM_QUERIES);
    expect(write / 2).toBeLessThanOrEqual(BATCH_APPROVED_ITEM_QUERIES);
    // The largest batch Free accepts stays under the platform's limit whatever its items do.
    expect(batchCallLimit(WORKERS_FREE_RUN_BUDGET.queries)).toBe(3);
    expect(Math.max(read, hold)).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
    expect(2 * BATCH_APPROVED_ITEM_QUERIES).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.queries);
  });

  it('refuses on Workers Free a batch that could exceed the query budget, before running any item', async () => {
    const s = await setup();
    const tool = payload(await s.agent.callTool({ name: 'mcp_get_tool', arguments: { tool: 'api_call_batch' } }));
    expect(tool.description).toContain('Run up to 3 mcp_call_tool calls');
    const before = s.queries();
    const four = await s.agent.callTool({
      name: 'api_call_batch',
      arguments: { calls: Array.from({ length: 4 }, (_, i) => s.item('get_user', { id: String(i) })) },
    });
    expect(four.isError).toBe(true);
    expect(payload(four).error).toMatchObject({
      code: 'invalid_request',
      retryable: false,
      remediation: expect.stringContaining('at most 3 items'),
    });
    // Three items with approvals could cost 57 queries: refused too.
    const approvals = await s.agent.callTool({
      name: 'api_call_batch',
      arguments: {
        calls: ['a', 'b', 'c'].map((id) => s.item('create_item', { body: {} }, { approvalId: `approval-${id}` })),
      },
    });
    expect(payload(approvals).error).toMatchObject({ code: 'invalid_request' });
    expect(s.queries() - before).toBe(0);
    expect(s.rest.count()).toBe(0);
  });

  it('runs up to ten items on Workers Paid', async () => {
    const s = await setup(PAID);
    const tool = payload(await s.agent.callTool({ name: 'mcp_get_tool', arguments: { tool: 'api_call_batch' } }));
    expect(tool.description).toContain(`Run up to ${MAX_BATCH_CALLS} mcp_call_tool calls`);
    const answer = await s.batch(Array.from({ length: 10 }, (_, i) => s.item('get_user', { id: String(i) })));
    expect(answer.summary).toMatchObject({ total: 10, ok: 10 });
    expect(s.rest.count()).toBe(10);
  });

  it('refuses more items than the cap before running any', async () => {
    const s = await setup(PAID);
    const calls = Array.from({ length: 11 }, (_, index) => s.item('get_user', { id: String(index) }));
    const result = await s.agent.callTool({ name: 'api_call_batch', arguments: { calls } });
    expect(result.isError).toBe(true);
    expect(s.rest.count()).toBe(0);
  });
});
