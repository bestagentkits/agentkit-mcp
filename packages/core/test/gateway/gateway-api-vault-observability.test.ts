import { afterEach, describe, expect, it, vi } from 'vitest';
import { historyInsert } from '../../src/apivault/history.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { CANARY, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { echoFunction, FUNCTIONS_ON, setupFunctions } from './function-harness.js';
import { auditRows, countingDatabase, createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * API Vault observability (ADR 0046): call-chain correlation across batches, Code Mode runs,
 * functions, workflow runs and replays; latency and error views from the call history, owner and
 * workspace scoped; threshold alerts in the Attention Inbox; and their D1 budgets.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const READ = 'observability:read';
const VAULT = { API_VAULT_ENABLED: 'true' };
const OBSERVED = {
  ...VAULT,
  OBSERVABILITY_ENABLED: 'true',
  GATEWAY_CODE_MODE_ENABLED: 'true',
  SCHEDULED_RUN_BUDGET: 'paid',
};
const START_AT = Date.UTC(2026, 11, 17, 12, 0, 0);
const HEX16 = /^[0-9a-f]{16}$/;
const HEX32 = /^[0-9a-f]{32}$/;

const OPERATIONS = [
  {
    name: 'get_user',
    method: 'GET',
    path: '/users/{id}',
    parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
    risk: 'read',
  },
  { name: 'error_echo', method: 'GET', path: '/error', risk: 'read' },
  {
    name: 'list_cursor',
    method: 'GET',
    path: '/paged/cursor',
    risk: 'read',
    pagination: { style: 'cursor', cursorPath: 'next', cursorParam: 'cursor', itemsPath: 'data' },
  },
];

afterEach(() => vi.restoreAllMocks());

/** The owner's stored request trace with this id, written after the response; waits for it. */
async function storedTrace(h: { db: SqlDatabase }, traceId: string): Promise<Payload[]> {
  for (let i = 0; i < 200; i += 1) {
    const found = await h.db
      .prepare('SELECT spans FROM trace_summaries WHERE owner = ? AND trace_id = ?')
      .bind('user-1', traceId)
      .first<{ spans: string }>();
    if (found) return JSON.parse(found.spans) as Payload[];
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`no stored trace ${traceId}`);
}

/**
 * `sample` is the trace store's random draw: 0 keeps every trace, 1 only failures and slow ones;
 * `slowMs` is the trace store's slow threshold. `settled()` waits for the work requests left running
 * after their response (a stored trace).
 */
async function setup(env: Record<string, string> = OBSERVED, sample: number | null = 0, slowMs?: number) {
  const clock = { now: START_AT };
  const rest = createFakeRest();
  const background: Promise<unknown>[] = [];
  const settled = async () => {
    while (background.length > 0) await Promise.allSettled(background.splice(0));
  };
  let counter: { calls: number } | undefined;
  const wrapDb = (inner: SqlDatabase) => {
    const counting = countingDatabase(inner);
    counter = counting.counter;
    return counting.db;
  };
  const h = await createGatewayHarness(
    env,
    { resolver: async () => ['93.184.216.34'], now: () => clock.now },
    {
      intercept: rest.handle,
      wrapDb,
      trackWork: (work) => background.push(work),
      ...(sample === null
        ? {}
        : { traceStore: { random: () => sample, ...(slowMs === undefined ? {} : { slowThresholdMs: slowMs }) } }),
    },
  );
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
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
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent-7'));
  const reader = await h.token(READ, 'user-1', 'console');
  const history = async () =>
    (await h.db.prepare('SELECT * FROM api_call_history ORDER BY at, rowid').all<Payload>()).results;
  return { h, clock, rest, id, manager, agent, reader, history, settled, queries: () => counter?.calls ?? 0 };
}

describe('API Vault observability: call-chain correlation', () => {
  it('gives every batch item one trace id and the batch as parent span, with telemetry off', async () => {
    const { h, agent, history } = await setup(VAULT, null);
    const answer = payload(
      await agent.callTool({
        name: 'api_call_batch',
        arguments: {
          calls: [
            { server: 'billing', tool: 'get_user', arguments: { id: '1' } },
            { server: 'billing', tool: 'get_user', arguments: { id: '2' } },
          ],
        },
      }),
    );
    expect(answer.summary.ok).toBe(2);
    expect(answer.batch.traceId).toMatch(HEX32);
    const rows = await history();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ trace_id: answer.batch.traceId, chain_kind: 'batch', chain_id: answer.batch.id });
      expect(row.span_id).toMatch(HEX16);
      expect(row.parent_span_id).toMatch(HEX16);
      expect(row.route).toBe('cloud');
    }
    expect(rows[0]?.parent_span_id).toBe(rows[1]?.parent_span_id);
    expect(rows[0]?.span_id).not.toBe(rows[1]?.span_id);
    // The audit records of the items carry the same ids, so evidence and history agree.
    const audits = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'success');
    expect(audits).toHaveLength(2);
    for (const row of audits) {
      expect(row.detail).toMatchObject({ traceId: answer.batch.traceId, chainKind: 'batch', chainId: answer.batch.id });
    }
    expect(audits.map((row) => row.detail.callSpanId).sort()).toEqual(rows.map((row) => row.span_id).sort());
  });

  it('records an issued trace id on a lone REST call without telemetry, on its history and audit rows', async () => {
    const { h, agent, history } = await setup(VAULT, null);
    await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'get_user', arguments: { id: '1' } },
    });
    const [row] = await history();
    expect(row?.trace_id).toMatch(HEX32);
    expect(row?.span_id).toMatch(HEX16);
    expect(row?.parent_span_id).toBeNull();
    expect(row?.chain_kind).toBeNull();
    const [audit] = (await auditRows(h, 'gateway.tool.invoke')).filter((entry) => entry.outcome === 'success');
    expect(audit?.detail.traceId).toBe(row?.trace_id);
  });

  it('nests batch items in the stored request trace, labels REST requests and reads no request body', async () => {
    const { h, agent, reader, history } = await setup();
    const answer = payload(
      await agent.callTool({
        name: 'api_call_batch',
        arguments: {
          calls: [
            { server: 'billing', tool: 'get_user', arguments: { id: 'method-canary' } },
            { server: 'billing', tool: 'error_echo', arguments: {} },
          ],
        },
      }),
    );
    expect(answer.summary).toMatchObject({ ok: 1, error: 1 });
    const spans = await storedTrace(h, answer.batch.traceId);
    const batchSpan = spans.find((span) => span.n === 'api_call_batch');
    expect(batchSpan?.a['gateway.chain.kind']).toBe('batch');
    const calls = spans.filter((span) => span.n === 'tool call');
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.p).toBe(batchSpan?.i);
    const upstream = spans.filter((span) => span.n.startsWith('upstream call_tool'));
    expect(upstream.map((span) => span.p).sort()).toEqual(calls.map((span) => span.i).sort());
    const requests = spans.filter((span) => span.n === 'upstream request');
    expect(requests.length).toBeGreaterThanOrEqual(2);
    for (const request of requests) {
      expect(request.a['gateway.apivault.request']).toBe('send');
      expect(request.a['gateway.upstream.rpc_method']).toBeUndefined();
    }
    // History names the same spans the stored trace holds.
    const rows = await history();
    expect(rows.map((row) => row.span_id).sort()).toEqual(calls.map((span) => span.i).sort());
    for (const row of rows) {
      expect(row.trace_id).toBe(answer.batch.traceId);
      expect(row.parent_span_id).toBe(batchSpan?.i);
    }
    // The chain view gathers them and points at the stored trace.
    const chain = await h.api('GET', `/observability/api-vault/chains/${answer.batch.traceId}`, reader);
    expect(chain.status).toBe(200);
    expect(chain.json.calls).toHaveLength(2);
    expect(chain.json.chains).toEqual([{ kind: 'batch', id: answer.batch.id, spanId: batchSpan?.i, calls: 2 }]);
    expect(chain.json.localTrace).toMatchObject({
      stored: true,
      path: `/api/v1/observability/traces/${answer.batch.traceId}`,
    });
    expect(chain.json.summary).toMatchObject({ calls: 2, outcomes: { success: 1, error: 1 }, errorRate: 0.5 });
    const viaTool = payload(
      await (await h.mcp(reader)).callTool({
        name: 'observability_get_api_chain',
        arguments: { traceId: answer.batch.traceId },
      }),
    );
    expect(viaTool).toEqual(chain.json);
  });

  it('runs every Code Mode SDK call in the run’s chain and names the trace on the run record', async () => {
    const { h, agent, history } = await setup();
    const run = payload(
      await agent.callTool({
        name: 'mcp_run_code',
        arguments: {
          code: "const a = await tools.billing.get_user({ id: '1' }); const b = await tools.billing.get_user({ id: '2' }); return [a.status, b.status];",
        },
      }),
    );
    expect(run.result).toEqual([200, 200]);
    const rows = await history();
    expect(rows).toHaveLength(2);
    const [record] = await auditRows(h, 'gateway.code.run');
    for (const row of rows) {
      expect(row).toMatchObject({ chain_kind: 'code_run', chain_id: run.runId, trace_id: record?.detail.traceId });
    }
    expect(rows[0]?.parent_span_id).toBe(rows[1]?.parent_span_id);
  });

  it('replays a recorded call as its own chain, linked to the recorded span', async () => {
    const { h, id, manager, agent, history } = await setup();
    expect((await h.api('PUT', `/connections/${id}/history-settings`, manager, { payloads: true })).status).toBe(200);
    await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'get_user', arguments: { id: '1' } },
    });
    const [original] = await history();
    const replayed = await agent.callTool({ name: 'api_history_replay', arguments: { id: original?.id } });
    expect((replayed as { isError?: boolean }).isError).toBeFalsy();
    const replay = (await history()).find((row) => row.replay_of === original?.id);
    expect(replay).toMatchObject({ chain_kind: 'replay', chain_id: original?.id });
    expect(replay?.trace_id).not.toBe(original?.trace_id);
    const spans = await storedTrace(h, replay?.trace_id);
    expect(spans.find((span) => span.n === 'history replay')?.l).toEqual([[original?.trace_id, original?.span_id]]);
  });
});

