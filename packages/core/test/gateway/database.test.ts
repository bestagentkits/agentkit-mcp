import { describe, expect, it, vi } from 'vitest';
import { databaseOutcome } from '../../src/modules/gateway/database.js';
import { storesNothing } from '../../src/modules/gateway/invoke-tool.js';
import { BATCH_DATABASE_APPROVED_ITEM_QUERIES, BATCH_DATABASE_ITEM_QUERIES } from '../../src/modules/gateway/limits.js';
import { allowsDirectSource } from '../../src/modules/gateway/managed-runner.js';
import { sha256Hex } from '../../src/skillx/skill-tree.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { CANARY, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { createFakeUpstream, UPSTREAM_URL } from '../upstream/fake-upstream.js';
import { auditRows, countingDatabase, countRows, createGatewayHarness, payload } from './gateway-harness.js';

async function setup(env: Record<string, string> = {}, wrapDb?: (db: SqlDatabase) => SqlDatabase) {
  const rest = createFakeRest();
  const credential = { type: 'api_key', headers: { Authorization: `Bearer ${crypto.randomUUID()}` } };
  let description = 'Order status v1';
  const runner = createFakeUpstream({
    serverName: 'agentkit-database-runner',
    tools: () => [
      {
        name: 'echo',
        description,
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        annotations: { readOnlyHint: true },
      },
    ],
  });
  const calls: Headers[] = [];
  const h = await createGatewayHarness(
    { GATEWAY_RESPONSE_CACHE_ENABLED: 'true', ...env },
    {
      recordAuditPayloads: true,
      resolver: async () => ['93.184.216.34'],
      fetch: async (url, init) => {
        const r = new Request(url, init);
        if (r.url.startsWith(REST_BASE_URL)) return (await rest.handle(r)) ?? new Response(null, { status: 404 });
        if (r.headers.get('x-agentkit-database-revision')) calls.push(r.headers);
        return runner.fetch(url, init);
      },
    },
    wrapDb ? { wrapDb } : {},
  );
  const manager = await h.token('mcp:manage', 'user-1', 'console');
  const agent = await h.mcp(await h.token('mcp:discover mcp:invoke'));
  const config = { name: 'support', kind: 'database', url: UPSTREAM_URL, credential };
  const added = await h.api('POST', '/connections', manager, config);
  expect(added.json.error).toBeUndefined();
  expect(added.json.connection.kind).toBe('database');
  const id = added.json.connection.id as string;
  const review = async () => {
    const item = (await h.api('GET', `/connections/${id}/tools`, manager)).json.items[0];
    expect(item.state).toBe('quarantined');
    const res = await h.api('PATCH', `/connections/${id}/tools/echo`, manager, {
      approve: true,
      fingerprint: item.fingerprint,
    });
    expect(res.status).toBe(200);
  };
  const text = 'synthetic-private-order';
  const invoke = (extra = {}) =>
    agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'support', tool: 'echo', arguments: { text }, ...extra },
    });
  return {
    h,
    agent,
    manager,
    review,
    id,
    calls,
    config,
    invoke,
    text,
    drift: () => {
      description = 'Order status v2';
    },
  };
}

