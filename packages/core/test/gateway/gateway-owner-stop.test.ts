import { describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { GatewayContext } from '../../src/modules/gateway/context.js';
import { resumeAgents, stopAgents } from '../../src/modules/gateway/owner-stop.js';
import {
  createSwarmHarness,
  interrupting,
  agent as swarmAgent,
  owner as swarmOwner,
  task,
  value,
} from '../swarm/swarm-harness.js';
import { AGENT, FUNCTIONS_ON, type FunctionSetup, MANAGE, setupFunctions } from './function-harness.js';
import { auditRows, KEYRING, type Payload, payload } from './gateway-harness.js';

/** The stop of every agent of a person, and what brings them back (ADR 0061). */

const OWNER = 'user-1';
const SETTINGS = {
  ...FUNCTIONS_ON,
  PERMISSION_PRESET: 'automatic',
  GATEWAY_WORKFLOWS_ENABLED: 'true',
  CONSOLE_ENABLED: 'true',
  MCP_TASKS_ENABLED: 'true',
  DATA_ENCRYPTION_KEYS: KEYRING,
};

async function setup(more: Record<string, string> = {}) {
  const h = await setupFunctions({ ...SETTINGS, ...more });
  const tool = async (name: string, args: Record<string, unknown> = {}, client = h.agent): Promise<Payload> => {
    const result = await client.callTool({ name, arguments: args });
    try {
      return payload(result);
    } catch {
      return { ran: true };
    }
  };
  const write = (client = h.agent) =>
    tool('mcp_call_tool', { server: 'upstream', tool: 'hop_meta', arguments: {} }, client);
  const post = (path: string, token = h.manager) => h.api('POST', `/permissions/${path}`, token, {});
  const service = async (claims: Record<string, unknown> = {}, scope = AGENT) =>
    h.issuer.sign(
      {
        sub: 'aksvc_robot',
        client_id: 'aksvc_robot',
        principal_type: 'service',
        owner_type: 'user',
        owner_id: OWNER,
        agent_mode: 'automatic',
        scope,
        ...claims,
      },
      { expiresIn: '60s' },
    );
  return { ...h, tool, write, post, service };
}

function job(h: Pick<FunctionSetup, 'db'>, id: string, owner: string, kind = 'catalog_refresh', leased = false) {
  return h.db
    .prepare(
      `INSERT INTO jobs (id, owner, client_id, required_scope, kind, params, request_digest, origin, status,
         poll_interval_ms, created_at, updated_at, expires_at, lease_id, lease_until)
       VALUES (?, ?, 'agent', 'mcp:invoke', ?, '{}', ?, 'mcp', 'working', 1000, 1, 1, ?, ?, ?)`,
    )
    .bind(id, owner, kind, id, Date.now() + 3_600_000, leased ? 'lease' : null, leased ? Date.now() + 60_000 : null)
    .run();
}

describe('stopping every agent', () => {
  it('refuses every way to start work, sends nothing, and brings back the same rules', async () => {
    const h = await setup();
    await h.saveApproved();
    const steps = [{ id: 'one', server: 'upstream', tool: 'echo', arguments: { text: 'hi' } }];
    expect((await h.api('POST', '/workflows', h.manager, { name: 'flow', steps })).status).toBe(201);
    const ask = { connectionId: h.connectionId, tool: 'fails', mode: 'ask' };
    expect((await h.api('PUT', '/permissions/overrides', h.manager, ask)).status).toBe(200);
    const before = (await h.api('GET', '/permissions', h.manager)).json;
    expect(before.stoppedAt).toBeNull();
    expect(await h.write()).toEqual({ ran: true });

    expect(await h.post('stop')).toMatchObject({ status: 200, json: { tasks: 0, swarmRuns: 0 } });
    const sent = h.upstreamCalls.length;
    expect(sent).toBeGreaterThan(0);
    const refused = { error: { code: 'stopped_by_owner', remediation: expect.stringContaining('do not retry') } };
    expect(await h.write()).toMatchObject(refused);
    // A read, and a tool with a rule of its own, hear the same.
    for (const name of ['echo', 'fails']) {
      expect(await h.tool('mcp_call_tool', { server: 'upstream', tool: name, arguments: {} })).toMatchObject(refused);
    }
    expect(await h.tool('mcp_call_function', { name: 'say', input: { text: 'x' } })).toMatchObject(refused);
    expect(await h.tool('mcp_run_workflow', { workflow: 'flow', inputs: {} })).toMatchObject(refused);
    expect(await h.tool('mcp_refresh_catalog', { server: 'upstream' })).toMatchObject(refused);
    expect(await h.tool('mcp_diagnose')).toMatchObject({ ready: false, missing: [{ code: 'stopped' }] });
    expect(h.upstreamCalls).toHaveLength(sent);
    const denied = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'denied');
    expect(denied).toHaveLength(3);
    expect(JSON.stringify(denied[0])).toContain('stopped_by_owner');

    expect((await h.post('resume')).json).toEqual({ stoppedAt: null });
    expect((await h.api('GET', '/permissions', h.manager)).json).toEqual(before);
    expect(await h.write()).toEqual({ ran: true });
    expect(await auditRows(h, 'gateway.agents.stop')).toHaveLength(1);
    expect(await auditRows(h, 'gateway.agents.resume')).toHaveLength(1);
  });

  it('is pressed by an agent that was asked to, but never lifted by one', async () => {
    const h = await setup();
    expect((await h.tool('permission_mode', { mode: 'stop', server: 'upstream' })).error).toBeDefined();
    expect(await h.write()).toEqual({ ran: true });
    const answer = await h.tool('permission_mode', { mode: 'stop' });
    expect(answer).toMatchObject({ changed: true, mode: 'automatic', endedTasks: 0, endedSwarmRuns: 0 });
    expect(answer.stopped).toContain('/console');
    expect((await h.write()).error.code).toBe('stopped_by_owner');
    // Neither reading, nor choosing a mode, nor the management API with the agent's token brings it back.
    for (const args of [{}, { mode: 'review' }, { mode: 'automatic' }]) {
      expect((await h.tool('permission_mode', args)).stopped).toBeDefined();
    }
    expect((await h.post('resume', h.agentToken)).status).toBe(403);
    const both = await h.token(`${AGENT} ${MANAGE}`, OWNER, 'agent');
    expect((await h.post('resume', both)).json.error).toBe('separation_of_duties');
    expect((await h.write()).error.code).toBe('stopped_by_owner');
  });

  it('lets a client acting for the person stop, and only the person resume', async () => {
    const h = await setup();
    const delegated = await h.issuer.sign({ sub: OWNER, client_id: 'helper', scope: MANAGE, act: { sub: 'bot' } });
    expect((await h.post('stop', delegated)).status).toBe(200);
    expect((await h.post('resume', delegated)).json.error).toBe('principal_not_allowed');
    const robot = await h.service({}, MANAGE);
    expect((await h.post('stop', robot)).json.error).toBe('principal_not_allowed');
    expect((await h.post('resume', robot)).json.error).toBe('principal_not_allowed');
    expect((await h.write()).error.code).toBe('stopped_by_owner');
  });

  it("covers the person's service clients, and nobody else", async () => {
    const h = await setup();
    // The team has the same id as the person: only the kind of owner tells them apart.
    const team = { sub: 'aksvc_team', client_id: 'aksvc_team', owner_type: 'team' };
    const managers = [
      await h.service({}, MANAGE),
      await h.service(team, MANAGE),
      await h.token(MANAGE, 'user-2', 'console'),
    ];
    for (const token of managers) expect((await h.addConnection(token)).status).toBe(201);
    await h.post('stop');
    const callers = [await h.service(), await h.service(team), await h.token(AGENT, 'user-2', 'agent')];
    const answers = [];
    for (const token of callers) answers.push(await h.write(await h.mcp(token)));
    expect(answers).toEqual([
      { error: expect.objectContaining({ code: 'stopped_by_owner' }) },
      { ran: true },
      { ran: true },
    ]);
  });

  it('ends the background tasks of the person and of their service clients only', async () => {
    const h = await setup();
    // The gateway records a service client when it first manages something.
    await h.addConnection(await h.service({}, MANAGE));
    await job(h, 'waiting', OWNER);
    await job(h, 'running', OWNER, 'catalog_refresh', true);
    await job(h, 'robot', 'aksvc_robot');
    await job(h, 'swarm', OWNER, 'swarm_run');
    await job(h, 'stranger', 'user-2');
    expect((await h.post('stop')).json).toMatchObject({ tasks: 3 });
    const { results } = await h.db
      .prepare('SELECT id, status, cancel_requested_at IS NOT NULL AS asked FROM jobs ORDER BY id')
      .all();
    expect(results).toEqual([
      { id: 'robot', status: 'cancelled', asked: 1 },
      // Its runner is told, and settles it.
      { id: 'running', status: 'working', asked: 1 },
      { id: 'stranger', status: 'working', asked: 0 },
      { id: 'swarm', status: 'working', asked: 0 },
      { id: 'waiting', status: 'cancelled', asked: 1 },
    ]);
  });

  it('keeps the time of the first stop when it is repeated', async () => {
    const h = await setup();
    const first = (await h.post('stop')).json;
    await job(h, 'late', OWNER);
    expect((await h.post('stop')).json).toEqual({ ...first, tasks: 1 });
    expect((await h.api('GET', '/permissions', h.manager)).json.stoppedAt).toBe(first.stoppedAt);
  });

  it('works when the limits of changes and of calls are used up', async () => {
    const h = await setup();
    const day = 86_400_000;
    const now = Date.now();
    const start = now - (now % day);
    for (const bucket of ['api_mutation', 'tool_call']) {
      await h.db
        .prepare(
          `INSERT OR REPLACE INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at)
           VALUES (?, ?, ?, ?, 1000000, ?)`,
        )
        .bind(OWNER, bucket, day, start, start + day)
        .run();
    }
    expect((await h.write()).error.code).toBe('rate_limited');
    expect((await h.tool('permission_mode', { mode: 'stop', server: 'upstream' })).error.code).toBe('rate_limited');
    expect((await h.post('stop')).status).toBe(200);
    expect((await h.post('stop')).status).toBe(429);
    await h.db.prepare('DELETE FROM owner_stops').run();
    expect(await h.tool('permission_mode', { mode: 'stop' })).toMatchObject({ changed: true });
    expect((await h.tool('permission_mode', { mode: 'stop' })).error.code).toBe('rate_limited');
  });

  it('does not send a call approved while stopped, and keeps its approval for later', async () => {
    const h = await setup({ PERMISSION_PRESET: 'review' });
    const held = await h.write();
    expect(held).toMatchObject({ status: 'approval_required' });
    await h.post('stop');
    const decided = await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(decided.json.approval).toMatchObject({ status: 'approved' });
    expect(h.upstreamCalls).not.toContain('hop_meta');
    await h.post('resume');
    const args = { server: 'upstream', tool: 'hop_meta', arguments: {}, approvalId: held.approvalId };
    expect(await h.tool('mcp_call_tool', args)).toEqual({ ran: true });
  });
});

