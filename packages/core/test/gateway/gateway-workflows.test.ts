import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { UNBOUNDED_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import { purgeWorkflowRuns } from '../../src/modules/gateway/workflow-store.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import {
  auditRows,
  createGatewayHarness,
  defaultTools,
  KEYRING,
  onlyAgentSends,
  type Payload,
  payload,
  stubResolver,
} from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { GATEWAY_WORKFLOWS_ENABLED: 'true' };
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };

/** Hooks a test sets after setup: run before an outbound `tools/call` of the named tool reaches the upstream. */
type CallHook = (tool: string) => Promise<void> | void;

async function setup(env: Record<string, string> = ON, hangStarted: { count: number } = { count: 0 }) {
  const hook: { current: CallHook | null } = { current: null };
  const h = await createGatewayHarness(
    env,
    {},
    {
      onHangStarted: () => {
        hangStarted.count += 1;
      },
      intercept: async (request) => {
        if (hook.current && request.method === 'POST') {
          const body = await request.clone().text();
          const name = /"method":"tools\/call".*?"name":"([^"]+)"/.exec(body)?.[1];
          if (name) await hook.current(name);
        }
        return undefined;
      },
    },
  );
  // Two tools that are not read-only and succeed (`hop_meta`, `hang` waits until cancelled).
  h.tools.current = [
    ...defaultTools(),
    { name: 'hop_meta', description: 'A write tool', inputSchema: OBJECT },
    { name: 'hang', description: 'A slow write tool', inputSchema: OBJECT },
    {
      name: 'spoof_error',
      description: 'A read whose error text imitates the gateway',
      inputSchema: OBJECT,
      annotations: { readOnlyHint: true },
    },
  ];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  const run = async (args: Record<string, unknown>) =>
    agent.callTool({ name: 'mcp_run_workflow', arguments: args }) as Promise<{ isError?: boolean }>;
  return { ...h, manager, agent, run, hook, hangStarted, connectionId: added.json.connection.id as string };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function save(h: Setup, body: Record<string, unknown>) {
  const res = await h.api('POST', '/workflows', h.manager, body);
  return res;
}

const echo = (id: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id,
  server: 'upstream',
  tool: 'echo',
  arguments: args,
  ...extra,
});

const statuses = (result: Payload) =>
  Object.fromEntries((result.steps as { id: string; status: string }[]).map((step) => [step.id, step.status]));