describe('API Vault observability: span labels and chain boundaries', () => {
  it('labels later pages of one read as pages, never as retries', async () => {
    const { h, agent, history } = await setup();
    const answer = payload(
      await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'billing', tool: 'list_cursor', arguments: {}, page: { follow: 3 } },
      }),
    );
    expect(answer.status).toBe(200);
    const [row] = await history();
    const requests = (await storedTrace(h, row?.trace_id as string)).filter((span) => span.n === 'upstream request');
    expect(
      requests.map((span) => [span.a['gateway.apivault.request'], span.a['gateway.upstream.retry'] ?? false]),
    ).toEqual([
      ['send', false],
      ['page', false],
      ['page', false],
    ]);
  });

  it('closes the batch and replay chain spans with an outcome when a call throws', async () => {
    const { h, id, manager, agent, history } = await setup();
    expect((await h.api('PUT', `/connections/${id}/history-settings`, manager, { payloads: true })).status).toBe(200);
    await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'get_user', arguments: { id: '1' } },
    });
    const [recorded] = await history();
    // From here on the exposure profiles cannot be read, so the governed call throws inside each chain.
    await h.db.prepare('ALTER TABLE exposure_profiles RENAME TO exposure_profiles_gone').run();
    const batch = (await agent.callTool({
      name: 'api_call_batch',
      arguments: { calls: [{ server: 'billing', tool: 'get_user', arguments: { id: '2' } }] },
    })) as { isError?: boolean };
    expect(batch.isError).toBe(true);
    const replay = (await agent.callTool({
      name: 'api_history_replay',
      arguments: { id: recorded?.id },
    })) as { isError?: boolean };
    expect(replay.isError).toBe(true);
    for (const name of ['api_call_batch', 'history replay']) {
      let span: Payload | undefined;
      for (let i = 0; i < 200 && !span; i += 1) {
        const { results } = await h.db.prepare('SELECT spans FROM trace_summaries').all<{ spans: string }>();
        span = results.flatMap((entry) => JSON.parse(entry.spans) as Payload[]).find((entry) => entry.n === name);
        if (!span) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(span, name).toBeDefined();
      expect(span?.a['gateway.span.unfinished'], name).toBeUndefined();
      expect(span?.a['gateway.outcome'], name).toBe('error');
    }
  });

  it('keeps a member’s call under the owner’s trace id out of the owner’s chain', async () => {
    const { h, id, agent, history } = await setup({ ...OBSERVED, API_VAULT_SHARING_ENABLED: 'true' });
    const owner = await h.token(MANAGE, 'user-1', 'console');
    await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'get_user', arguments: { id: '1' } },
    });
    const ownerTrace = (await history())[0]?.trace_id as string;
    const workspace = (await h.api('POST', '/api-workspaces', owner, { slug: 'acme', name: 'Acme' })).json.workspace.id;
    await h.api('POST', `/api-workspaces/${workspace}/members`, owner, { subject: 'alice', roles: ['caller'] });
    const share = (
      await h.api('POST', `/api-workspaces/${workspace}/shares`, owner, {
        connectionId: id,
        name: 'billing',
        pinned: ['get_user'],
      })
    ).json.share;
    const environmentId = ((await h.api('GET', `/connections/${id}/environments`, owner)).json.items as Payload[])[0]
      ?.id;
    const own = await h.api(
      'PUT',
      `/api-workspaces/${workspace}/shares/${share.id}/credentials/${environmentId}`,
      await h.token(MANAGE, 'alice', 'console'),
      { credential: { type: 'bearer', token: 'member-token-0001' } },
    );
    expect(own.status).toBe(200);
    const alice = await h.mcp(await h.token(AGENT, 'alice', 'agent-alice'));
    await alice.callTool({
      name: 'mcp_call_tool',
      arguments: { server: share.server, tool: 'get_user', arguments: { id: '2' } },
      _meta: { traceparent: `00-${ownerTrace}-${'1'.repeat(16)}-01` },
    });
    // Alice's call was recorded under the trace id she sent, in the owner's history.
    const injected = (await history()).filter((row) => row.caller_subject === 'alice');
    expect(injected.map((row) => row.trace_id)).toEqual([ownerTrace]);
    const chain = await h.api('GET', `/observability/api-vault/chains/${ownerTrace}`, await h.token(READ, 'user-1'));
    expect(chain.json.calls.map((call: Payload) => call.caller)).toEqual([null]);
    expect(chain.json.summary.calls).toBe(1);
    // Alice still reads her own call under that id; the owner reads a member's own chain as before.
    const hers = await h.api('GET', `/observability/api-vault/chains/${ownerTrace}`, await h.token(READ, 'alice'));
    expect(hers.json.calls).toHaveLength(1);
    expect(hers.json.calls[0]).toMatchObject({ caller: null, historyId: null });
  });
});