describe('database transport and data handling', () => {
  it('never saves a database tool as a workflow step', async () => {
    const { h, agent, manager, review } = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    await review();
    const body = { name: 'orders', steps: [{ id: 'read', server: 'support', tool: 'echo', arguments: {} }] };
    const managed = await h.api('POST', '/workflows', manager, body);
    expect(managed.status).toBe(400);
    expect(managed.json.error).toBe('invalid_target');
    const chat = await agent.callTool({ name: 'mcp_save_workflow', arguments: body });
    expect(JSON.stringify(chat)).toContain('runs only as a direct call');
    expect((await h.api('GET', '/approvals', manager)).json.items).toEqual([]);
  });

  it('records only fixed diagnostic labels and bounded result counts', () => {
    const error = (code: string) =>
      databaseOutcome({ isError: true, content: [], structuredContent: { error: { code, message: 'private' } } });
    expect(error('schema_changed')).toEqual({ code: 'schema_changed' });
    expect(error('malformed private error')).toEqual({ code: 'query_failed' });
    expect(
      databaseOutcome({
        content: [],
        structuredContent: {
          meta: { truncated: true, version: 2, executionMs: 12, queueMs: 0, filteringMs: -1, prepareMs: 'private' },
          rows: [{ private: true }],
        },
      }),
    ).toEqual({ operationVersion: 2, rowsReturned: 1, truncated: true, executionMs: 12, queueMs: 0 });
  });
  it('requires reviewed definitions and binds dispatch to the revision, with no argument recording', async () => {
    const { h, agent, manager, review, id, calls, config, invoke, text, drift } = await setup();
    expect((await invoke()).isError).toBe(true);
    expect(calls).toHaveLength(0);
    await review();
    const read = await invoke();
    expect(read.isError, JSON.stringify(read)).not.toBe(true);
    expect(JSON.stringify(read)).toContain(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.get('x-agentkit-database')).toBe('1');
    expect(calls[0]?.get('x-agentkit-database-revision')).toBe(await sha256Hex('Order status v1'));
    const dispatch = await auditRows(h, 'gateway.database.dispatch');
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]?.detail.policyRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(dispatch[0]?.detail.policyMs).toEqual(expect.any(Number));
    expect(read._meta?.invocationId).toBe(dispatch[0]?.detail.invocationId);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_payloads')).toBe(0);
    expect(JSON.stringify(await auditRows(h, 'gateway.tool.invoke'))).not.toContain(text);
    expect(JSON.stringify(h.bodies)).not.toContain(config.credential.headers.Authorization);
    drift();
    expect((await h.api('POST', `/connections/${id}/refresh`, manager, {})).status).toBe(200);
    expect((await invoke()).isError).toBe(true);
    await review();
    await h.api('PATCH', `/connections/${id}`, manager, { enabled: false });
    expect((await invoke()).isError).toBe(true);
    expect(calls).toHaveLength(1);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_payloads')).toBe(0);
    await agent.close();
  });
  it('never stores approval arguments or schedules the read for later', async () => {
    const { h, agent, manager, review, id, calls, invoke } = await setup();
    await review();
    await h.api('POST', '/policies', manager, { level: 'connection', target: id, action: 'invoke', effect: 'approve' });
    const held = payload(await invoke());
    expect(held.status).toBe('approval_required');
    expect(
      await h.db.prepare('SELECT args_sealed,call_sealed FROM approvals WHERE id=?').bind(held.approvalId).first(),
    ).toEqual({ args_sealed: null, call_sealed: null });
    expect(calls).toHaveLength(0);
    const decision = await h.api('POST', `/approvals/${held.approvalId}/decision`, manager, { decision: 'approved' });
    expect(decision.status).toBe(200);
    expect((await invoke({ approvalId: held.approvalId })).isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_payloads')).toBe(0);
    await agent.close();
  });
  it('requires a new review after bearer rotation even for the same tool schema', async () => {
    const { h, agent, manager, review, id, calls, invoke } = await setup();
    await review();
    const rotated = await h.api('PATCH', `/connections/${id}`, manager, {
      credential: { type: 'api_key', headers: { Authorization: `Bearer ${crypto.randomUUID()}` } },
    });
    expect(rotated.status).toBe(200);
    expect((await invoke()).isError).toBe(true);
    expect(calls).toHaveLength(0);
    await review();
    expect((await invoke()).isError).not.toBe(true);
    await agent.close();
  });
  it('stops before dispatch when durable evidence is unavailable', async () => {
    const { h, agent, review, calls, invoke } = await setup();
    await review();
    await h.db
      .prepare(
        "CREATE TRIGGER no_dispatch BEFORE INSERT ON audit_events WHEN NEW.action='gateway.database.dispatch' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END",
      )
      .run();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await invoke()).isError).toBe(true);
    } finally {
      quiet.mockRestore();
    }
    expect(calls).toHaveLength(0);
    await agent.close();
  });
  it('reads in a batch, within the queries a database item is charged', async () => {
    let counter: { calls: number } = { calls: 0 };
    const { h, agent, manager, review, id, calls, text } = await setup(
      { API_VAULT_ENABLED: 'true', SCHEDULED_RUN_BUDGET: 'paid' },
      (db) => {
        const counted = countingDatabase(db);
        counter = counted.counter;
        return counted.db;
      },
    );
    await review();
    const item = { server: 'support', tool: 'echo', arguments: { text } };
    const batch = async (calls: object[]) =>
      payload(await agent.callTool({ name: 'api_call_batch', arguments: { calls } }));
    let before = counter.calls;
    const read = await batch([item, item, item]);
    expect(read.summary, JSON.stringify(read)).toMatchObject({ ok: 3 });
    expect((counter.calls - before) / 3).toBeLessThanOrEqual(BATCH_DATABASE_ITEM_QUERIES);
    expect(calls).toHaveLength(3);
    await h.api('POST', '/policies', manager, { level: 'connection', target: id, action: 'invoke', effect: 'approve' });
    const held = await batch([item]);
    const approvalId = held.items[0].approvalId as string;
    await h.api('POST', `/approvals/${approvalId}/decision`, manager, { decision: 'approved' });
    before = counter.calls;
    expect((await batch([{ ...item, approvalId }])).summary).toMatchObject({ ok: 1 });
    expect(counter.calls - before).toBeLessThanOrEqual(BATCH_DATABASE_APPROVED_ITEM_QUERIES);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_payloads')).toBe(0);
    expect(JSON.stringify(await auditRows(h, 'gateway.tool.invoke'))).not.toContain(text);
    await agent.close();
  });

  it('refuses, before reading, the database items a batch has no query budget left for', async () => {
    const { agent, review, calls, text } = await setup({ API_VAULT_ENABLED: 'true' });
    await review();
    const item = { server: 'support', tool: 'echo', arguments: { text } };
    const batch = async (calls: object[]) =>
      payload(await agent.callTool({ name: 'api_call_batch', arguments: { calls } }));
    // Free: two database reads fit beside each other, three items leave none for them.
    expect((await batch([item, item])).summary).toMatchObject({ ok: 2 });
    calls.length = 0;
    const refused = await batch([item, item, item]);
    expect(refused.summary).toMatchObject({ error: 3 });
    expect(refused.items[0].error).toMatchObject({
      code: 'invalid_request',
      remediation: expect.stringContaining('mcp_call_tool'),
    });
    expect(calls).toHaveLength(0);
    await agent.close();
  });

  it('reads in Code Mode and stores nothing the run read, in later calls too', async () => {
    const { h, agent, manager, review, calls, text } = await setup({
      API_VAULT_ENABLED: 'true',
      GATEWAY_CODE_MODE_ENABLED: 'true',
      SCHEDULED_RUN_BUDGET: 'paid',
    });
    await review();
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: [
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
      ],
    });
    expect(created.status).toBe(201);
    const collection = created.json.connection.id as string;
    const reviewer = await h.token('mcp:manage', 'user-1', 'console-review');
    const items = (await h.api('GET', `/connections/${collection}/tools`, manager)).json.items;
    const write = items.find((item: { name: string }) => item.name === 'create_item');
    await h.api('PATCH', `/connections/${collection}/tools/create_item`, reviewer, {
      approve: true,
      fingerprint: write.fingerprint,
    });
    await h.api('PUT', `/connections/${collection}/history-settings`, manager, { payloads: true });
    const code = `
      const found = await tools.support.echo({ text: '${text}' });
      const value = found.content[0].text;
      await tools.billing.get_user({ id: value });
      try { await tools.billing.create_item({ body: { label: value } }); } catch (error) { return { value, code: error.code }; }
    `;
    const run = payload(await agent.callTool({ name: 'mcp_run_code', arguments: { code } }));
    expect(run.result, JSON.stringify(run)).toMatchObject({ code: 'approval_unavailable' });
    expect(run.result.value).toContain(text);
    expect(calls).toHaveLength(1);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_payloads')).toBe(0);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM approvals')).toBe(0);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM api_call_history WHERE payload IS NOT NULL')).toBe(0);
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM api_call_history WHERE operation = 'get_user'")).toBe(1);
    const audit = JSON.stringify([await auditRows(h, 'gateway.tool.invoke'), await auditRows(h, 'gateway.code.run')]);
    expect(audit).not.toContain(text);
    await agent.close();
  });

  it('takes no idempotency key, so no answer of a read is kept', async () => {
    const { h, agent, review, calls, invoke, text } = await setup({ API_VAULT_ENABLED: 'true' });
    await review();
    for (let time = 0; time < 2; time += 1) {
      expect(JSON.stringify(await invoke({ idempotencyKey: 'same-read' }))).toContain(text);
    }
    expect(calls).toHaveLength(2);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM call_keys')).toBe(0);
    await agent.close();
  });

  it('allows only the ways of calling that store nothing', () => {
    expect(storesNothing({})).toBe(true);
    expect(storesNothing({ batchItem: true, detachable: true, codeRun: 'run', holdsDatabaseValues: true })).toBe(true);
    for (const way of [
      { detached: true },
      { continued: true },
      { replayOf: 'entry' },
      { workflowStep: 'run/step' },
      { functionCall: 'call' },
      { view: 'digest' },
      { byPerson: true },
      { codeRun: 'run', detached: true },
      // A way added without being classified is refused.
      { later: true },
    ]) {
      expect(storesNothing(way as Parameters<typeof storesNothing>[0]), JSON.stringify(way)).toBe(false);
    }
  });

  it('stays refused where the answer would be stored, and names what to do instead', async () => {
    const { h, agent, manager, review, calls, text } = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    await review();
    const saved = await h.api('POST', '/workflows', manager, {
      name: 'lookup',
      steps: [{ id: 'read', server: 'support', tool: 'echo', arguments: { text } }],
    });
    // A workflow keeps its answers, so a database step is refused before it is saved (ADR 0088).
    expect([saved.status, saved.json.error]).toEqual([400, 'invalid_target']);
    expect(saved.json.message).toContain('only as a direct call');
    // A workflow saved before that check still may not read while it runs.
    await h.db
      .prepare(
        `INSERT INTO gateway_workflows (owner, id, name, description, definition, revision, created_at, updated_at)
         VALUES ('user-1', 'old', 'lookup', '', ?, 1, 0, 0)`,
      )
      .bind(
        JSON.stringify({
          inputs: { type: 'object', properties: {} },
          steps: [{ id: 'read', server: 'support', tool: 'echo', arguments: { text } }],
        }),
      )
      .run();
    const run = await agent.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'lookup' } });
    expect(JSON.stringify(run)).toContain('mcp_call_tool');
    expect(calls).toHaveLength(0);
    await agent.close();
  });

  it('refuses anonymous and retargetable connections and reserved headers', async () => {
    const { h, agent, manager, config } = await setup();
    for (const extra of [
      { credential: { type: 'none' } },
      { url: 'not a URL' },
      { url: `${UPSTREAM_URL}?x=y` },
      { kind: 'mcp', credential: { type: 'headers', headers: { 'X-AgentKit-Database': '1' } } },
    ]) {
      expect((await h.api('POST', '/connections', manager, { ...config, name: 'another', ...extra })).status).toBe(400);
    }
    await agent.close();
  });
});

it('applies the gateway host exclusions to direct database connections even in development', () => {
  const policy = { deniedHostSuffixes: ['gateway.example'], allowPrivateNetworks: true };
  const source = { engine: 'postgres' as const, url: 'postgres://db.example/orders' };
  expect(allowsDirectSource(policy, source)).toBe(true);
  expect(allowsDirectSource(policy, { ...source, url: 'postgres://reports.gateway.example/orders' })).toBe(false);
  expect(allowsDirectSource(policy, { ...source, url: 'postgres://localhost/orders' })).toBe(false);
  expect(allowsDirectSource({ ...policy, onlyHosts: ['db.example'] }, source)).toBe(false);
  expect(allowsDirectSource(policy, { engine: 'sqlite', url: 'reports.db' })).toBe(true);
});
