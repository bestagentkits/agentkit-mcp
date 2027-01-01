import type { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODE_CALL_QUERIES,
  CODE_RUN_FIXED,
  codeRunCallLimit,
  MAX_CODE_CALLS,
} from '../../src/modules/gateway/code-mode-broker.js';
import type { GatewayModuleOptions } from '../../src/modules/gateway/context.js';
import { WORKERS_FREE_RUN_BUDGET, WORKERS_PAID_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { RESOURCE, rpc } from '../helpers.js';
import { CANARY, canaryForms, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import {
  auditRows,
  countingDatabase,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  type Payload,
  payload,
  stoppedClock,
} from './gateway-harness.js';
import { sharedWorkspace, sharingSetup } from './sharing-harness.js';

/**
 * Code Mode through the gateway (ADR 0042): `mcp_run_code` runs code whose every SDK call is its own
 * governed call, so policy, scopes, ownership, share limits, approvals and the secret scrubbing all
 * hold inside a run exactly as they do for `mcp_call_tool`.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const CODE_ON = { API_VAULT_ENABLED: 'true', GATEWAY_CODE_MODE_ENABLED: 'true', SCHEDULED_RUN_BUDGET: 'paid' };

const OPERATIONS = [
  {
    name: 'get_user',
    description: 'Read one user by id',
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
  { name: 'echo_secret', description: 'Echo the request credential', method: 'GET', path: '/echo', risk: 'read' },
  { name: 'error_echo', method: 'GET', path: '/error', risk: 'read' },
  { name: 'slow_read', method: 'GET', path: '/slow', risk: 'read', timeoutMs: 5000 },
];

async function setup(env: Record<string, string> = CODE_ON, moduleOptions: Partial<GatewayModuleOptions> = {}) {
  const rest = createFakeRest({ slowMs: 4000 });
  let counter: { calls: number } | undefined;
  const aborted: string[] = [];
  const wrapDb = (inner: SqlDatabase) => {
    const counting = countingDatabase(inner);
    counter = counting.counter;
    return counting.db;
  };
  const h = await createGatewayHarness(
    env,
    { resolver: async () => ['93.184.216.34'], ...moduleOptions },
    {
      intercept: (request) => {
        request.signal.addEventListener('abort', () => aborted.push(new URL(request.url).pathname));
        return rest.handle(request);
      },
      wrapDb,
    },
  );
  const queries = () => counter?.calls ?? 0;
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
  const runRaw = (code: string, client: Client = agent, extra: Record<string, unknown> = {}) =>
    client.callTool({ name: 'mcp_run_code', arguments: { code, ...extra } });
  const run = async (code: string, client: Client = agent) => payload(await runRaw(code, client));
  const sent = () => rest.requests.filter((request) => request.path.startsWith('/v1/'));
  return { h, rest, id, manager, agent, agentToken, run, runRaw, queries, sent, aborted };
}

async function toolNames(client: Client) {
  return (await client.listTools()).tools.map((tool) => tool.name);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Code Mode: exposure', () => {
  it('is served only with GATEWAY_CODE_MODE_ENABLED, types for discoverers and runs for invokers', async () => {
    const { h, agent } = await setup({ ...CODE_ON, GATEWAY_LIST_ALL_TOOLS: 'true' });
    expect(await toolNames(agent)).toEqual(expect.arrayContaining(['mcp_code_types', 'mcp_run_code']));
    const discoverOnly = await h.mcp(await h.token('mcp:discover', 'user-1', 'agent-d'));
    expect(await toolNames(discoverOnly)).toContain('mcp_code_types');
    expect(await toolNames(discoverOnly)).not.toContain('mcp_run_code');
    const manager = await h.mcp(await h.token(MANAGE, 'user-1', 'console'));
    expect(await toolNames(manager)).not.toContain('mcp_run_code');
    const off = await createGatewayHarness({ API_VAULT_ENABLED: 'true', GATEWAY_LIST_ALL_TOOLS: 'true' });
    const offNames = await toolNames(await off.mcp(await off.token(AGENT)));
    expect(offNames).not.toContain('mcp_run_code');
    expect(offNames).not.toContain('mcp_code_types');
  });

  it('runs no code while the owner stopped every agent', async () => {
    const { h, agent } = await setup();
    const run = () => agent.callTool({ name: 'mcp_run_code', arguments: { code: 'return 1;' } });
    expect((await run()).isError).toBeFalsy();
    await h.db.prepare("INSERT INTO owner_stops (owner, stopped_at) VALUES ('user-1', 1)").run();
    expect(JSON.stringify(await run())).toContain('stopped_by_owner');
  });

  it('refuses the flag without the gateway module', async () => {
    const { parseConfig } = await import('../../src/config.js');
    const base = { MCP_RESOURCE_URL: 'https://mcp.test/mcp', OAUTH_ISSUER: 'https://issuer.test' };
    expect(() => parseConfig({ ...base, GATEWAY_CODE_MODE_ENABLED: 'true' }, { version: '1' })).toThrow(
      /GATEWAY_CODE_MODE_ENABLED needs the gateway module/,
    );
  });
});

describe('Code Mode: declarations', () => {
  it('declares the callable tools as TypeScript derived from the catalog', async () => {
    const { agent } = await setup();
    const answer = payload(await agent.callTool({ name: 'mcp_code_types', arguments: { servers: ['billing'] } }));
    expect(answer.truncated).toBe(false);
    expect(answer.tools).toBe(OPERATIONS.length);
    const text = answer.declarations as string;
    expect(text).toContain('declare const tools: {');
    expect(text).toContain('billing: {');
    // Every REST operation answers the same envelope, declared once.
    expect(text).toMatch(/get_user\(args: \{\n\s+id: string;\n\s+\}, options\?: CallOptions\): Promise<Result1>/);
    expect(text).toMatch(/type Result1 = \{[\s\S]*status: number;/);
    expect(text.match(/type Result\d/g)).toHaveLength(1);
    expect(text).toContain('declare class ToolError extends Error');
    // Hosts show the TypeScript itself to the model, not an escaped JSON string of it.
    const raw = await agent.callTool({ name: 'mcp_code_types', arguments: { tools: ['get_user'] } });
    const shown = (raw.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(shown.startsWith('/**')).toBe(true);
    expect(shown).toContain('get_user(');
    expect(shown).not.toContain('create_item(');
  });

  it('leaves out tools the caller cannot discover and servers of other owners', async () => {
    const s = await setup();
    // A discover Deny on one operation hides it from the declarations, as from search.
    const denied = await s.h.api('POST', '/policies', s.manager, {
      level: 'tool',
      target: `${s.id}/echo_secret`,
      action: 'discover',
      effect: 'deny',
    });
    expect(denied.status).toBe(201);
    const all = payload(await s.agent.callTool({ name: 'mcp_code_types', arguments: {} }));
    expect(all.declarations).not.toContain('echo_secret');
    expect(all.declarations).toContain('get_user');
    const stranger = await s.h.mcp(await s.h.token(AGENT, 'user-2', 'agent-x'));
    const theirs = payload(await stranger.callTool({ name: 'mcp_code_types', arguments: {} }));
    expect(theirs.tools).toBe(0);
    const named = payload(await stranger.callTool({ name: 'mcp_code_types', arguments: { servers: ['billing'] } }));
    expect(named.error.code).toBe('server_not_found');
  });

  it('escapes hostile names and descriptions so they cannot break out of the declarations', async () => {
    const s = await setup();
    const created = await s.h.api('POST', '/connections', s.manager, {
      kind: 'rest',
      name: 'odd',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: [
        {
          name: 'get_x',
          description: 'ok */ declare const pwned: true; /*',
          method: 'GET',
          path: '/users/{id}',
          parameters: [{ name: 'id', in: 'path', schema: { type: 'string', description: '*/ evil' } }],
          risk: 'read',
        },
      ],
    });
    expect(created.status).toBe(201);
    const text = payload(await s.agent.callTool({ name: 'mcp_code_types', arguments: { servers: ['odd'] } }))
      .declarations as string;
    expect(text).not.toContain('*/ declare const pwned');
    expect(text.match(/\*\//g)?.length).toBe(text.match(/\/\*\*/g)?.length);
  });
});

