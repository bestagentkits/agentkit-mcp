import { describe, expect, it } from 'vitest';
import { MAX_WORKFLOWS_PER_OWNER } from '../../src/modules/gateway/workflow-limits.js';
import { auditRows, createGatewayHarness, defaultTools, type Payload, payload } from './gateway-harness.js';

const AGENT = 'mcp:discover mcp:invoke';

async function setup(mode: 'review' | 'automatic') {
  const h = await createGatewayHarness({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
  h.tools.current = [
    ...defaultTools(),
    {
      name: 'hop_meta',
      description: 'A write tool',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
  ];
  const manager = await h.token('mcp:manage', 'user-1', 'console');
  expect((await h.addConnection(manager)).status).toBe(201);
  if (mode === 'automatic') {
    expect((await h.api('PUT', '/permissions', manager, { mode: 'allow_all' })).status).toBe(200);
  }
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  const save = async (body: Record<string, unknown>) => {
    const result = await agent.callTool({ name: 'mcp_save_workflow', arguments: body });
    return { ...payload(result), isError: result.isError === true, text: JSON.stringify(result) } as Payload;
  };
  const listed = async () => payload(await agent.callTool({ name: 'mcp_list_workflows', arguments: {} }));
  const stored = async () => (await h.api('GET', '/workflows', manager)).json.items as Payload[];
  const decide = (id: string, decision: 'approved' | 'denied') =>
    h.api('POST', `/approvals/${id}/decision`, manager, { decision });
  return { ...h, manager, agent, save, listed, stored, decide };
}

const step = (id: string, tool: string, args: Record<string, unknown> = {}) => ({
  id,
  server: 'upstream',
  tool,
  arguments: args,
});
const workflow = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ name: 'report', steps, ...extra });
const say = step('say', 'echo', { text: 'hi' });
const hop = step('hop', 'hop_meta', { text: 'go' });

describe('mcp_save_workflow with review on', () => {
  it('waits for the owner, shows the whole definition and is saved by the approval', async () => {
    const h = await setup('review');
    const first = await h.save(workflow([say, hop], { description: 'Say, then hop' }));
    expect(first).toMatchObject({ status: 'waiting_for_owner', reason: 'review_mode' });
    expect(first.approvalUrl).toContain(first.approvalId);
    expect(await h.stored()).toEqual([]);
    const early = await h.agent.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'report' } });
    expect(early.isError).toBe(true);
    expect((await h.listed()).waitingForOwner).toEqual([{ name: 'report', approvalUrl: first.approvalUrl }]);
    expect((await h.save(workflow([say, hop], { description: 'Say, then hop' }))).approvalId).toBe(first.approvalId);

    const shown = (await h.api('GET', `/approvals/${first.approvalId}`, h.manager)).json.approval;
    expect(shown.tool).toMatchObject({ title: 'Save workflow "report"', current: true });
    expect(shown.arguments).toMatchObject({
      saveWorkflow: 'report',
      workflow: { description: 'Say, then hop', steps: [{ tool: 'echo' }, { tool: 'hop_meta' }] },
    });
    expect(shown.alwaysAllowTarget).toBeNull();
    expect(shown.connectionName).toBe('your saved workflows');

    const decided = await h.decide(first.approvalId, 'approved');
    expect(decided.status).toBe(200);
    expect(decided.json.approval.status).toBe('consumed');
    expect(await h.stored()).toMatchObject([{ name: 'report', revision: 1 }]);
    expect((await h.listed()).waitingForOwner).toBeUndefined();
    expect((await auditRows(h, 'gateway.workflow.add')).map((row) => row.detail.proposedBy)).toEqual(['agent']);
    expect((await auditRows(h, 'gateway.workflow.propose')).map((row) => row.outcome)).toContain('approval_required');
  });

  it('stores nothing when the owner declines', async () => {
    const h = await setup('review');
    const declined = await h.save(workflow([say]));
    expect((await h.decide(declined.approvalId, 'denied')).status).toBe(200);
    expect(await h.stored()).toEqual([]);
    expect((await h.listed()).waitingForOwner).toBeUndefined();
  });

  it('refuses to approve a change that went stale, says why and leaves it to be denied', async () => {
    const h = await setup('review');
    const shown = async (id: string) => (await h.api('GET', `/approvals/${id}`, h.manager)).json.approval;
    const waiting = await h.save(workflow([say]));
    expect(await shown(waiting.approvalId)).toMatchObject({ blocked: null, tool: { current: true } });
    expect((await h.api('POST', '/workflows', h.manager, workflow([hop]))).status).toBe(201);
    const stale = await shown(waiting.approvalId);
    expect(stale.tool.current).toBe(false);
    expect(stale.blocked).toContain('another of your workflows now has this name');
    const refused = await h.decide(waiting.approvalId, 'approved');
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ error: 'name_taken', message: stale.blocked });
    expect((await shown(waiting.approvalId)).status).toBe('pending');
    expect(await h.stored()).toMatchObject([{ revision: 1, steps: [{ tool: 'hop_meta' }] }]);
    expect((await h.decide(waiting.approvalId, 'denied')).status).toBe(200);

    // A change to a workflow that the owner edited or deleted meanwhile.
    const change = await h.save(workflow([say]));
    const [mine] = await h.stored();
    expect((await h.api('PUT', `/workflows/${mine?.id}`, h.manager, workflow([hop, say]))).status).toBe(200);
    expect((await h.decide(change.approvalId, 'approved')).json.error).toBe('workflow_changed');
    expect((await h.api('DELETE', `/workflows/${mine?.id}`, h.manager)).status).toBe(204);
    expect((await h.decide(change.approvalId, 'approved')).json.error).toBe('workflow_deleted');
    expect(await h.stored()).toEqual([]);
  });

  it('answers success when exactly this change was stored meanwhile', async () => {
    const h = await setup('review');
    const waiting = await h.save(workflow([say]));
    expect((await h.api('POST', '/workflows', h.manager, workflow([say]))).status).toBe(201);
    const decided = await h.decide(waiting.approvalId, 'approved');
    expect(decided.json.approval.status).toBe('consumed');
    expect(await h.stored()).toMatchObject([{ revision: 1 }]);
    expect((await h.listed()).waitingForOwner).toBeUndefined();
  });

  it('says so when the name is taken between the decision and the save', async () => {
    const h = await setup('review');
    const waiting = await h.save(workflow([say]));
    await h.db
      .prepare(
        `CREATE TRIGGER race AFTER UPDATE OF status ON approvals WHEN NEW.status = 'approved' BEGIN
           INSERT INTO gateway_workflows (owner, id, name, description, definition, revision, created_at, updated_at)
           VALUES ('user-1', 'other', 'report', '', '{"inputs":{},"steps":[]}', 1, 0, 0);
         END`,
      )
      .run();
    const refused = await h.decide(waiting.approvalId, 'approved');
    expect(refused).toMatchObject({ status: 409, json: { error: 'name_taken' } });
    expect(await h.stored()).toMatchObject([{ id: 'other', steps: [] }]);
  });

  it('refuses to approve a new workflow over the limit until a slot is free', async () => {
    const h = await setup('review');
    const waiting = await h.save(workflow([say]));
    for (let n = 0; n < MAX_WORKFLOWS_PER_OWNER; n++) {
      await h.db
        .prepare(
          `INSERT INTO gateway_workflows (owner, id, name, description, definition, revision, created_at, updated_at)
           VALUES ('user-1', ?, ?, '', '{"inputs":{},"steps":[]}', 1, 0, 0)`,
        )
        .bind(`w${n}`, `w${n}`)
        .run();
    }
    const refused = await h.decide(waiting.approvalId, 'approved');
    expect(refused).toMatchObject({ status: 409, json: { error: 'limit_reached' } });
    expect((await h.api('DELETE', '/workflows/w0', h.manager)).status).toBe(204);
    expect((await h.decide(waiting.approvalId, 'approved')).json.approval.status).toBe('consumed');
  });

  it('keeps one waiting change per name', async () => {
    const h = await setup('review');
    const older = await h.save(workflow([say]));
    const newer = await h.save(workflow([hop]));
    expect(newer.approvalId).not.toBe(older.approvalId);
    expect((await h.decide(older.approvalId, 'approved')).status).not.toBe(200);
    expect((await h.decide(newer.approvalId, 'approved')).status).toBe(200);
    expect(await h.stored()).toMatchObject([{ steps: [{ tool: 'hop_meta' }] }]);
  });

  it('takes inputs written as the properties alone as an object schema', async () => {
    const h = await setup('automatic');
    const forecast = step('say', 'echo', { text: { $ref: 'inputs.city' } });
    const saved = await h.save(workflow([forecast], { inputs: { city: { type: 'string' } } }));
    expect(saved).toMatchObject({ status: 'saved' });
    expect(await h.stored()).toMatchObject([{ inputs: { type: 'object', properties: { city: { type: 'string' } } } }]);
    // Anything else that is not an object schema is refused with the shape to send.
    const refused = await h.save(workflow([say], { inputs: { city: 'string' } }));
    expect(refused.text).toContain('must be an object schema, such as');
  });

  it('refuses what the management API refuses', async () => {
    const h = await setup('review');
    expect((await h.save(workflow([step('a', 'missing')]))).text).toContain('invalid_target');
    expect((await h.save(workflow([step('a', 'echo', { text: { $ref: 'steps.b.content' } })]))).text).toContain(
      'invalid_workflow',
    );
    const key = ['sk', 'live', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('_');
    const leaked = await h.save(workflow([step('a', 'echo', { text: key })]));
    expect(leaked.text).toContain('credential_in_definition');
    expect(leaked.text).not.toContain(key);
    const large = await h.save(workflow([step('a', 'echo', { text: 'word '.repeat(4000) })]));
    expect(large.text).toContain('too_large_to_review');
    expect((await h.api('GET', '/approvals', h.manager)).json.items).toEqual([]);
  });

  it('is not offered to a service client', async () => {
    const h = await setup('review');
    const service = await h.issuer.sign(
      { sub: 'bot', client_id: 'bot', principal_type: 'service', owner_type: 'user', owner_id: 'user-1', scope: AGENT },
      { expiresIn: '60s' },
    );
    const names = (await (await h.mcp(service)).listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('mcp_run_workflow');
    expect(names).not.toContain('mcp_save_workflow');
  });
});