describe('stopping every agent: Swarm', () => {
  /** What the stop uses of the gateway, over the database of a Swarm. */
  const contextOf = (h: Awaited<ReturnType<typeof createSwarmHarness>>) =>
    ({
      db: h.db,
      config: { issuer: 'https://as.test' },
      audit: sqlAuditSink(h.db),
      now: () => h.clock.now,
      endStoppedWork: (owner: string) => h.service.endStopped(owner),
    }) as unknown as GatewayContext;

  it('ends the runs of every client, voids open approvals and refuses new ones until resumed', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    await h.fake.settle();
    const approvalId = await h.approved(swarmAgent({ clientId: 'other' }), task('key-2'));
    const ctx = contextOf(h);
    const told = vi.spyOn(h.link.runtime, 'command');
    expect(await stopAgents(ctx, swarmOwner())).toMatchObject({ tasks: 0, swarmRuns: 1 });
    // The stop itself tells the runtime, instead of the next look at the run or the schedule.
    expect(told.mock.calls.map(([, runId]) => runId)).toEqual([run.runId]);
    await h.later(60_000);
    const seen = value(await h.service.status(swarmOwner(), run.runId));
    expect(seen).toMatchObject({ finished: true, state: 'cancelled' });
    const [approval] = await h.rows<{ state: string }>('SELECT state FROM swarm_approvals WHERE id = ?', approvalId);
    expect(approval?.state).toBe('denied');

    const again = await h.service.start(swarmAgent(), task('key-3'), 'mcp');
    expect(again).toMatchObject({ ok: false, error: { code: 'emergency_stopped' } });
    expect(value(await h.service.preview(swarmAgent(), task('key-3')))).toMatchObject({
      blockedBy: 'emergency_stopped',
    });
    await resumeAgents(ctx, swarmOwner());
    expect(value(await h.service.start(swarmAgent(), task('key-3'), 'mcp')).status).toBe('approval_required');
  });

  it.each(['INSERT INTO swarm_runs', 'INSERT INTO swarm_approvals'])(
    'refuses a request that was already on its way (%s)',
    async (statement) => {
      const h = await createSwarmHarness();
      // Within the limits a run starts at once; above them the person is asked.
      const perRunMicros = statement.endsWith('approvals') ? 1_000_000 : 5_000_000;
      value(await h.service.lowerLimits(swarmOwner(), { perRunMicros }));
      const slow = interrupting(
        h.db,
        (sql) => sql.includes(statement),
        async () => void (await stopAgents(contextOf(h), swarmOwner())),
      );
      const answer = await h.serviceOver(slow.db).start(swarmAgent(), task('key-1', { capMicros: 3_000_000 }), 'mcp');
      expect(answer).toMatchObject({ ok: false, error: { code: 'emergency_stopped' } });
      expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
      expect(await h.rows('SELECT id FROM swarm_approvals')).toEqual([]);
    },
  );

  it("leaves Swarm's own stop in place when agents may work again", async () => {
    const h = await createSwarmHarness();
    value(await h.service.stopAll(swarmOwner()));
    await stopAgents(contextOf(h), swarmOwner());
    await resumeAgents(contextOf(h), swarmOwner());
    expect(await h.service.start(swarmAgent(), task(), 'mcp')).toMatchObject({
      ok: false,
      error: { code: 'emergency_stopped' },
    });
  });
});