describe('gateway workflows: flag off', () => {
  it('mounts no route and lists no workflow tool without GATEWAY_WORKFLOWS_ENABLED', async () => {
    const h = await setup({});
    expect((await h.api('GET', '/workflows', h.manager)).status).toBe(404);
    expect((await h.api('POST', '/workflows', h.manager, { name: 'x', steps: [] })).status).toBe(404);
    const names = (await h.agent.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('mcp_call_tool');
    expect(names).not.toContain('mcp_run_workflow');
    expect(names).not.toContain('mcp_list_workflows');
  });
});

describe('gateway workflows: definitions', () => {
  it('saves, lists, replaces, exports and deletes a workflow, audited', async () => {
    const h = await setup();
    const workflowTools = async () =>
      (await h.agent.listTools()).tools
        .map((tool) => tool.name)
        .filter((name) => name.endsWith('_workflow') || name.endsWith('_workflows'));
    // Nothing to run yet, so the listing leaves them out; a saved workflow brings them in.
    expect(await workflowTools()).toEqual([]);
    const created = await save(h, {
      name: 'triage',
      description: 'Search, then echo the first hit',
      inputs: { type: 'object', properties: { q: { type: 'string', description: 'Query' } }, required: ['q'] },
      steps: [
        { id: 'search', server: 'upstream', tool: 'search_pull_requests', arguments: { text: { $ref: 'inputs.q' } } },
        echo('say', { text: { $ref: 'steps.search.content[0].text' } }, { when: { op: 'exists', ref: 'inputs.q' } }),
      ],
    });
    expect(created.status).toBe(201);
    expect((await workflowTools()).sort()).toEqual(['mcp_list_workflows', 'mcp_run_workflow']);
    const { id, revision } = created.json.workflow;
    expect(revision).toBe(1);
    expect((await h.api('GET', '/workflows', h.manager)).json.items.map((w: Payload) => w.name)).toEqual(['triage']);

    const listed = payload(await h.agent.callTool({ name: 'mcp_list_workflows', arguments: {} }));
    expect(listed.workflows[0]).toMatchObject({
      name: 'triage',
      steps: [{ id: 'search' }, { id: 'say', conditional: true }],
    });

    const skill = await h.api('GET', `/workflows/${id}/skill`, h.manager);
    expect(skill.status).toBe(200);
    expect(skill.json.name).toBe('triage');
    expect(skill.json.skill).toMatch(/^---\nname: triage\n/);
    expect(skill.json.skill).toContain('`search_pull_requests` on server `upstream`');
    expect(skill.json.skill).toContain('mcp_run_workflow');

    const stale = await h.api('PUT', `/workflows/${id}`, h.manager, { ...created.json.workflow, revision: 0 });
    expect(stale.status).toBe(400); // id, createdAt, ... are not part of a definition
    const body = { name: 'triage', inputs: created.json.workflow.inputs, steps: created.json.workflow.steps };
    expect((await h.api('PUT', `/workflows/${id}`, h.manager, { ...body, revision: 7 })).json.error).toBe('conflict');
    const replaced = await h.api('PUT', `/workflows/${id}`, h.manager, { ...body, description: 'v2', revision: 1 });
    expect(replaced.status).toBe(200);
    expect(replaced.json.workflow).toMatchObject({ revision: 2, description: 'v2' });

    expect((await save(h, body)).json.error).toBe('name_taken');
    expect((await h.api('DELETE', `/workflows/${id}`, h.manager)).status).toBe(204);
    expect((await h.api('GET', `/workflows/${id}`, h.manager)).status).toBe(404);
    const actions = [
      ...(await auditRows(h, 'gateway.workflow.add')),
      ...(await auditRows(h, 'gateway.workflow.update')),
      ...(await auditRows(h, 'gateway.workflow.remove')),
    ].map((row) => row.outcome);
    expect(actions.filter((outcome) => outcome === 'success')).toHaveLength(3);
  });

  it('refuses bad references, unknown operations and a token that can invoke', async () => {
    const h = await setup();
    const refused = async (steps: unknown[], error: string, inputs?: unknown) => {
      const res = await save(h, { name: 'bad', steps, ...(inputs ? { inputs } : {}) });
      expect(res.status, JSON.stringify(res.json)).toBe(400);
      expect(res.json.error).toBe(error);
      return res.json.message as string;
    };
    expect(
      await refused([echo('a', { text: { $ref: 'steps.b.content' } }), echo('b', {})], 'invalid_workflow'),
    ).toMatch(/forward reference/);
    expect(await refused([echo('a', { text: { $ref: 'steps.a.content' } })], 'invalid_workflow')).toMatch(/cycle/);
    expect(await refused([echo('a', { text: { $ref: 'steps.nope.content' } })], 'invalid_workflow')).toMatch(
      /unknown step/,
    );
    expect(
      await refused(
        [{ parallel: [echo('a', {}), echo('b', { text: { $ref: 'steps.a.content' } })] }],
        'invalid_workflow',
      ),
    ).toMatch(/parallel group/);
    expect(await refused([echo('a', { text: { $ref: 'inputs.missing' } })], 'invalid_workflow')).toMatch(/input/);
    expect(await refused([echo('a', { text: { $ref: 'steps.a' } })], 'invalid_workflow')).toMatch(/reference/);
    expect(await refused([echo('a', {}, { when: { op: 'matches', ref: 'inputs.q' } })], 'invalid_workflow')).toMatch(
      /op/,
    );
    expect(await refused([echo('a', {}), echo('a', {})], 'invalid_workflow')).toMatch(/unique/);
    await refused([{ id: 'a', server: 'nope', tool: 'echo', arguments: {} }], 'invalid_target');
    await refused([{ id: 'a', server: 'upstream', tool: 'not_catalogued', arguments: {} }], 'invalid_target');
    expect((await save(h, { name: 'bad name!', steps: [echo('a', {})] })).json.error).toBe('invalid_name');
    const tooMany = Array.from({ length: 21 }, (_, i) => echo(`s${i}`, {}));
    expect((await save(h, { name: 'big', steps: tooMany })).status).toBe(400);

    const invoker = await h.token('mcp:manage mcp:invoke', 'user-1', 'agent');
    const sod = await h.api('POST', '/workflows', invoker, { name: 'x', steps: [echo('a', {})] });
    expect(sod.json.error).toBe('separation_of_duties');
  });

  it('refuses a definition whose literals look like credentials, and never stores or exports them', async () => {
    const h = await setup();
    const cases = [
      { api_key: 'abcd1234' },
      { text: `Bearer ${'x'.repeat(24)}` },
      { text: `ghp_${'a'.repeat(36)}` },
      { nested: { client_secret: 42 } },
      { url: 'https://user:pass@example.test/path' },
    ];
    for (const args of cases) {
      const res = await save(h, { name: 'leaky', steps: [echo('a', args)] });
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('credential_in_definition');
      // The refusal names the path, never the value.
      for (const value of Object.values(args)) expect(res.json.message).not.toContain(JSON.stringify(value));
    }
    const inSchema = await save(h, {
      name: 'leaky',
      inputs: {
        type: 'object',
        properties: { token: { type: 'string', default: ['sk', 'live', 'abcdefgh12345678'].join('_') } },
      },
      steps: [echo('a', {})],
    });
    expect(inSchema.json.error).toBe('credential_in_definition');
    // A plain literal a credential-named property may take is refused too, whatever schema keyword holds it.
    for (const literal of [{ default: 'hunter2' }, { examples: ['s3cr3t'] }, { enum: ['hunter2'] }, { const: 'pw' }]) {
      const res = await save(h, {
        name: 'leaky',
        inputs: { type: 'object', properties: { db_password: { type: 'string', ...literal } } },
        steps: [echo('a', {})],
      });
      expect(res.json.error, JSON.stringify(literal)).toBe('credential_in_definition');
      expect(res.json.message).toMatch(/^inputs\.properties\.db_password\./);
      expect(res.json.message).not.toMatch(/hunter2|s3cr3t/);
    }
    // ... and so is a condition comparing a credential-named reference with a literal.
    const inCondition = await save(h, {
      name: 'leaky',
      inputs: { type: 'object', properties: { password: { type: 'string' } } },
      steps: [echo('a', {}, { when: { not: { op: 'eq', ref: 'inputs.password', value: 'hunter2' } } })],
    });
    expect(inCondition.json.error).toBe('credential_in_definition');
    expect(inCondition.json.message).toMatch(/^steps\.a\.when\.not\.value:/);
    // Ordinary defaults and comparisons stay allowed, as do a credential property's own words.
    const plain = await save(h, {
      name: 'plain',
      inputs: {
        type: 'object',
        properties: {
          mode: { type: 'string', default: 'fast', enum: ['fast', 'slow'] },
          api_key: { type: 'string', description: 'Your API key', title: 'API key' },
        },
      },
      steps: [echo('a', {}, { when: { op: 'eq', ref: 'inputs.mode', value: 'fast' } })],
    });
    expect(plain.status, JSON.stringify(plain.json)).toBe(201);
    // A reference under a credential-named key is fine: the value comes from the run's inputs.
    const ok = await save(h, {
      name: 'by_input',
      inputs: { type: 'object', properties: { key: { type: 'string' } } },
      steps: [echo('a', { api_key: { $ref: 'inputs.key' }, enabled: true })],
    });
    expect(ok.status).toBe(201);
    const { results } = await h.db.prepare('SELECT definition FROM gateway_workflows').all<{ definition: string }>();
    expect(results.map((row) => row.definition).join('')).not.toMatch(/sk_live|ghp_|Bearer x/);
  });
});

describe('gateway workflows: skill export', () => {
  it('keeps owner-chosen input names inside their code span', async () => {
    const h = await setup();
    const key = 'a`b\n# Injected heading\n- `x';
    const saved = await save(h, {
      name: 'odd_inputs',
      inputs: { type: 'object', properties: { [key]: { type: 'string', description: 'One\n## Also injected' } } },
      steps: [echo('a', {})],
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    const skill = (await h.api('GET', `/workflows/${saved.json.workflow.id}/skill`, h.manager)).json.skill as string;
    expect(skill).not.toMatch(/^# Injected/m);
    expect(skill).not.toMatch(/^## Also injected/m);
    expect(skill).toContain('- ``a`b # Injected heading - `x`` (string). One ## Also injected');
    // The export and the save-time refusal agree on where a credential goes.
    expect(skill).toContain('Pass a credential only in an input the');
  });
});

describe('gateway workflows: owner isolation', () => {
  it("never shows, changes, runs or reports another owner's workflow", async () => {
    const h = await setup();
    const created = await save(h, { name: 'mine', steps: [echo('a', { text: 'hi' })] });
    const { id } = created.json.workflow;
    const done = payload(await h.run({ workflow: 'mine' }));
    expect(done.status).toBe('completed');

    const otherManager = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', '/workflows', otherManager)).json.items).toEqual([]);
    expect((await h.api('GET', `/workflows/${id}`, otherManager)).status).toBe(404);
    expect((await h.api('GET', `/workflows/${id}/skill`, otherManager)).status).toBe(404);
    expect((await h.api('GET', `/workflows/${id}/runs`, otherManager)).status).toBe(404);
    expect((await h.api('GET', `/workflows/${id}/runs/${done.runId}`, otherManager)).status).toBe(404);
    expect((await h.api('PUT', `/workflows/${id}`, otherManager, { name: 'x', steps: [echo('a', {})] })).status).toBe(
      404,
    );
    expect((await h.api('DELETE', `/workflows/${id}`, otherManager)).status).toBe(404);

    const otherAgent = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    const listed = payload(await otherAgent.callTool({ name: 'mcp_list_workflows', arguments: {} }));
    expect(listed.workflows).toEqual([]);
    const refused = payload(await otherAgent.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'mine' } }));
    expect(refused.error.code).toBe('workflow_not_found');
    expect((await h.api('GET', `/workflows/${id}`, h.manager)).status).toBe(200);
  });
});

describe('gateway workflows: execution', () => {
  it('runs a branching flow: a false condition skips its step, references read earlier outputs', async () => {
    const h = await setup();
    await save(h, {
      name: 'branch',
      inputs: {
        type: 'object',
        properties: { mode: { type: 'string' }, text: { type: 'string' } },
        required: ['mode'],
      },
      steps: [
        echo('first', { text: { $ref: 'inputs.text' } }),
        echo('fast', { text: 'fast path' }, { when: { op: 'eq', ref: 'inputs.mode', value: 'fast' } }),
        echo(
          'slow',
          { text: { $ref: 'steps.first.content[0].text' } },
          { when: { not: { op: 'eq', ref: 'inputs.mode', value: 'fast' } } },
        ),
        echo(
          'after',
          { text: 'done' },
          {
            when: {
              or: [
                { op: 'exists', ref: 'steps.fast.content' },
                { op: 'eq', ref: 'steps.slow.isError', value: false },
              ],
            },
          },
        ),
      ],
    });
    const fast = payload(await h.run({ workflow: 'branch', inputs: { mode: 'fast', text: 'hello' } }));
    expect(fast.status).toBe('completed');
    expect(statuses(fast)).toEqual({ first: 'completed', fast: 'completed', slow: 'skipped', after: 'completed' });
    expect(fast.outputs.fast.content[0].text).toBe('fast path');

    const slow = payload(await h.run({ workflow: 'branch', inputs: { mode: 'slow', text: 'hello' } }));
    expect(statuses(slow)).toEqual({ first: 'completed', fast: 'skipped', slow: 'completed', after: 'completed' });
    expect(slow.outputs.slow.content[0].text).toBe('hello');

    const invalid = payload(await h.run({ workflow: 'branch', inputs: { text: 'no mode' } }));
    expect(invalid.error.code).toBe('invalid_arguments');

    // Every step was a governed call, audited under its own invocation id.
    const calls = await auditRows(h, 'gateway.tool.invoke');
    expect(calls.filter((row) => row.outcome === 'success')).toHaveLength(6);
    const workflowId = (await h.api('GET', '/workflows', h.manager)).json.items[0].id;
    const detail = await h.api('GET', `/workflows/${workflowId}/runs/${fast.runId}`, h.manager);
    expect(detail.status).toBe(200);
    expect(detail.json.run).toMatchObject({ status: 'completed', outcomeUnknown: false, resumable: false });
    expect(detail.json.steps.map((s: Payload) => [s.stepId, s.status])).toEqual([
      ['first', 'completed'],
      ['fast', 'completed'],
      ['slow', 'skipped'],
      ['after', 'completed'],
    ]);
    const first = detail.json.steps[0];
    expect(first.argsDigest).toMatch(/^sha256:/);
    expect(calls.map((row) => row.detail.invocationId)).toContain(first.invocationId);
    // The history holds digests and codes, never the argument or result values.
    const stored = await h.db.prepare('SELECT * FROM gateway_workflow_run_steps').all();
    expect(JSON.stringify(stored.results)).not.toContain('hello');
    expect(JSON.stringify(stored.results)).not.toContain('fast path');
  });

  it('runs a parallel group and lets a later step read both outputs', async () => {
    const h = await setup();
    await save(h, {
      name: 'fanout',
      steps: [
        { parallel: [echo('left', { text: 'L' }), echo('right', { text: 'R' })] },
        echo(
          'join',
          { text: { $ref: 'steps.right.content[0].text' } },
          {
            when: { op: 'eq', ref: 'steps.left.content[0].text', value: 'L' },
          },
        ),
      ],
    });
    const result = payload(await h.run({ workflow: 'fanout' }));
    expect(result.status).toBe('completed');
    expect(statuses(result)).toEqual({ left: 'completed', right: 'completed', join: 'completed' });
    expect(result.outputs.join.content[0].text).toBe('R');
  });

  it('never retries a write that timed out and reports its outcome as unknown', async () => {
    const h = await setup();
    await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.connectionId}/hang`,
      action: 'invoke',
      effect: 'allow',
    });
    await save(h, {
      name: 'slow_write',
      steps: [
        { id: 'write', server: 'upstream', tool: 'hang', arguments: { text: 'x' }, timeoutMs: 300, retries: 2 },
        echo('never', { text: 'after' }),
      ],
    });
    const raw = await h.run({ workflow: 'slow_write' });
    const result = payload(raw);
    expect(raw.isError).toBe(true);
    expect(result).toMatchObject({ status: 'failed', failedStep: 'write', errorCode: 'timeout', outcomeUnknown: true });
    expect(result.message).toMatch(/Check whether its effect happened/);
    expect(statuses(result)).toEqual({ write: 'timeout' });
    expect(h.hangStarted.count).toBe(1);
    const runs = await h.api(
      'GET',
      `/workflows/${(await h.api('GET', '/workflows', h.manager)).json.items[0].id}/runs`,
      h.manager,
    );
    expect(runs.json.items[0]).toMatchObject({ status: 'failed', errorCode: 'timeout', outcomeUnknown: true });
  });

  it('retries a read-only step after a timeout, up to its retries', async () => {
    const h = await setup();
    // `hang` stays a write; mark a read-only copy of it through the catalog's risk.
    await h.db.prepare("UPDATE catalog_tools SET risk = 'read' WHERE name = 'hang'").run();
    await save(h, {
      name: 'slow_read',
      steps: [{ id: 'read', server: 'upstream', tool: 'hang', arguments: {}, timeoutMs: 200, retries: 1 }],
    });
    const result = payload(await h.run({ workflow: 'slow_read' }));
    expect(result).toMatchObject({ status: 'failed', errorCode: 'timeout', outcomeUnknown: false });
    expect(result.steps[0]).toMatchObject({ status: 'timeout', attempts: 2 });
    expect(h.hangStarted.count).toBe(2);
  });

  it('denies the next step when a deny policy lands mid-run, and stops the run', async () => {
    const h = await setup();
    await save(h, {
      name: 'revoked',
      steps: [
        echo('first', { text: 'one' }),
        { id: 'second', server: 'upstream', tool: 'search_pull_requests', arguments: { text: 'two' } },
        echo('third', { text: 'three' }),
      ],
    });
    let added = false;
    h.hook.current = async (tool) => {
      if (tool !== 'echo' || added) return;
      added = true;
      const res = await h.api('POST', '/policies', h.manager, {
        level: 'tool',
        target: `${h.connectionId}/search_pull_requests`,
        action: 'invoke',
        effect: 'deny',
      });
      expect(res.status).toBeLessThan(300);
    };
    const result = payload(await h.run({ workflow: 'revoked' }));
    expect(result).toMatchObject({ status: 'failed', failedStep: 'second', errorCode: 'policy_denied' });
    expect(statuses(result)).toEqual({ first: 'completed', second: 'denied' });
    const denied = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'denied');
    expect(denied).toHaveLength(1);
  });

  it('blocks on an approval, then resumes from the blocked step with the stored outputs', async () => {
    const h = await setup();
    const saved = await save(h, {
      name: 'gated',
      inputs: { type: 'object', properties: { text: { type: 'string' } } },
      steps: [
        echo('read', { text: { $ref: 'inputs.text' } }),
        {
          id: 'write',
          server: 'upstream',
          tool: 'hop_meta',
          arguments: { text: { $ref: 'steps.read.content[0].text' } },
        },
        echo('report', { text: { $ref: 'steps.write.content[0].text' } }),
      ],
    });
    const workflowId = saved.json.workflow.id;
    const blocked = payload(await h.run({ workflow: 'gated', inputs: { text: 'stored value' } }));
    expect(blocked).toMatchObject({ status: 'blocked', blockedStep: 'write' });
    expect(blocked.approvalUrl).toContain(blocked.approvalId);
    expect(statuses(blocked)).toEqual({ read: 'completed', write: 'blocked' });
    const blockedRun = await h.api('GET', `/workflows/${workflowId}/runs/${blocked.runId}`, h.manager);
    expect(blockedRun.json.run).toMatchObject({ status: 'blocked', resumable: true });
    expect(blockedRun.json.steps[1]).toMatchObject({
      stepId: 'write',
      status: 'blocked',
      approvalId: blocked.approvalId,
    });
    // The resume state is sealed: the stored row never holds the inputs or outputs in clear.
    const row = await h.db
      .prepare('SELECT resume_state FROM gateway_workflow_runs WHERE id = ?')
      .bind(blocked.runId)
      .first<{ resume_state: string }>();
    expect(row?.resume_state).toBeTruthy();
    expect(row?.resume_state).not.toContain('stored value');

    // While the owner stopped every agent it does not resume, and stays resumable.
    await h.db.prepare("INSERT INTO owner_stops (owner, stopped_at) VALUES ('user-1', 1)").run();
    const stopped = payload(await h.run({ runId: blocked.runId, approvalId: blocked.approvalId }));
    expect(stopped.error.code).toBe('stopped_by_owner');
    await h.db.prepare('DELETE FROM owner_stops').run();

    // Resuming before the decision keeps the run blocked on the same approval.
    const early = payload(await h.run({ runId: blocked.runId, approvalId: blocked.approvalId }));
    expect(early).toMatchObject({ status: 'blocked', approvalId: blocked.approvalId });
    // Another client of the same owner cannot resume it, nor a wrong approval id.
    const stranger = await h.mcp(await h.token(AGENT, 'user-1', 'other-agent'));
    const foreign = payload(
      await stranger.callTool({
        name: 'mcp_run_workflow',
        arguments: { runId: early.runId, approvalId: early.approvalId },
      }),
    );
    expect(foreign.error.code).toBe('run_not_found');
    expect(payload(await h.run({ runId: early.runId, approvalId: 'nope' })).error.code).toBe('approval_mismatch');

    const decided = await h.api('POST', `/approvals/${early.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(decided.status).toBe(200);
    const resumed = payload(await h.run({ runId: early.runId, approvalId: early.approvalId }));
    expect(resumed.status).toBe('completed');
    expect(statuses(resumed)).toEqual({ read: 'completed', write: 'completed', report: 'completed' });
    expect(resumed.outputs.report.content[0].text).toBe('meta');
    // The read step ran once: the resume used its stored output.
    const reads = (await auditRows(h, 'gateway.tool.invoke')).filter(
      (r) => r.outcome === 'success' && r.detail.tool === 'echo',
    );
    expect(reads).toHaveLength(2);
    expect(payload(await h.run({ runId: early.runId, approvalId: early.approvalId })).error.code).toBe(
      'run_not_blocked',
    );
    const detail = await h.api('GET', `/workflows/${workflowId}/runs/${early.runId}`, h.manager);
    expect(detail.json.run).toMatchObject({ status: 'completed', resumable: false });
    expect(detail.json.steps.find((s: Payload) => s.stepId === 'write').approvalId).toBe(early.approvalId);
    const after = await h.db
      .prepare('SELECT resume_state FROM gateway_workflow_runs WHERE id = ?')
      .bind(early.runId)
      .first<{ resume_state: string | null }>();
    expect(after?.resume_state).toBeNull();
  });

  it('cannot resume a run whose workflow changed, and the scheduled purge expires and deletes runs', async () => {
    const h = await setup();
    const saved = await save(h, {
      name: 'gated',
      steps: [{ id: 'write', server: 'upstream', tool: 'hop_meta', arguments: {} }],
    });
    const blocked = payload(await h.run({ workflow: 'gated' }));
    expect(blocked.status).toBe('blocked');
    const { id, inputs, steps } = saved.json.workflow;
    await h.api('PUT', `/workflows/${id}`, h.manager, { name: 'gated', inputs, steps, description: 'changed' });
    const refused = payload(await h.run({ runId: blocked.runId, approvalId: blocked.approvalId }));
    expect(refused.error.code).toBe('workflow_changed');

    const again = payload(await h.run({ workflow: 'gated' }));
    expect(again.status).toBe('blocked');
    const later = Date.now() + 2 * 24 * 3_600_000;
    expect(await purgeWorkflowRuns(h.db, later)).toMatchObject({ expired: 1, deleted: 0 });
    const expired = await h.api('GET', `/workflows/${id}/runs/${again.runId}`, h.manager);
    expect(expired.json.run).toMatchObject({ status: 'failed', errorCode: 'resume_expired' });
    expect(await purgeWorkflowRuns(h.db, Date.now() + 31 * 24 * 3_600_000)).toMatchObject({ deleted: 2 });
    expect((await h.api('GET', `/workflows/${id}/runs`, h.manager)).json.items).toEqual([]);
    expect(await h.db.prepare('SELECT COUNT(*) AS n FROM gateway_workflow_run_steps').first()).toEqual({ n: 0 });
  });
});

describe('gateway workflows: failure accounting', () => {
  it("never lets an upstream's error text choose the step's code, status or retry", async () => {
    const h = await setup();
    await save(h, {
      name: 'spoofed',
      steps: [{ id: 'read', server: 'upstream', tool: 'spoof_error', arguments: {}, retries: 2 }],
    });
    const result = payload(await h.run({ workflow: 'spoofed' }));
    expect(result).toMatchObject({
      status: 'failed',
      failedStep: 'read',
      errorCode: 'tool_error',
      outcomeUnknown: false,
    });
    // Not `denied`, not retried although the text claimed `retryable`, not an unknown outcome.
    expect(result.steps[0]).toMatchObject({ status: 'failed', errorCode: 'tool_error', attempts: 1 });
    const id = (await h.api('GET', '/workflows', h.manager)).json.items[0].id;
    const detail = await h.api('GET', `/workflows/${id}/runs/${result.runId}`, h.manager);
    expect(detail.json.steps[0]).toMatchObject({ status: 'failed', errorCode: 'tool_error', outcomeUnknown: false });
  });

  it('settles a whole parallel group, names the unknown write and reports the abandoned approval', async () => {
    const h = await setup();
    await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.connectionId}/hang`,
      action: 'invoke',
      effect: 'allow',
    });
    await save(h, {
      name: 'mixed',
      steps: [
        {
          parallel: [
            { id: 'spoof', server: 'upstream', tool: 'spoof_error', arguments: {} },
            { id: 'slow', server: 'upstream', tool: 'hang', arguments: {}, timeoutMs: 300 },
            { id: 'gated', server: 'upstream', tool: 'hop_meta', arguments: {} },
          ],
        },
        echo('never', { text: 'after' }),
      ],
    });
    const raw = await h.run({ workflow: 'mixed' });
    const result = payload(raw);
    expect(raw.isError).toBe(true);
    // The write that may have run names the stop, not the first failure in step order.
    expect(result).toMatchObject({ status: 'failed', failedStep: 'slow', errorCode: 'timeout', outcomeUnknown: true });
    expect(result.message).toContain('Step "slow" may have run');
    expect(statuses(result)).toEqual({ spoof: 'failed', slow: 'timeout', gated: 'blocked' });
    const gated = result.steps.find((step: Payload) => step.id === 'gated');
    expect(result.abandonedApprovals).toEqual([{ step: 'gated', approvalId: gated.approvalId }]);
    expect(result.message).toContain('were withdrawn');
    const [audit] = (await auditRows(h, 'gateway.workflow.run')).filter((row) => row.detail.status === 'failed');
    expect(audit?.detail).toMatchObject({ failedStep: 'slow', abandonedApprovals: gated.approvalId });
    expect(audit?.detail.approvalId).toBeUndefined();
    const id = (await h.api('GET', '/workflows', h.manager)).json.items[0].id;
    const detail = await h.api('GET', `/workflows/${id}/runs/${result.runId}`, h.manager);
    expect(detail.json.run).toMatchObject({ status: 'failed', failedStep: 'slow', resumable: false });
    expect(detail.json.steps.map((step: Payload) => [step.stepId, step.status, step.approvalId])).toEqual([
      ['spoof', 'failed', null],
      ['slow', 'timeout', null],
      ['gated', 'blocked', gated.approvalId],
    ]);
  });

  it('keeps a resumed run claimed, so the scheduled purge during the resume leaves it running', async () => {
    const h = await setup();
    await save(h, {
      name: 'gated',
      steps: [{ id: 'write', server: 'upstream', tool: 'hop_meta', arguments: {} }, echo('after', { text: 'x' })],
    });
    const blocked = payload(await h.run({ workflow: 'gated' }));
    expect(blocked.status).toBe('blocked');
    // The approval took an hour: the run started (and was last claimed) long before the resume.
    await h.db
      .prepare('UPDATE gateway_workflow_runs SET started_at = started_at - ?, claimed_at = claimed_at - ? WHERE id = ?')
      .bind(3_600_000, 3_600_000, blocked.runId)
      .run();
    // A blocked run is not running, so the purge leaves it alone before the resume.
    expect(await purgeWorkflowRuns(h.db, Date.now())).toMatchObject({ interrupted: 0, expired: 0 });
    await onlyAgentSends(h);
    expect(
      (await h.api('POST', `/approvals/${blocked.approvalId}/decision`, h.manager, { decision: 'approved' })).status,
    ).toBe(200);
    const purged: number[] = [];
    h.hook.current = async (tool) => {
      if (tool === 'hop_meta') purged.push((await purgeWorkflowRuns(h.db, Date.now())).interrupted);
    };
    const resumed = payload(await h.run({ runId: blocked.runId, approvalId: blocked.approvalId }));
    expect(purged).toEqual([0]);
    expect(resumed.status).toBe('completed');
    const id = (await h.api('GET', '/workflows', h.manager)).json.items[0].id;
    expect((await h.api('GET', `/workflows/${id}/runs/${blocked.runId}`, h.manager)).json.run).toMatchObject({
      status: 'completed',
      errorCode: null,
    });
    // A run whose runtime stopped long after its claim is still recorded as interrupted.
    await h.db
      .prepare("UPDATE gateway_workflow_runs SET status = 'running', claimed_at = claimed_at - ? WHERE id = ?")
      .bind(3_600_000, blocked.runId)
      .run();
    expect(await purgeWorkflowRuns(h.db, Date.now())).toMatchObject({ interrupted: 1 });
  });

  it('never drops a resumable blocked run to keep under the per-owner run cap', async () => {
    const h = await setup();
    await save(h, { name: 'gated', steps: [{ id: 'write', server: 'upstream', tool: 'hop_meta', arguments: {} }] });
    await save(h, { name: 'quick', steps: [echo('a', { text: 'x' })] });
    const blocked = payload(await h.run({ workflow: 'gated' }));
    expect(blocked.status).toBe('blocked');
    const run = await h.db
      .prepare('SELECT workflow_id, workflow_revision, client_id, started_at FROM gateway_workflow_runs WHERE id = ?')
      .bind(blocked.runId)
      .first<{ workflow_id: string; workflow_revision: number; client_id: string; started_at: number }>();
    if (!run) throw new Error('the blocked run is missing');
    // 600 finished runs, all newer than the blocked one.
    await h.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
         INSERT INTO gateway_workflow_runs (owner, id, workflow_id, workflow_revision, client_id, status, started_at,
           claimed_at, finished_at)
         SELECT 'user-1', 'filler-' || i, ?, ?, ?, 'completed', ? + i, ? + i, ? + i FROM n`,
      )
      .bind(run.workflow_id, run.workflow_revision, run.client_id, run.started_at, run.started_at, run.started_at)
      .run();
    expect(payload(await h.run({ workflow: 'quick' })).status).toBe('completed');
    const counts = await h.db
      .prepare(
        `SELECT SUM(status = 'blocked') AS blocked, SUM(status = 'completed') AS finished FROM gateway_workflow_runs
         WHERE owner = 'user-1'`,
      )
      .first<{ blocked: number; finished: number }>();
    // The cap keeps the newest finished runs (and the new one), and the blocked run stays resumable.
    expect(counts).toEqual({ blocked: 1, finished: 500 });
    expect(
      (await h.api('POST', `/approvals/${blocked.approvalId}/decision`, h.manager, { decision: 'approved' })).status,
    ).toBe(200);
    expect(payload(await h.run({ runId: blocked.runId, approvalId: blocked.approvalId })).status).toBe('completed');
  });
});

describe('gateway workflows: scheduled retention', () => {
  const services = (flags: Record<string, string>): ModuleServices => {
    const db = openNodeSqlite();
    const settings: Record<string, string> = {
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      OAUTH_ISSUER: 'https://as.test',
      AUTH_MODE: 'required',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
    };
    Object.assign(settings, flags);
    return {
      config: parseConfig(settings, { version: '0.0.0-test' }),
      db,
      audit: sqlAuditSink(db),
      authenticate: async () => new Response(null, { status: 401 }),
    };
  };

  it('purges workflow runs only with GATEWAY_WORKFLOWS_ENABLED', async () => {
    const module = createGatewayModule({ resolver: stubResolver });
    const on = await module.runScheduled(services(ON), { runBudget: UNBOUNDED_RUN_BUDGET });
    expect(on.workflowRuns).toEqual({ expired: 0, interrupted: 0, deleted: 0 });
    expect(on.failed).toEqual([]);
    const off = await module.runScheduled(services({}), { runBudget: UNBOUNDED_RUN_BUDGET });
    expect(off.workflowRuns).toBeUndefined();
  });
});