describe('mcp_save_workflow in Automatic mode', () => {
  it('saves at once, runs, and needs no approval to do less', async () => {
    const h = await setup('automatic');
    expect(await h.save(workflow([say, hop]))).toMatchObject({ status: 'saved', revision: 1 });
    const run = payload(await h.agent.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'report' } }));
    expect(run.status).toBe('completed');
    expect(await h.save(workflow([say, hop]))).toMatchObject({ status: 'unchanged', revision: 1 });
    expect(await h.save(workflow([say, hop], { description: 'v2' }))).toMatchObject({ status: 'saved', revision: 2 });
    expect(await h.save(workflow([say]))).toMatchObject({ status: 'saved', revision: 3 });
    expect((await h.api('GET', '/approvals', h.manager)).json.items).toEqual([]);
  });

  it('asks before a replacement does more, keeping the current version until then', async () => {
    const h = await setup('automatic');
    await h.save(workflow([say]));
    const wider = await h.save(workflow([say, hop]));
    expect(wider).toMatchObject({ status: 'waiting_for_owner', reason: 'does_more', adds: ['upstream.hop_meta'] });
    expect(await h.stored()).toMatchObject([{ revision: 1, steps: [{ id: 'say' }] }]);
    await h.decide(wider.approvalId, 'approved');
    const [current] = await h.stored();
    expect(current).toMatchObject({ revision: 2, steps: [{ id: 'say' }, { id: 'hop' }] });
    const history = (await h.api('GET', `/workflows/${current?.id}/revisions`, h.manager)).json;
    expect(history.items).toMatchObject([{ revision: 1, replacedByClientId: 'agent', steps: [{ id: 'say' }] }]);
  });

  it('judges what a replacement can do by tools, arguments, order and inputs', async () => {
    const h = await setup('automatic');
    await h.save(workflow([say]));
    // Only reads: other arguments of the same tool apply at once, another tool waits.
    expect((await h.save(workflow([step('say', 'echo', { text: 'bye' })]))).status).toBe('saved');
    expect((await h.save(workflow([step('find', 'search_pull_requests')]))).status).toBe('waiting_for_owner');
    // Saving directly withdraws the change that was waiting.
    expect((await h.save(workflow([say]))).status).toBe('saved');
    expect((await h.listed()).waitingForOwner).toBeUndefined();

    const writes = { name: 'writes' };
    await h.save({ ...workflow([say, hop]), ...writes });
    for (const steps of [[say, step('hop', 'hop_meta', { text: 'other' })], [hop, say], [hop]]) {
      expect((await h.save({ ...workflow(steps), ...writes })).status).toBe('waiting_for_owner');
    }
    const inputs = { type: 'object', properties: { q: { type: 'string' } } };
    expect((await h.save({ ...workflow([say, hop], { inputs }), ...writes })).adds).toEqual(['inputs']);
  });

  it('asks before a writing step loses its condition', async () => {
    const h = await setup('automatic');
    const inputs = { type: 'object', properties: { go: { type: 'string' } } };
    const guarded = { ...hop, when: { op: 'eq', ref: 'inputs.go', value: 'yes' } };
    expect(await h.save(workflow([guarded], { inputs }))).toMatchObject({ status: 'saved', revision: 1 });

    const unguarded = await h.save(workflow([hop], { inputs }));
    expect(unguarded).toMatchObject({ status: 'waiting_for_owner', reason: 'does_more' });
    expect(await h.stored()).toMatchObject([{ revision: 1, steps: [{ when: guarded.when }] }]);
  });

  it('asks before a read moves to the same tool on another server', async () => {
    const h = await setup('automatic');
    expect((await h.addConnection(h.manager, 'second')).status).toBe(201);
    expect(await h.save(workflow([say]))).toMatchObject({ status: 'saved', revision: 1 });

    const moved = await h.save(workflow([{ ...say, server: 'second' }]));
    expect(moved).toMatchObject({ status: 'waiting_for_owner', reason: 'does_more', adds: ['second.echo'] });
    expect(await h.stored()).toMatchObject([{ revision: 1, steps: [{ server: 'upstream' }] }]);
  });
});