describe('API Vault observability: function and workflow chains', () => {
  it('names the function call and the workflow run as the chain of every nested call', async () => {
    const h = await setupFunctions({ ...FUNCTIONS_ON, GATEWAY_WORKFLOWS_ENABLED: 'true' });
    await h.saveApproved(echoFunction());
    const called = await h.call({ name: 'say', input: { text: 'hi' } });
    expect(called.structuredContent?.status).toBe('completed');
    const [fnRecord] = await auditRows(h, 'gateway.function.call');
    const nested = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.detail.functionCall !== undefined);
    expect(nested.length).toBeGreaterThan(0);
    for (const record of nested) {
      expect(record.detail).toMatchObject({
        chainKind: 'function_call',
        chainId: fnRecord?.detail.callId,
        traceId: fnRecord?.detail.traceId,
      });
      expect(record.detail.callSpanId).toMatch(HEX16);
      expect(record.detail.parentSpanId).toMatch(HEX16);
    }

    const saved = await h.api('POST', '/workflows', h.manager, {
      name: 'twice',
      steps: [
        { id: 'a', server: 'upstream', tool: 'echo', arguments: { text: 'a' } },
        { id: 'b', server: 'upstream', tool: 'echo', arguments: { text: 'b' } },
      ],
    });
    expect(saved.status).toBe(201);
    const ran = payload(
      await h.agent.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'twice', inputs: {} } }),
    );
    expect(ran.status).toBe('completed');
    const steps = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.detail.chainKind === 'workflow_run');
    expect(steps).toHaveLength(2);
    expect(new Set(steps.map((row) => row.detail.chainId))).toEqual(new Set([ran.runId]));
    expect(new Set(steps.map((row) => row.detail.traceId)).size).toBe(1);
    expect(new Set(steps.map((row) => row.detail.parentSpanId)).size).toBe(1);
  });
});

