import { describe, expect, it } from 'vitest';
import type { GatewayContext } from '../../src/modules/gateway/context.js';
import { keptAnswer } from '../../src/modules/gateway/held-call.js';
import { CONTINUATION_LEASE_MS, HELD_CALL_TTL_MS, KEPT_RESULT_MS } from '../../src/policy/approvals.js';
import { CANARY, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import {
  auditRows,
  countingDatabase,
  createGatewayHarness,
  defaultTools,
  FREE_D1_QUERIES_PER_INVOCATION,
  type Payload,
  payload,
} from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
const HOUR = 60 * 60 * 1000;

/** A gateway whose `write` tool needs approval, a clock the test moves, and what reached the upstream. */
async function setup(env: Record<string, string> = {}) {
  const clock = { at: Date.now() };
  const sent: string[] = [];
  const gate: { wait: Promise<void> | null; fail: boolean } = { wait: null, fail: false };
  const h = await createGatewayHarness(
    env,
    { now: () => clock.at, approvalWaitMs: 0 },
    {
      intercept: async (request) => {
        if (request.method !== 'POST') return undefined;
        const name = /"method":"tools\/call".*?"name":"([^"]+)"/.exec(await request.clone().text())?.[1];
        if (!name) return undefined;
        sent.push(name);
        if (gate.wait) await gate.wait;
        if (gate.fail) throw new TypeError('connection reset');
        return undefined;
      },
    },
  );
  h.tools.current = [...defaultTools(), { name: 'hop_meta', description: 'A write tool', inputSchema: OBJECT }];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  const callRaw = (args: Record<string, unknown> = { text: 'go' }, approvalId?: string, client = agent) =>
    client.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'hop_meta', arguments: args, ...(approvalId ? { approvalId } : {}) },
    });
  const call = async (args?: Record<string, unknown>, approvalId?: string) => payload(await callRaw(args, approvalId));
  const decide = async (id: string, decision = 'approved') =>
    (await h.api('POST', `/approvals/${id}/decision`, manager, { decision })).json.approval as Payload;
  const read = async (id: string) => (await h.api('GET', `/approvals/${id}`, manager)).json.approval as Payload;
  return { ...h, clock, sent, gate, manager, connectionId, callRaw, call, decide, read };
}

/** Saves `steps` as a workflow and returns a call of `mcp_run_workflow`. */
async function workflow(h: Awaited<ReturnType<typeof setup>>, steps: unknown[], name = 'gated') {
  const saved = await h.api('POST', '/workflows', h.manager, { name, steps });
  expect(saved.status).toBeLessThan(300);
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  return async (args: Record<string, unknown>) =>
    payload(await agent.callTool({ name: 'mcp_run_workflow', arguments: args }));
}

const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text;