describe('a workflow a person wrote', () => {
  it('is never overwritten by an agent without the owner, even to do less', async () => {
    const h = await setup('automatic');
    expect((await h.api('POST', '/workflows', h.manager, workflow([say, hop]))).status).toBe(201);
    for (const change of [workflow([say]), workflow([say, hop], { description: 'new' })]) {
      const answer = await h.save(change);
      expect(answer).toMatchObject({ status: 'waiting_for_owner', reason: 'written_by_person' });
      expect(await h.stored()).toMatchObject([{ revision: 1, description: '' }]);
    }
    const narrowed = await h.save(workflow([say]));
    await h.decide(narrowed.approvalId, 'approved');
    expect(await h.stored()).toMatchObject([{ revision: 2, steps: [{ id: 'say' }] }]);
    // It stays the person's: the next change waits too.
    expect((await h.save(workflow([say], { description: 'again' }))).reason).toBe('written_by_person');
  });

  it('includes one the person replaced after an agent wrote it', async () => {
    const h = await setup('automatic');
    await h.save(workflow([say]));
    const [mine] = await h.stored();
    const body = workflow([say], { description: 'checked by me' });
    expect((await h.api('PUT', `/workflows/${mine?.id}`, h.manager, body)).status).toBe(200);
    expect((await h.save(workflow([say]))).reason).toBe('written_by_person');
  });
});

describe('workflow revisions', () => {
  it('keeps the last 20 replaced definitions and deletes them with the workflow', async () => {
    const h = await setup('automatic');
    await h.save(workflow([say], { description: 'v1' }));
    for (let version = 2; version <= 22; version++) {
      expect((await h.save(workflow([say], { description: `v${version}` }))).status).toBe('saved');
    }
    const [current] = await h.stored();
    const history = (await h.api('GET', `/workflows/${current?.id}/revisions?limit=50`, h.manager)).json;
    expect(history.items).toHaveLength(20);
    expect(history.items[0]).toMatchObject({ revision: 21, description: 'v21' });
    expect(history.items.at(-1)).toMatchObject({ revision: 2 });
    expect((await h.api('DELETE', `/workflows/${current?.id}`, h.manager)).status).toBe(204);
    expect((await h.api('GET', `/workflows/${current?.id}/revisions`, h.manager)).status).toBe(404);
    const left = await h.db.prepare('SELECT COUNT(*) AS n FROM gateway_workflow_revisions').first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});