/** One history row of the owner's collection, written directly so durations are exact. */
function row(
  db: SqlDatabase,
  fields: {
    owner?: string;
    connectionId: string;
    operation?: string;
    environment?: string;
    route?: 'cloud' | 'device';
    outcome?: 'success' | 'error' | 'denied' | 'approval_required';
    errorCode?: string;
    durationMs: number;
    at: number;
    traceId?: string;
    workspaceId?: string;
    callerSubject?: string;
  },
) {
  return historyInsert(db, {
    owner: fields.owner ?? 'user-1',
    at: fields.at,
    connectionId: fields.connectionId,
    operation: fields.operation ?? 'get_user',
    environment: fields.environment ?? 'prod',
    outcome: fields.outcome ?? 'success',
    errorCode: fields.errorCode ?? null,
    durationMs: fields.durationMs,
    traceId: fields.traceId ?? null,
    route: fields.route ?? 'cloud',
    workspaceId: fields.workspaceId ?? null,
    callerSubject: fields.callerSubject ?? null,
    principal: { kind: 'user', clientId: 'agent-7' },
  }).run();
}

describe('API Vault observability: latency and error views', () => {
  it('reports P50/P95/P99, error rate and error codes per operation, environment and route', async () => {
    const { h, id, reader, clock } = await setup();
    // 100 successful calls of 1..100 ms, 10 failures, 5 refusals, in the last hour.
    for (let i = 1; i <= 100; i += 1) await row(h.db, { connectionId: id, durationMs: i, at: clock.now - i * 1000 });
    for (let i = 0; i < 10; i += 1) {
      await row(h.db, {
        connectionId: id,
        operation: 'error_echo',
        outcome: 'error',
        errorCode: i < 7 ? 'upstream_error' : 'timeout',
        durationMs: 500,
        route: 'device',
        at: clock.now - (i + 1) * 1000,
      });
    }
    for (let i = 0; i < 5; i += 1) {
      await row(h.db, {
        connectionId: id,
        outcome: 'denied',
        errorCode: 'policy_denied',
        durationMs: 1,
        at: clock.now - i - 1,
      });
    }
    const view = await h.api('GET', '/observability/api-vault/latency', reader);
    expect(view.status).toBe(200);
    expect(view.json).toMatchObject({ groupBy: 'operation', scope: 'all', source: 'api_call_history', partial: false });
    expect(view.json.totals.calls).toBe(115);
    const read = view.json.groups.find((group: Payload) => group.key.operation === 'get_user');
    expect(read).toMatchObject({
      key: { collection: 'billing', connectionId: id, operation: 'get_user' },
      calls: 105,
      outcomes: { success: 100, error: 0, denied: 5, approval_required: 0 },
      errorRate: 0,
      latencyMs: { samples: 100, p50: 50, p95: 95, p99: 99, max: 100 },
      errorCodes: [{ code: 'policy_denied', count: 5 }],
    });
    const failing = view.json.groups.find((group: Payload) => group.key.operation === 'error_echo');
    expect(failing).toMatchObject({
      errorRate: 1,
      latencyMs: { samples: 10, p50: 500, p95: null, p99: null },
      errorCodes: [
        { code: 'upstream_error', count: 7 },
        { code: 'timeout', count: 3 },
      ],
    });
    const byRoute = await h.api('GET', '/observability/api-vault/latency?groupBy=route', reader);
    expect(byRoute.json.groups.map((group: Payload) => [group.key.route, group.calls]).sort()).toEqual([
      ['cloud', 105],
      ['device', 10],
    ]);
    const device = await h.api('GET', '/observability/api-vault/latency?route=device&groupBy=collection', reader);
    expect(device.json.groups).toHaveLength(1);
    expect(device.json.groups[0].calls).toBe(10);
    // The MCP twin answers the same.
    const viaTool = payload(
      await (await h.mcp(reader)).callTool({ name: 'observability_get_api_latency', arguments: { groupBy: 'route' } }),
    );
    expect(viaTool).toEqual(byRoute.json);
  });

  it('shows workspace calls to the owner, and to a member only their own', async () => {
    const { h, id, clock } = await setup();
    const at = clock.now - 60_000;
    await row(h.db, { connectionId: id, durationMs: 10, at });
    await row(h.db, {
      connectionId: id,
      durationMs: 20,
      at,
      workspaceId: 'ws-1',
      callerSubject: 'member-a',
      traceId: 'a'.repeat(32),
    });
    await row(h.db, {
      connectionId: id,
      durationMs: 30,
      at,
      workspaceId: 'ws-1',
      callerSubject: 'member-b',
      traceId: 'b'.repeat(32),
    });
    const owner = await h.api('GET', '/observability/api-vault/latency', await h.token(READ, 'user-1'));
    expect(owner.json.totals.calls).toBe(3);
    const memberA = await h.api('GET', '/observability/api-vault/latency', await h.token(READ, 'member-a'));
    expect(memberA.json.totals.calls).toBe(1);
    expect(memberA.json.groups[0].key).toEqual({
      collection: null,
      connectionId: null,
      operation: 'get_user',
      environment: null,
      route: null,
      workspaceId: 'ws-1',
    });
    expect(memberA.json.totals.latencyMs.p50).toBe(20);
    // A member's own-collections scope is empty; a connection id never selects shared calls.
    const scoped = await h.api(
      'GET',
      '/observability/api-vault/latency?scope=collections',
      await h.token(READ, 'member-a'),
    );
    expect(scoped.json.totals.calls).toBe(0);
    const named = await h.api(
      'GET',
      `/observability/api-vault/latency?connectionId=${id}`,
      await h.token(READ, 'member-a'),
    );
    expect(named.json.totals.calls).toBe(0);
    // Chains: a member reads their own call, never another member's, and no owner ids.
    const mine = await h.api(
      'GET',
      `/observability/api-vault/chains/${'a'.repeat(32)}`,
      await h.token(READ, 'member-a'),
    );
    expect(mine.status).toBe(200);
    expect(mine.json.calls[0]).toMatchObject({
      historyId: null,
      connectionId: null,
      caller: null,
      workspaceId: 'ws-1',
    });
    const theirs = await h.api(
      'GET',
      `/observability/api-vault/chains/${'b'.repeat(32)}`,
      await h.token(READ, 'member-a'),
    );
    expect(theirs.status).toBe(404);
    const stranger = await h.api('GET', '/observability/api-vault/latency', await h.token(READ, 'user-9'));
    expect(stranger.json.totals.calls).toBe(0);
    // The owner sees the member's subject on calls of their own collection.
    const ownerChain = await h.api(
      'GET',
      `/observability/api-vault/chains/${'b'.repeat(32)}`,
      await h.token(READ, 'user-1'),
    );
    expect(ownerChain.json.calls[0]).toMatchObject({ connectionId: id, caller: 'member-b', collection: 'billing' });
  });

  it('refuses bad windows and ids, and answers 404 with API Vault off', async () => {
    const { h, reader } = await setup();
    expect((await h.api('GET', '/observability/api-vault/latency?groupBy=nope', reader)).status).toBe(400);
    expect((await h.api('GET', '/observability/api-vault/latency?since=2026-01-01T00:00:00Z', reader)).status).toBe(
      400,
    );
    const malformed = await h.api('GET', '/observability/api-vault/chains/not-hex', reader);
    expect(malformed).toMatchObject({ status: 404, json: { error: 'not_found' } });
    // The tool answers a malformed id with the same code, not an input validation error.
    const viaTool = await (await h.mcp(reader)).callTool({
      name: 'observability_get_api_chain',
      arguments: { traceId: 'not-hex' },
    });
    expect((viaTool as { isError?: boolean }).isError).toBe(true);
    expect(payload(viaTool).error.code).toBe('not_found');
    expect((await h.api('GET', `/observability/api-vault/chains/${'c'.repeat(32)}`, reader)).status).toBe(404);
    const off = await createGatewayHarness({ OBSERVABILITY_ENABLED: 'true' });
    const offReader = await off.token(READ);
    const refused = await off.api('GET', '/observability/api-vault/latency', offReader);
    expect(refused.status).toBe(404);
    expect(refused.json.error).toBe('api_vault_disabled');
    const names = (await (await off.mcp(offReader)).listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain('observability_get_api_latency');
    // Without observability:read the routes refuse even a manager.
    expect((await h.api('GET', '/observability/api-vault/latency', await h.token(MANAGE))).status).toBe(403);
  });

  it('reads at most 20,000 rows across owned and shared calls, and says the view is partial', async () => {
    const { h, id, reader, clock } = await setup();
    // Generated in SQL: 19,990 of the owner's calls and 50 of their calls of another owner's collection.
    const generate = (count: number, owner: string, caller: string | null) =>
      h.db
        .prepare(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
           INSERT INTO api_call_history (id, owner, at, connection_id, operation, environment, outcome, duration_ms,
             caller, route, workspace_id, caller_subject)
           SELECT ? || i, ?, ? - i * 10, ?, 'get_user', 'prod', 'success', i % 100, 'agent-7', 'cloud', ?, ? FROM n`,
        )
        .bind(count, `${owner}-${caller ?? 'own'}-`, owner, clock.now - 1000, id, caller ? 'ws-1' : null, caller)
        .run();
    await generate(19_990, 'user-1', null);
    await generate(50, 'user-2', 'user-1');
    const view = await h.api('GET', '/observability/api-vault/latency', reader);
    expect(view.status).toBe(200);
    expect(view.json).toMatchObject({ scanned: 20_000, partial: true });
    expect(view.json.totals.calls).toBe(20_000);
    // Within the cap nothing is cut.
    const owned = await h.api('GET', '/observability/api-vault/latency?scope=collections', reader);
    expect(owned.json).toMatchObject({ scanned: 19_990, partial: false });
  });

  it('keeps each view within a fixed D1 query budget', async () => {
    // A request's trace is written after its response. No success trace is sampled, and no request
    // counts as slow however loaded the machine is. The one trace still kept is the refused
    // `GET /mcp` stream the agent's MCP client opens on its own after connecting: it is awaited before
    // measuring, as is any work a request left running, so nothing lands in another request's count.
    const { h, id, reader, clock, queries, settled } = await setup(OBSERVED, 1, Number.MAX_SAFE_INTEGER);
    for (let i = 0; i < 50; i += 1)
      await row(h.db, { connectionId: id, durationMs: i, at: clock.now - i * 1000, traceId: 'd'.repeat(32) });
    for (let i = 0; i < 400; i += 1) {
      const stream = await h.db.prepare("SELECT 1 AS found FROM trace_summaries WHERE name = 'GET /mcp'").first();
      if (stream) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await settled();
    expect(
      (await h.db.prepare('SELECT name, kept FROM trace_summaries').all<{ name: string; kept: string }>()).results,
    ).toEqual([{ name: 'GET /mcp', kept: 'refusal' }]);
    let before = queries();
    expect((await h.api('GET', '/observability/api-vault/latency', reader)).status).toBe(200);
    await settled();
    const latency = queries() - before;
    before = queries();
    expect((await h.api('GET', `/observability/api-vault/chains/${'d'.repeat(32)}`, reader)).status).toBe(200);
    await settled();
    const chain = queries() - before;
    // Pinned: the request gate (token, rate limit) plus at most three (latency) or four (chain) reads.
    expect(latency).toBe(LATENCY_QUERIES);
    expect(chain).toBe(CHAIN_QUERIES);
  });
});

/**
 * The D1 queries of one latency and one chain request, the request gate (rate limit) included:
 * well under the 50 a Workers Free invocation may make.
 */
const LATENCY_QUERIES = 5;
const CHAIN_QUERIES = 6;

describe('API Vault observability: threshold alerts', () => {
  const incidents = async (h: Awaited<ReturnType<typeof setup>>['h'], reader: string) =>
    (await h.api('GET', '/observability/incidents?status=all', reader)).json.items as Payload[];

  it('opens one error-rate incident per collection, linked to the latest failed trace, and recovers', async () => {
    const { h, id, reader, clock, manager } = await setup();
    for (let i = 0; i < 12; i += 1) {
      await row(h.db, {
        connectionId: id,
        outcome: i < 4 ? 'error' : 'success',
        errorCode: i < 4 ? 'upstream_error' : undefined,
        durationMs: 10,
        at: clock.now - (i + 1) * 1000,
        traceId: i === 0 ? 'e'.repeat(32) : undefined,
      });
    }
    const open = (await incidents(h, reader)).filter((incident) => incident.rule === 'api_error_rate');
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      status: 'open',
      severity: 'warning',
      resource: { type: 'connection', id, name: 'billing' },
      facts: {
        ran: 12,
        errors: 4,
        errorRatePercent: 33.3,
        thresholdPercent: 20,
        topErrorCode: 'upstream_error',
        latestFailedTraceId: 'e'.repeat(32),
      },
      nextStep: { method: 'GET', tool: 'observability_get_api_latency' },
    });
    // Read again: still one incident.
    expect((await incidents(h, reader)).filter((incident) => incident.rule === 'api_error_rate')).toHaveLength(1);
    // A higher threshold set by the person clears it.
    const raised = await h.api('PATCH', '/observability/attention/rules/api_error_rate', manager, { threshold: 50 });
    expect(raised.status).toBe(200);
    const after = (await incidents(h, reader)).filter((incident) => incident.rule === 'api_error_rate');
    expect(after[0]).toMatchObject({ status: 'resolved', resolution: 'recovered' });
  });

  it('opens a latency incident on a slow P95 and judges nothing below the sample floor', async () => {
    const { h, id, reader, clock } = await setup();
    for (let i = 0; i < 19; i += 1)
      await row(h.db, { connectionId: id, durationMs: 9000, at: clock.now - (i + 1) * 1000 });
    expect((await incidents(h, reader)).filter((incident) => incident.rule === 'api_latency')).toHaveLength(0);
    await row(h.db, { connectionId: id, durationMs: 9000, at: clock.now - 500 });
    const slow = (await incidents(h, reader)).filter((incident) => incident.rule === 'api_latency');
    expect(slow).toHaveLength(1);
    expect(slow[0]).toMatchObject({ facts: { samples: 20, p95Ms: 9000, thresholdMs: 5000 } });
    // An hour later the calls left the window: the incident recovers.
    clock.now += 61 * 60_000;
    const later = (await incidents(h, reader)).filter((incident) => incident.rule === 'api_latency');
    expect(later[0]).toMatchObject({ status: 'resolved', resolution: 'recovered' });
  });

  it('neither recovers nor raises an incident while too few calls ran to judge it', async () => {
    const { h, id, reader, clock } = await setup();
    // Twelve failed calls, one every five minutes: an incident opens.
    for (let i = 0; i < 12; i += 1) {
      await row(h.db, {
        connectionId: id,
        outcome: 'error',
        errorCode: 'upstream_error',
        durationMs: 10,
        at: clock.now - i * 5 * 60_000,
      });
    }
    const errorRate = async () => (await incidents(h, reader)).filter((incident) => incident.rule === 'api_error_rate');
    expect((await errorRate()).map((incident) => incident.status)).toEqual(['open']);
    // Sixteen minutes on, nine calls are left in the window, all still failing: below the floor of
    // ten, the incident is unobserved, so it stays open instead of recovering.
    clock.now += 16 * 60_000;
    expect(await errorRate()).toMatchObject([{ status: 'open', reopenCount: 0 }]);
    // Ten again, all failing: still the same open incident, never reopened.
    await row(h.db, {
      connectionId: id,
      outcome: 'error',
      errorCode: 'upstream_error',
      durationMs: 10,
      at: clock.now - 1000,
    });
    expect(await errorRate()).toMatchObject([{ status: 'open', reopenCount: 0 }]);
    // Enough calls that ran, below the threshold: now it recovers.
    for (let i = 0; i < 60; i += 1) await row(h.db, { connectionId: id, durationMs: 10, at: clock.now - 2000 - i });
    expect(await errorRate()).toMatchObject([{ status: 'resolved', resolution: 'recovered' }]);
  });

  it('raises an error rate exactly at the threshold', async () => {
    const { h, id, reader, clock, manager } = await setup();
    expect(
      (await h.api('PATCH', '/observability/attention/rules/api_error_rate', manager, { threshold: 29 })).status,
    ).toBe(200);
    // 29 of 100: `29 / 100 * 100` is 28.999999999999996 in floating point.
    for (let i = 0; i < 100; i += 1) {
      await row(h.db, {
        connectionId: id,
        outcome: i < 29 ? 'error' : 'success',
        durationMs: 10,
        at: clock.now - (i + 1) * 1000,
      });
    }
    const raised = (await incidents(h, reader)).filter((incident) => incident.rule === 'api_error_rate');
    expect(raised).toMatchObject([{ status: 'open', facts: { ran: 100, errors: 29, errorRatePercent: 29 } }]);
  });

  it('leaves a collection crowded out of the capped read unobserved, not recovered', async () => {
    const { h, id, reader, clock, manager } = await setup();
    const busy = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'busy',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: OPERATIONS.slice(0, 1),
    });
    expect(busy.status).toBe(201);
    for (let i = 0; i < 12; i += 1) {
      await row(h.db, { connectionId: id, outcome: 'error', durationMs: 10, at: clock.now - 50 * 60_000 + i });
    }
    const billing = async () =>
      (await incidents(h, reader)).filter(
        (incident) => incident.rule === 'api_error_rate' && incident.resource.id === id,
      );
    expect((await billing()).map((incident) => incident.status)).toEqual(['open']);
    // Five thousand newer successful calls of the other collection fill the alert read.
    await h.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
         INSERT INTO api_call_history (id, owner, at, connection_id, operation, environment, outcome, duration_ms, caller, route)
         SELECT 'busy-' || i, 'user-1', ? - i, ?, 'get_user', 'prod', 'success', 10, 'agent-7', 'cloud' FROM n`,
      )
      .bind(clock.now - 1000, busy.json.connection.id)
      .run();
    expect((await billing()).map((incident) => incident.status)).toEqual(['open']);
    // The busy collection itself is judged over the newest rows: nothing to raise.
    const others = (await incidents(h, reader)).filter(
      (incident) => incident.rule.startsWith('api_') && incident.resource.id === busy.json.connection.id,
    );
    expect(others).toEqual([]);
  });

  it('never judges a member’s inbox by the owner’s collection', async () => {
    const { h, id, clock } = await setup();
    for (let i = 0; i < 12; i += 1) {
      await row(h.db, {
        connectionId: id,
        outcome: 'error',
        durationMs: 10,
        at: clock.now - (i + 1) * 1000,
        workspaceId: 'ws-1',
        callerSubject: 'member-a',
      });
    }
    const member = await h.api('GET', '/observability/incidents?status=all', await h.token(READ, 'member-a'));
    expect(member.json.items.filter((incident: Payload) => incident.rule === 'api_error_rate')).toEqual([]);
    const owner = await h.api('GET', '/observability/incidents?status=all', await h.token(READ, 'user-1'));
    expect(owner.json.items.filter((incident: Payload) => incident.rule === 'api_error_rate')).toHaveLength(1);
  });
});