describe('a held call after its approval', () => {
  it('runs once when a person approves hours later, and the agent collects the answer', async () => {
    const h = await setup();
    const held = await h.call();
    expect(held).toMatchObject({ status: 'approval_required' });
    expect(held.message).toContain('runs it once by itself');
    expect(await h.read(held.approvalId)).toMatchObject({ status: 'pending', runsWhenApproved: true });

    h.clock.at += 9 * HOUR;
    expect(await h.decide(held.approvalId)).toMatchObject({
      status: 'consumed',
      runsWhenApproved: false,
      continuation: { status: 'success' },
    });
    // Done with no repeated call from the agent.
    expect(h.sent).toEqual(['hop_meta']);
    const [run] = (await auditRows(h, 'gateway.tool.invoke')).slice(-1);
    expect(run).toMatchObject({ outcome: 'success', detail: { continued: 'true' } });

    for (let i = 0; i < 2; i += 1) expect(text(await h.callRaw(undefined, held.approvalId))).toBe('meta');
    expect(h.sent).toEqual(['hop_meta']);
    const collected = await auditRows(h, 'gateway.approval.collect');
    expect(collected.map((row) => row.outcome)).toEqual(['success', 'success']);
  });

  it('gives the answer to a repeat that forgot the approval id, then treats the next one as a new call', async () => {
    const h = await setup();
    await h.decide((await h.call()).approvalId);
    // Other arguments are another call.
    expect(await h.call({ text: 'other' })).toMatchObject({ status: 'approval_required' });
    expect(text(await h.callRaw())).toBe('meta');
    expect(h.sent).toEqual(['hop_meta']);
    expect(await h.call()).toMatchObject({ status: 'approval_required' });
  });

  it('does not send the call twice once the person also allows the tool', async () => {
    const h = await setup();
    const held = await h.call();
    const { alwaysAllowTarget } = await h.read(held.approvalId);
    expect(alwaysAllowTarget).toBe(`${h.connectionId}/hop_meta`);
    await h.decide(held.approvalId);
    const rule = { level: 'tool', target: alwaysAllowTarget, action: 'invoke', effect: 'allow' };
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);
    expect(text(await h.callRaw())).toBe('meta');
    expect(h.sent).toHaveLength(1);
    expect(text(await h.callRaw())).toBe('meta');
    expect(h.sent).toHaveLength(2);
  });

  it('sends a call once when the tool is allowed while its request still waits', async () => {
    const h = await setup();
    const held = await h.call();
    const rule = { level: 'tool', target: `${h.connectionId}/hop_meta`, action: 'invoke', effect: 'allow' };
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);
    // The agent's repeat, now allowed, replaces the request.
    expect(text(await h.callRaw())).toBe('meta');
    expect(await h.read(held.approvalId)).toMatchObject({ status: 'expired', runsWhenApproved: false });
    const late = await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(late.json.error).toBe('expired');
    expect(h.sent).toEqual(['hop_meta']);
    const [run] = (await auditRows(h, 'gateway.tool.invoke')).slice(-1);
    expect(run).toMatchObject({ detail: { withdrawnApproval: held.approvalId } });
  });

  it('marks an answer given to a repeat without the id with when the call was sent', async () => {
    const h = await setup();
    const held = await h.call();
    await h.decide(held.approvalId);
    const sentAt = new Date(h.clock.at).toISOString();
    h.clock.at += HOUR;
    // Of several such repeats only one gets it; the others are calls of their own.
    const answers = await Promise.all(Array.from({ length: 3 }, () => h.callRaw()));
    const given = answers.filter((answer) => text(answer) === 'meta');
    expect(given.map((answer) => answer._meta?.['best.agentkit/sentAt'])).toEqual([sentAt]);
    expect(answers.filter((answer) => text(answer)?.includes('approval_required'))).toHaveLength(2);
    expect((await h.callRaw(undefined, held.approvalId))._meta?.['best.agentkit/sentAt']).toBeUndefined();
    expect(h.sent).toEqual(['hop_meta']);
  });

  it('gives an approval in the last minutes of a request the full hour', async () => {
    const h = await setup();
    const held = await h.call();
    await h.db
      .prepare("UPDATE catalog_tools SET fingerprint = 'sha256:new', approved_fingerprint = 'sha256:new'")
      .run();
    h.clock.at += HELD_CALL_TTL_MS - 60_000;
    expect(await h.decide(held.approvalId)).toMatchObject({ status: 'approved', expiresAt: h.clock.at + HOUR });
    // Never sent: the sealed call goes with the next request after its hour.
    h.clock.at += HOUR;
    await h.call({ text: 'next' });
    const row = await h.db.prepare('SELECT call_sealed FROM approvals WHERE id = ?').bind(held.approvalId).first();
    expect(row).toEqual({ call_sealed: null });
  });

  it('keeps room for other clients when one agent leaves many requests waiting', async () => {
    const h = await setup();
    const held = await h.call();
    const copy = h.db.prepare(
      `INSERT INTO approvals (id, owner, requester_client_id, connection_id, tool_name, fingerprint, args_digest,
         status, created_at, expires_at)
       SELECT ?, owner, requester_client_id, connection_id, tool_name, fingerprint, ?, 'pending', created_at, expires_at
       FROM approvals WHERE id = ?`,
    );
    await h.db.batch(Array.from({ length: 49 }, (_, i) => copy.bind(`copy-${i}`, `sha256:copy-${i}`, held.approvalId)));
    expect((await h.call({ text: 'one more' })).error.code).toBe('limit_reached');
    // A repeat of one that waits is still answered, and so is another client's call.
    expect(await h.call()).toMatchObject({ approvalId: held.approvalId });
    const other = await h.mcp(await h.token(AGENT, 'user-1', 'other-agent'));
    expect(payload(await h.callRaw(undefined, undefined, other))).toMatchObject({ status: 'approval_required' });
  });

  it('offers no "always allow" while another rule asks', async () => {
    const h = await setup();
    const rule = { level: 'connection', target: h.connectionId, action: 'invoke', effect: 'approve' };
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);
    expect((await h.read((await h.call()).approvalId)).alwaysAllowTarget).toBeNull();
  });

  it('never runs a denied, expired or too large call by itself', async () => {
    const h = await setup();
    const denied = await h.call();
    expect(await h.decide(denied.approvalId, 'denied')).toMatchObject({ status: 'denied', continuation: null });
    const large = await h.call({ text: 'x'.repeat(20_000) });
    expect(large.message).not.toContain('by itself');
    expect(await h.decide(large.approvalId)).toMatchObject({ status: 'approved', continuation: null });
    const late = await h.call({ text: 'late' });
    h.clock.at += HELD_CALL_TTL_MS;
    const refused = await h.api('POST', `/approvals/${late.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(refused.json.error).toBe('expired');
    expect(h.sent).toEqual([]);
    const sealed = await h.db.prepare('SELECT COUNT(*) AS n FROM approvals WHERE call_sealed IS NOT NULL').first();
    expect(sealed).toMatchObject({ n: 1 }); // the expired one, until the next request
    await h.call({ text: 'next' });
    const after = await h.db
      .prepare('SELECT COUNT(*) AS n FROM approvals WHERE call_sealed IS NOT NULL AND expires_at <= ?')
      .bind(h.clock.at)
      .first();
    expect(after).toMatchObject({ n: 0 });
  });

  it('checks the policy, the tool and the connection again before it sends', async () => {
    const h = await setup();
    const denied = await h.call({ text: 'policy' });
    const drifted = await h.call({ text: 'drift' });
    const rule = { level: 'tool', target: `${h.connectionId}/hop_meta`, action: 'invoke', effect: 'deny' };
    const added = await h.api('POST', '/policies', h.manager, rule);
    // Not sent and the approval not used up: the agent's own repeat gets the reason.
    expect(await h.decide(denied.approvalId)).toMatchObject({ status: 'approved', continuation: null });
    expect((await h.call({ text: 'policy' }, denied.approvalId)).error.code).toBe('policy_denied');
    await h.api('DELETE', `/policies/${added.json.policy.id}`, h.manager);
    await h.db
      .prepare("UPDATE catalog_tools SET fingerprint = 'sha256:new', approved_fingerprint = 'sha256:new'")
      .run();
    expect(await h.decide(drifted.approvalId)).toMatchObject({ status: 'approved', continuation: null });
    expect(h.sent).toEqual([]);
  });

  it('answers the page while a slow call runs, and tells the agent to come back', async () => {
    const h = await setup();
    const held = await h.call();
    let release = () => {};
    h.gate.wait = new Promise((resolve) => {
      release = resolve;
    });
    expect(await h.decide(held.approvalId)).toMatchObject({ continuation: { status: 'running' } });
    expect(await h.call(undefined, held.approvalId)).toMatchObject({ status: 'approval_required', running: true });
    release();
    await expect.poll(async () => (await h.read(held.approvalId)).continuation.status).toBe('success');
    expect(text(await h.callRaw(undefined, held.approvalId))).toBe('meta');
    expect(h.sent).toEqual(['hop_meta']);
  }, 15_000);

  it('says the outcome is unknown when the call broke or its runtime stopped, and never repeats it', async () => {
    const h = await setup();
    const broken = await h.call({ text: 'broken' });
    h.gate.fail = true;
    expect(await h.decide(broken.approvalId)).toMatchObject({ continuation: { status: 'unknown' } });
    const answer = await h.call({ text: 'broken' }, broken.approvalId);
    expect(answer.error).toMatchObject({ outcome: 'unknown', retryable: false });
    h.gate.fail = false;
    // A runtime that stopped after it used the approval left no answer.
    const lost = await h.call({ text: 'lost' });
    await h.db
      .prepare("UPDATE approvals SET status = 'consumed', continued_at = ? WHERE id = ?")
      .bind(h.clock.at, lost.approvalId)
      .run();
    h.clock.at += CONTINUATION_LEASE_MS;
    expect((await h.read(lost.approvalId)).continuation.status).toBe('unknown');
    expect((await h.call({ text: 'lost' }, lost.approvalId)).error.code).toBe('outcome_unknown');
    expect(h.sent).toHaveLength(1);
  });

  it('keeps the answer sealed, for the client that asked only, and for a day', async () => {
    const h = await setup();
    const held = await h.call();
    await h.decide(held.approvalId);
    const row = await h.db
      .prepare('SELECT call_sealed, args_sealed, result_sealed FROM approvals WHERE id = ?')
      .bind(held.approvalId)
      .first<{ call_sealed: null; args_sealed: null; result_sealed: string }>();
    expect(row).toMatchObject({ call_sealed: null, args_sealed: null });
    expect(row?.result_sealed).not.toContain('meta"');
    const other = await h.mcp(await h.token(AGENT, 'user-1', 'other-agent'));
    expect(payload(await h.callRaw(undefined, held.approvalId, other)).error.code).toBe('approval_invalid');
    const stranger = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    expect(payload(await h.callRaw(undefined, held.approvalId, stranger)).error.code).toBe('server_not_found');
    // The page learns how it ended, never the answer.
    expect(JSON.stringify(await h.read(held.approvalId))).not.toContain('"meta"');
    h.clock.at += KEPT_RESULT_MS;
    expect((await h.call(undefined, held.approvalId)).error.code).toBe('approval_invalid');
    await h.call({ text: 'next' });
    const left = await h.db.prepare('SELECT COUNT(*) AS n FROM approvals WHERE result_sealed IS NOT NULL').first();
    expect(left).toMatchObject({ n: 0 });
  });

  it('leaves the agent and the gateway one send between them', async () => {
    const h = await setup();
    const held = await h.call();
    const [decided] = await Promise.all([
      h.decide(held.approvalId),
      ...Array.from({ length: 4 }, () => h.callRaw(undefined, held.approvalId)),
    ]);
    expect(decided?.status).toBe('consumed');
    expect(h.sent).toEqual(['hop_meta']);
  });

  it('sends an approved REST call with its credential, within the budget of the decision request', async () => {
    const rest = createFakeRest();
    let counter = { calls: 0, executed: 0 };
    const h = await createGatewayHarness(
      { API_VAULT_ENABLED: 'true' },
      { resolver: async () => ['93.184.216.34'] },
      {
        intercept: rest.handle,
        wrapDb: (inner) => {
          const counting = countingDatabase(inner);
          counter = counting.counter;
          return counting.db;
        },
      },
    );
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: [
        {
          name: 'create_item',
          method: 'POST',
          path: '/items',
          body: { required: true, schema: { type: 'object', properties: { label: { type: 'string' } } } },
          risk: 'write',
        },
      ],
    });
    const id = created.json.connection.id as string;
    const [tool] = (await h.api('GET', `/connections/${id}/tools`, manager)).json.items as Payload[];
    // The client that wrote an operation never approves it.
    const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
    const approve = { approve: true, fingerprint: tool?.fingerprint };
    expect((await h.api('PATCH', `/connections/${id}/tools/create_item`, reviewer, approve)).status).toBe(200);
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
    const call = (approvalId?: string) =>
      agent.callTool({
        name: 'mcp_call_tool',
        arguments: {
          server: 'billing',
          tool: 'create_item',
          arguments: { body: { label: 'one' } },
          ...(approvalId ? { approvalId } : {}),
        },
      });
    const held = payload(await call());
    expect(held).toMatchObject({ status: 'approval_required' });
    counter.calls = 0;
    counter.executed = 0;
    const decided = await h.api('POST', `/approvals/${held.approvalId}/decision`, manager, { decision: 'approved' });
    expect(decided.json.approval).toMatchObject({ status: 'consumed', continuation: { status: 'success' } });
    // One read checks that an approved workflow change can still be stored before deciding it.
    expect({ calls: counter.calls, executed: counter.executed }).toEqual({ calls: 23, executed: 27 });
    expect(counter.executed).toBeLessThan(FREE_D1_QUERIES_PER_INVOCATION);
    expect(rest.count()).toBe(1);
    expect((await call(held.approvalId)).isError).toBeFalsy();
    expect(rest.count()).toBe(1);
  });

  it('withdraws the requests of a workflow run that failed', async () => {
    const h = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const run = await workflow(h, [
      { id: 'write', server: 'upstream', tool: 'hop_meta', arguments: {} },
      { id: 'gone', server: 'upstream', tool: 'echo', arguments: { text: 5 }, independent: true },
    ]);
    const failed = await run({ workflow: 'gated' });
    expect(failed).toMatchObject({ status: 'failed', failedStep: 'gone', abandonedApprovals: [{ step: 'write' }] });
    expect(failed.message).toContain('were withdrawn');
    const id = failed.abandonedApprovals[0].approvalId;
    expect(await h.read(id)).toMatchObject({ status: 'expired', runsWhenApproved: false });
    expect(h.sent).toEqual([]);
  });

  it('keeps each step its own request and send, whatever identical calls the client makes', async () => {
    const h = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const step = (id: string, extra = {}) => ({ id, server: 'upstream', tool: 'hop_meta', arguments: {}, ...extra });
    const direct = await h.call({});
    const run = await workflow(h, [step('a'), step('b', { independent: true })], 'twice');
    const [first, second] = [await run({ workflow: 'twice' }), await run({ workflow: 'twice' })];
    const ids = [...first.steps, ...second.steps].map((s: Payload) => s.approvalId);
    expect(new Set([direct.approvalId, ...ids]).size).toBe(5);
    // The person can tell them apart.
    expect((await h.read(ids[1])).workflowStep).toEqual({ runId: first.runId, step: 'b' });
    expect((await h.read(direct.approvalId)).workflowStep).toBeNull();
    // Another run with the same call fails: only its own request goes.
    const failing = await workflow(
      h,
      [step('a'), { ...step('bad', { independent: true }), tool: 'echo', arguments: { text: 5 } }],
      'failing',
    );
    expect(await failing({ workflow: 'failing' })).toMatchObject({ status: 'failed' });
    for (const id of ids) await h.decide(id);
    expect(h.sent).toHaveLength(4);
    for (const blocked of [first, second]) {
      const done = await run({ runId: blocked.runId, approvalId: blocked.approvalId });
      expect(done.status).toBe('completed');
    }
    expect(h.sent).toHaveLength(4);
    expect(await h.decide(direct.approvalId)).toMatchObject({ continuation: { status: 'success' } });
    expect(h.sent).toHaveLength(5);
  });

  it('withdraws a request that a broken run never got to record', async () => {
    const h = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const run = await workflow(h, [{ id: 'write', server: 'upstream', tool: 'hop_meta', arguments: {} }]);
    await h.db
      .prepare(
        "CREATE TRIGGER broken BEFORE INSERT ON gateway_workflow_run_steps BEGIN SELECT RAISE(ABORT, 'disk'); END",
      )
      .run();
    await run({ workflow: 'gated' }).catch(() => undefined);
    const row = await h.db.prepare('SELECT id FROM approvals').first<{ id: string }>();
    expect(await h.read(row?.id ?? '')).toMatchObject({ status: 'expired', runsWhenApproved: false });
    expect(h.sent).toEqual([]);
  });

  it('goes on with a blocked run whose request ended unused', async () => {
    const h = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const run = await workflow(h, [{ id: 'write', server: 'upstream', tool: 'hop_meta', arguments: {} }]);
    const blocked = await run({ workflow: 'gated' });
    await h.db.prepare('UPDATE approvals SET expires_at = 1').run();
    const again = await run({ runId: blocked.runId, approvalId: blocked.approvalId });
    expect(again.status).toBe('blocked');
    expect(again.approvalId).not.toBe(blocked.approvalId);
    await h.decide(again.approvalId);
    expect((await run({ runId: blocked.runId, approvalId: again.approvalId })).status).toBe('completed');
    expect(h.sent).toHaveLength(1);
  });

  it('keeps the answer unread for a caller that left while it waited', async () => {
    const left = new AbortController();
    const reads: string[] = [];
    // The call ends while the caller sleeps, and the caller is gone by then.
    const ctx = {
      approvals: {
        keptCall: async () => {
          reads.push('read');
          return { state: 'running' };
        },
      },
      approvalWaitMs: 5_000,
      sleep: async () => left.abort(),
    } as unknown as GatewayContext;
    const tuple = { connectionId: '', toolName: '', fingerprint: '', argsDigest: '', requesterClientId: '' };
    const options = { wait: true, adopted: true, signal: left.signal };
    expect(await keptAnswer(ctx, 'user-1', 'approval-1', tuple, options)).toMatchObject({ ready: false });
    expect(reads).toHaveLength(1);
  });

  it('keeps a resumed step waiting while its call runs, even when it ends at that moment', async () => {
    const h = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const run = await workflow(h, [{ id: 'write', server: 'upstream', tool: 'hop_meta', arguments: {} }]);
    const blocked = await run({ workflow: 'gated' });
    let release = () => {};
    h.gate.wait = new Promise((resolve) => {
      release = resolve;
    });
    await h.decide(blocked.approvalId);
    // The call ends right after the step was told it still runs.
    await h.db
      .prepare(
        `CREATE TRIGGER ends AFTER INSERT ON audit_events WHEN NEW.action = 'gateway.approval.collect'
         BEGIN UPDATE approvals SET result_outcome = 'success'; END`,
      )
      .run();
    const waiting = await run({ runId: blocked.runId, approvalId: blocked.approvalId });
    expect(waiting).toMatchObject({ status: 'blocked', approvalId: blocked.approvalId });
    release();
  }, 15_000);

  it('continues a blocked workflow with the answer, and runs independent steps meanwhile', async () => {
    const h = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const step = (id: string, tool: string, args: unknown, extra = {}) => ({
      id,
      server: 'upstream',
      tool,
      arguments: args,
      ...extra,
    });
    const saved = await h.api('POST', '/workflows', h.manager, {
      name: 'gated',
      steps: [
        step('write', 'hop_meta', {}),
        step('after', 'echo', { text: 'after' }),
        step('free', 'echo', { text: 'free' }, { independent: true }),
        step('reads', 'echo', { text: { $ref: 'steps.write.content[0].text' } }, { independent: true }),
      ],
    });
    expect(saved.status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
    const run = async (args: Record<string, unknown>) =>
      payload(await agent.callTool({ name: 'mcp_run_workflow', arguments: args }));
    const blocked = await run({ workflow: 'gated' });
    expect(blocked.steps.map((s: Payload) => [s.id, s.status])).toEqual([
      ['write', 'blocked'],
      ['free', 'completed'],
    ]);
    expect(h.sent).toEqual(['echo']);
    await h.decide(blocked.approvalId);
    const done = await run({ runId: blocked.runId, approvalId: blocked.approvalId });
    expect(done.status).toBe('completed');
    expect(done.outputs.reads.content[0].text).toBe('meta');
    expect(h.sent).toEqual(['echo', 'hop_meta', 'echo', 'echo']);
  });
});