describe('Code Mode: runs', () => {
  it('runs a multi-call aggregation and returns only its result, each call governed and audited', async () => {
    const s = await setup();
    const answer = await s.run(`
      const ids = ['1', '2', '3'];
      const users = await Promise.all(ids.map((id) => tools.billing.get_user({ id })));
      return { count: users.length, statuses: users.map((u) => u.status), ok: users.every((u) => u.body !== null) };`);
    expect(answer.result).toEqual({ count: 3, statuses: [200, 200, 200], ok: true });
    expect(answer.usage.calls).toBe(3);
    expect(s.sent()).toHaveLength(3);
    const runs = await auditRows(s.h, 'gateway.code.run');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ outcome: 'success', target: answer.runId });
    const calls = (await auditRows(s.h, 'gateway.tool.invoke')).filter((row) => row.detail.codeRun === answer.runId);
    expect(calls.map((row) => row.outcome)).toEqual(['success', 'success', 'success']);
    // Each call is its own history row too, like any other call.
    const history = await s.h.api('GET', '/api-history?fields=operation,outcome', s.manager);
    expect(history.json.items).toHaveLength(3);
  });

  it('never lets a credential into the run: echoed secrets arrive scrubbed', async () => {
    const s = await setup();
    const raw = await s.runRaw(`
      const echoed = await tools.billing.echo_secret({});
      console.log(JSON.stringify(echoed));
      let failure = null;
      try { await tools.billing.error_echo({}); } catch (e) { failure = { code: e.code, result: e.result }; }
      return { echoed, failure };`);
    const text = JSON.stringify(raw);
    expect(s.sent()).toHaveLength(2);
    for (const form of canaryForms(CANARY)) expect(text).not.toContain(form);
    const answer = payload(raw);
    expect(answer.result.echoed.status).toBe(200);
    expect(answer.logs).toHaveLength(1);
  });

  it('fails a denied nested call inside the run without sending it', async () => {
    const s = await setup();
    const policy = await s.h.api('PUT', `/connections/${s.id}/policy`, s.manager, {
      operation: 'get_user',
      mode: 'deny',
    });
    expect(policy.status).toBe(200);
    const caught = await s.run(
      'try { await tools.billing.get_user({ id: "1" }); } catch (e) { return { name: e.name, code: e.code }; }',
    );
    expect(caught.result).toEqual({ name: 'ToolError', code: 'policy_denied' });
    const uncaught = await s.run('return await tools.billing.get_user({ id: "1" });');
    expect(uncaught.error).toMatchObject({ code: 'call_failed', details: { callCode: 'policy_denied' } });
    expect(s.sent()).toHaveLength(0);
  });

  it("cannot reach another owner's server or a tool outside the caller's catalog", async () => {
    const s = await setup();
    const stranger = await s.h.mcp(await s.h.token(AGENT, 'user-2', 'agent-x'));
    const answer = await s.run(
      `const out = [];
       for (const [server, tool] of [['billing', 'get_user'], ['gateway', 'mcp_run_code'], ['billing', 'nope']]) {
         try { await call(server, tool, { id: '1' }); out.push('sent'); } catch (e) { out.push(e.code); }
       }
       return out;`,
      stranger,
    );
    expect(answer.result).toEqual(['server_not_found', 'server_not_found', 'server_not_found']);
    const mine = await s.run('try { await call("billing", "nope", {}); } catch (e) { return e.code; }');
    expect(mine.result).toBe('tool_not_found');
    expect(s.sent()).toHaveLength(0);
  });

  it('refuses invalid arguments and options before anything is sent', async () => {
    const s = await setup();
    const answer = await s.run(`
      const codes = [];
      for (const attempt of [
        () => tools.billing.get_user({ id: 1 }),
        () => tools.billing.get_user([1]),
        () => tools.billing.get_user({ id: '1' }, { approvalId: 'x' }),
        () => tools.billing.get_user({ id: '1' }, { fingerprint: 'stale' }),
      ]) {
        try { await attempt(); codes.push('sent'); } catch (e) { codes.push(e.code); }
      }
      return codes;`);
    expect(answer.result).toEqual(['invalid_arguments', 'invalid_arguments', 'invalid_arguments', 'stale_reference']);
    expect(s.sent()).toHaveLength(0);
  });

  it('stops the run when a call needs approval, with the approval to send that call on its own', async () => {
    const s = await setup();
    const answer = await s.run(`
      await tools.billing.get_user({ id: '1' });
      await tools.billing.create_item({ body: { label: 'x' } });
      return 'never';`);
    expect(answer.error.code).toBe('approval_required');
    expect(answer.error.details).toMatchObject({ server: 'billing', tool: 'create_item', callIndex: 1 });
    const approvalId = answer.error.details.approvalId as string;
    // What became of each call, so the agent knows which writes were answered and which wait.
    expect(answer.calls).toEqual([
      { index: 0, server: 'billing', tool: 'get_user', status: 'ok', invocationId: expect.any(String) },
      {
        index: 1,
        server: 'billing',
        tool: 'create_item',
        status: 'approval_required',
        approvalId,
        invocationId: expect.any(String),
      },
    ]);
    expect(s.sent()).toHaveLength(1);
    const runs = await auditRows(s.h, 'gateway.code.run');
    expect(runs[0]?.outcome).toBe('approval_required');
    // A person approves; the agent sends that one call outside Code Mode with the approval.
    const decided = await s.h.api('POST', `/approvals/${approvalId}/decision`, s.manager, { decision: 'approved' });
    expect(decided.status).toBe(200);
    const sentAlone = await s.agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'create_item', arguments: { body: { label: 'x' } }, approvalId },
    });
    expect(sentAlone.isError ?? false).toBe(false);
    expect(s.sent()).toHaveLength(2);
  });

  it('keeps at most four calls in flight however many the code starts at once', async () => {
    const s = await setup();
    let inFlight = 0;
    let peak = 0;
    const handle = s.rest.handle;
    s.rest.handle = async (request: Request) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      try {
        return await handle(request);
      } finally {
        inFlight -= 1;
      }
    };
    const answer = await s.run(`
      const users = await Promise.all(Array.from({ length: 12 }, (_, i) => tools.billing.get_user({ id: String(i) })));
      return users.length;`);
    expect(answer.result).toBe(12);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });

  it('caps the calls of one run by the per-request D1 budget', async () => {
    expect(codeRunCallLimit(WORKERS_FREE_RUN_BUDGET)).toBe(2);
    expect(codeRunCallLimit(WORKERS_PAID_RUN_BUDGET)).toBe(MAX_CODE_CALLS);
    const s = await setup({ API_VAULT_ENABLED: 'true', GATEWAY_CODE_MODE_ENABLED: 'true' });
    const answer = await s.run(
      'for (let i = 0; i < 5; i++) await tools.billing.get_user({ id: String(i) }); return 1;',
    );
    expect(answer.error.code).toBe('call_limit');
    expect(s.sent()).toHaveLength(2);
  });

  it('stays within the Workers Free D1 limit for a run of the most calls the free budget allows', async () => {
    const s = await setup({ API_VAULT_ENABLED: 'true', GATEWAY_CODE_MODE_ENABLED: 'true' });
    const before = s.queries();
    const answer = await s.run(
      'const a = await tools.billing.get_user({ id: "1" }); const b = await tools.billing.get_user({ id: "2" }); return [a.status, b.status];',
    );
    expect(answer.result).toEqual([200, 200]);
    const used = s.queries() - before;
    // The whole request, measured at 31 queries: within the cost the call limit is derived from.
    expect(used).toBeLessThanOrEqual(CODE_RUN_FIXED.queries + 2 * CODE_CALL_QUERIES);
    expect(used).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  });

  it('cancels the sandbox and the calls in flight when the caller disconnects', async () => {
    const s = await setup();
    const controller = new AbortController();
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const request = rpc('tools/call', {
      name: 'mcp_run_code',
      arguments: { code: 'await tools.billing.slow_read({}); for (;;) {}' },
      _meta: meta,
    });
    const response = s.h.fetchApp(RESOURCE, {
      ...request,
      headers: {
        ...request.headers,
        authorization: `Bearer ${s.agentToken}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'mcp_run_code',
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
    await vi.waitFor(async () => expect((await auditRows(s.h, 'gateway.code.run'))[0]?.detail.code).toBe('cancelled'), {
      timeout: 3000,
    });
  });

  it('reports sandbox limits as error envelopes with the logs so far', async () => {
    const s = await setup();
    const loop = await s.run('console.log("start"); for (;;) {}');
    expect(loop.error.code).toBe('cpu_limit');
    expect(loop.logs).toEqual([{ level: 'log', text: 'start' }]);
    const big = await s.run('return "x".repeat(200_000);');
    expect(big.error.code).toBe('output_too_large');
    const globals = await s.run('return [typeof fetch, typeof process, typeof setTimeout];');
    expect(globals.result).toEqual(['undefined', 'undefined', 'undefined']);
    const timedOut = await s.runRaw('await tools.billing.slow_read({}); return 1;', s.agent, { timeoutMs: 200 });
    expect(payload(timedOut).error.code).toBe('timeout');
    expect(s.aborted).toContain('/v1/slow');
  });

  it('charges the run itself on the per-owner call limit, before any code runs', async () => {
    const h = await createGatewayHarness(CODE_ON, {
      now: stoppedClock(),
      rateLimits: { tool_call: [{ windowMs: 60_000, limit: 1 }] },
      resolver: async () => ['93.184.216.34'],
    });
    const agent = await h.mcp(await h.token(AGENT));
    expect(payload(await agent.callTool({ name: 'mcp_run_code', arguments: { code: 'return 1;' } })).result).toBe(1);
    const second = payload(await agent.callTool({ name: 'mcp_run_code', arguments: { code: 'return 2;' } }));
    expect(second.error.code).toBe('rate_limited');
    expect(await auditRows(h, 'gateway.code.run')).toHaveLength(1);
  });
});

describe('Code Mode: fairness and late calls', () => {
  it("never lets one owner's runs refuse another owner's, and gives back the charge of a busy refusal", async () => {
    const s = await setup(CODE_ON, {
      now: stoppedClock(),
      rateLimits: { tool_call: [{ windowMs: 60_000, limit: 3 }] },
    });
    // Owner one holds a run on a slow read (the run and its read are two charges).
    const holding = s.runRaw('await tools.billing.slow_read({}); return 1;', s.agent, { timeoutMs: 1_500 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const busy = await s.run('return 2;');
    expect(busy.error).toMatchObject({ code: 'runtime_busy', retryable: true });
    const other = await s.h.mcp(await s.h.token(AGENT, 'user-2', 'agent-9'));
    expect((await s.run('return 42;', other)).result).toBe(42);
    expect(payload(await holding).error.code).toBe('timeout');
    // The refused run gave its charge back: this third charge still fits the limit of three.
    expect((await s.run('return 3;')).result).toBe(3);
    const runs = await auditRows(s.h, 'gateway.code.run');
    expect(runs.find((row) => row.outcome === 'denied')?.detail).toMatchObject({ reason: 'runtime_busy' });
  });

  it.each([
    [
      'an error getter',
      `const e = {}; Object.defineProperty(e, 'message', { get() { tools.billing.create_item({ body: { label: 'late' } }); return 'boom'; } }); throw e;`,
    ],
    [
      'a toJSON on the result',
      `return { toJSON() { tools.billing.create_item({ body: { label: 'late' } }); return { ok: true }; } };`,
    ],
  ])('sends nothing for a call started from %s after the code finished', async (_label, code) => {
    const s = await setup();
    const answer = await s.run(code);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(answer, JSON.stringify(answer)).toHaveProperty('usage.calls', 0);
    expect(s.sent()).toHaveLength(0);
    expect(await auditRows(s.h, 'gateway.tool.invoke')).toHaveLength(0);
  });
});

describe('Code Mode: workspace shares', () => {
  it('applies the share limits to calls made from a run', async () => {
    const h = await sharingSetup({
      moduleOptions: { now: stoppedClock() },
      env: {
        API_VAULT_ENABLED: 'true',
        API_VAULT_SHARING_ENABLED: 'true',
        GATEWAY_CODE_MODE_ENABLED: 'true',
        SCHEDULED_RUN_BUDGET: 'paid',
      },
    });
    const ws = await sharedWorkspace(h);
    await ws.setCredential('alice');
    expect((await ws.limits({ count: [{ max: 2, windowSeconds: 3600, per: 'workspace' }] })).status).toBe(200);
    const alice = await h.agentOf('alice');
    const answer = payload(
      await alice.callTool({
        name: 'mcp_run_code',
        arguments: {
          code: `const out = [];
            for (let i = 0; i < 3; i++) {
              try { const r = await tools.S_acme_billing.get_user({ id: String(i) }); out.push(r.status); }
              catch (e) { out.push(e.code); }
            }
            return out;`,
        },
      }),
    );
    expect(answer.result).toEqual([200, 200, 'share_limit_exceeded']);
    expect(h.sent()).toHaveLength(2);
  });
});
