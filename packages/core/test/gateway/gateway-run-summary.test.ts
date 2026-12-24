import { describe, expect, it } from 'vitest';
import { ownedClients, touchServiceTenant } from '../../src/modules/gateway/service-tenants.js';
import { isPersonOnConsole } from '../../src/swarm/viewer.js';
import { auditRows, createGatewayHarness, type Payload, payload } from './gateway-harness.js';

const ON = { OBSERVABILITY_ENABLED: 'true' };
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const READ = 'observability:read';

describe('run summary surface', () => {
  it('tells the person what an agent did, with the same answer over MCP and REST', async () => {
    const h = await createGatewayHarness(ON);
    expect((await h.addConnection(await h.token(MANAGE, 'user-1', 'console'))).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'nightly-job'));
    const call = (tool: string) =>
      agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool, arguments: { text: 'a private sentence' } },
      });
    expect((await call('echo')).isError).toBeFalsy();
    expect(payload(await call('fails')).status).toBe('approval_required');
    expect((await auditRows(h, 'gateway.tool.invoke')).map((row) => row.detail.effect)).toEqual(
      expect.arrayContaining(['read', 'unknown']),
    );

    const bearer = await h.token(READ, 'user-1', 'reader');
    const window = {
      since: new Date(Date.now() - 3_600_000).toISOString(),
      until: new Date(Date.now()).toISOString(),
    };
    const query = new URLSearchParams(window).toString();
    const rest = await h.api('GET', `/observability/runs?${query}`, bearer);
    expect(rest.status).toBe(200);
    expect(rest.json).toMatchObject({
      swarm: 'off',
      stoppedAt: null,
      needsYou: [{ kind: 'approval', count: 1, names: ['fails'] }],
      runs: [
        {
          kind: 'agent',
          app: 'nightly-job',
          ongoing: true,
          headline: 'nightly-job made 1 call: nothing was changed.',
          calls: { total: 1, succeeded: 1, waited: 1 },
        },
      ],
    });
    expect(JSON.stringify(rest.json)).not.toContain('private sentence');
    const reader = await h.mcp(bearer);
    const tool = payload(await reader.callTool({ name: 'observability_get_run_summary', arguments: window }));
    expect(tool).toEqual(rest.json);
    // Another person sees nothing of it.
    const other = await h.api('GET', `/observability/runs?${query}`, await h.token(READ, 'user-2'));
    expect(other.json).toMatchObject({ runs: [], needsYou: [] });
  });

  it('tells each saved workflow run once, by how it went', async () => {
    const h = await createGatewayHarness({ ...ON, GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const manager = await h.token(MANAGE, 'user-1', 'console');
    expect((await h.addConnection(manager)).status).toBe(201);
    const steps = (tool: string) => [{ id: 'only', server: 'upstream', tool, arguments: { text: 'x' } }];
    const save = async (name: string, tool: string) =>
      (await h.api('POST', '/workflows', manager, { name, steps: steps(tool) })).json.workflow.id as string;
    await save('reads', 'echo');
    const changing = await save('changing', 'fails');
    await save('waiting', 'fails');
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'nightly-job'));
    const run = async (args: Record<string, unknown>) =>
      payload(await agent.callTool({ name: 'mcp_run_workflow', arguments: args }));
    expect((await run({ workflow: 'reads' })).status).toBe('completed');
    expect((await run({ workflow: 'reads' })).status).toBe('completed');
    const held = await run({ workflow: 'changing' });
    expect((await run({ workflow: 'waiting' })).status).toBe('blocked');
    await h.api('PUT', `/workflows/${changing}`, manager, { name: 'changing', steps: steps('echo') });
    expect((await run({ runId: held.runId, approvalId: held.approvalId })).error.code).toBe('workflow_changed');

    // A window that starts 7 days before the moment the request was made is not too long.
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const answer = await h.api('GET', `/observability/runs?since=${since}`, await h.token(READ, 'user-1', 'reader'));
    expect(answer.status).toBe(200);
    const [seen] = answer.json.runs;
    const told = seen.workflows.map((item: { name: string; status: string; count: number; errorCode: string }) => [
      item.name,
      item.status,
      item.count,
      item.errorCode,
    ]);
    expect(told).toHaveLength(3);
    expect(told).toEqual(
      expect.arrayContaining([
        ['reads', 'completed', 2, null],
        ['changing', 'failed', 1, 'workflow_changed'],
        ['waiting', 'blocked', 1, null],
      ]),
    );
    expect(seen.problems).toEqual([]);
  });

  it('needs observability:read and refuses what it does not know', async () => {
    const h = await createGatewayHarness(ON);
    expect((await h.api('GET', '/observability/runs', await h.token(`${MANAGE} ${AGENT}`))).status).toBe(403);
    const bearer = await h.token(READ);
    for (const query of ['limit=0', 'limit=51', 'owner=user-2', 'since=yesterday']) {
      expect((await h.api('GET', `/observability/runs?${query}`, bearer)).status, query).toBe(400);
    }
  });
});

describe('runs of service clients', () => {
  const BOT = 'aksvc_AAAAAAAAAAAAAAAAAAAAAA';
  const setup = async () => {
    const h = await createGatewayHarness({
      ...ON,
      GATEWAY_WORKFLOWS_ENABLED: 'true',
      CONSOLE_ENABLED: 'true',
      CONSOLE_OAUTH_CLIENT_ID: 'console',
    });
    const service = (claims: Record<string, unknown>, scope = AGENT, expiresIn = '60s') =>
      h.issuer.sign(
        {
          sub: BOT,
          client_id: BOT,
          principal_type: 'service',
          owner_type: 'user',
          owner_id: 'user-1',
          client_name: 'nightly <b>build</b>',
          agent_mode: 'automatic',
          scope,
          ...claims,
        },
        { expiresIn },
      );
    /** One call of a client, on a server of its own. */
    const work = async (claims: Record<string, unknown> = {}, tool = 'echo') => {
      await h.addConnection(await service(claims, MANAGE));
      const client = await h.mcp(await service(claims));
      return client.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool, arguments: { text: 'a private sentence' } },
      });
    };
    const runs = async (user = 'user-1', client = 'console', scope = READ, more = {}) =>
      (await h.api('GET', '/observability/runs', await h.token(scope, user, client, more))).json;
    return { ...h, service, work, runs };
  };

  it('shows the person on the console what their service clients did, by name, next to their own agents', async () => {
    const h = await setup();
    await h.addConnection(await h.token(MANAGE, 'user-1', 'console'));
    const own = await h.mcp(await h.token(AGENT, 'user-1', 'assistant'));
    await own.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'x' } },
    });
    await h.work();
    const steps = [{ id: 'only', server: 'upstream', tool: 'echo', arguments: { text: 'x' } }];
    expect((await h.api('POST', '/workflows', await h.service({}, MANAGE), { name: 'weekly', steps })).status).toBe(
      201,
    );
    const robot = await h.mcp(await h.service({}));
    await robot.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'weekly' } });
    const answer = await h.runs();
    expect(answer).toMatchObject({ serviceClients: 'included', partial: false });
    expect(answer.runs).toHaveLength(2);
    expect(answer.runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ app: 'assistant', serviceClient: false }),
        expect.objectContaining({
          app: 'nightly ＜b＞build＜/b＞',
          serviceClient: true,
          headline: 'Your service client nightly ＜b＞build＜/b＞ made 2 calls: nothing was changed.',
          workflows: [expect.objectContaining({ name: 'weekly', status: 'completed' })],
        }),
      ]),
    );
    expect(JSON.stringify(answer)).not.toMatch(/private sentence|aksvc_/);
  });

  it('shows them to nobody else: no agent, no other app, no other person', async () => {
    const h = await setup();
    await h.work();
    const hidden = { serviceClients: 'hidden', runs: [] };
    // Another app of the person, an agent with the console's client id, and one that acts for the person.
    expect(await h.runs('user-1', 'reader')).toMatchObject(hidden);
    expect(await h.runs('user-1', 'console', `${READ} mcp:invoke`)).toMatchObject(hidden);
    expect((await h.runs('user-1', 'console', READ, { act: { sub: 'agent' } })).runs).toBeUndefined();
    expect((await h.api('GET', '/observability/runs', await h.service({}, `${READ} ${AGENT}`))).status).toBe(403);
    expect(await h.runs('user-2')).toMatchObject({ serviceClients: 'included', runs: [] });
    expect((await h.runs()).runs).toHaveLength(1);
    const person = { subject: 'user-1', clientId: 'console', scopes: [READ], kind: 'user' as const, expiresAt: 0 };
    expect(isPersonOnConsole(person, 'console')).toBe(true);
    for (const kind of ['delegated', 'service', 'enterprise', 'system'] as const) {
      expect(isPersonOnConsole({ ...person, kind }, 'console')).toBe(false);
    }
    expect(isPersonOnConsole({ ...person, scopes: ['swarm:run'] }, 'console')).toBe(false);
    expect(isPersonOnConsole(person, undefined)).toBe(false);
  });

  it('leaves out the clients of a team and those that name no owner', async () => {
    const h = await setup();
    // The team has the same id as the person, which must not be enough.
    await h.work({ owner_type: 'team' });
    expect((await h.runs()).runs).toEqual([]);
    const alone = await h.mcp(await h.token(AGENT, 'robot', 'robot'));
    await alone.callTool({ name: 'mcp_call_tool', arguments: { server: 'x', tool: 'echo', arguments: {} } });
    expect((await h.runs()).runs).toEqual([]);
  });

  it('believes the newest token, whatever an older one still in use says', async () => {
    const h = await setup();
    const older = await h.mcp(await h.service({ owner_id: 'user-2', client_name: 'before' }, AGENT, '40s'));
    const name = async (user: string) => (await h.runs(user)).runs.map((run: Payload) => run.app);
    const later = await h.service({ client_name: 'after' });
    const call = { name: 'mcp_call_tool', arguments: { server: 'x', tool: 'echo', arguments: {} } };
    await (await h.mcp(later)).callTool(call);
    await older.callTool(call);
    expect(await name('user-1')).toEqual(['after']);
    expect(await name('user-2')).toEqual([]);
  });

  it('takes a name it cannot show for none, and does not refuse the token for it', async () => {
    const h = await setup();
    for (const [n, client_name] of [7, '', ' \u200b', 'two\nlines', 'x'.repeat(101)].entries()) {
      const id = `aksvc_${String(n).repeat(22)}`;
      expect((await h.work({ sub: id, client_id: id, client_name })).isError).toBeFalsy();
    }
    expect((await h.runs()).runs.map((run: Payload) => run.app)).toEqual([null, null, null, null, null]);
  });

  it('reads at most 20 clients, and says when there are more', async () => {
    const h = await setup();
    const at = Date.now();
    await h.work();
    const rows = Array.from(
      { length: 20 },
      (_, n) => `('aksvc_${n}', 'user:user-1', 'user:user-1', 0, ${at - 1000}, 0)`,
    );
    await h.db
      .prepare(
        `INSERT INTO service_tenants (subject, service_owner, owned_by, first_seen_at, last_seen_at, owned_since) VALUES ${rows.join(', ')}`,
      )
      .run();
    expect(await h.runs()).toMatchObject({
      partial: true,
      partialReasons: ['group_limit'],
      runs: [{ calls: { total: 1 } }],
    });
  });

  it('keeps apart what each client did, and what it did before over later requests', async () => {
    const h = await setup();
    const names = ['one', 'two', 'three'];
    const claims = (n: number) => {
      const id = `aksvc_${String(n).repeat(22)}`;
      return { sub: id, client_id: id, client_name: names[n] };
    };
    for (const [n] of names.entries()) for (let i = 0; i <= n; i += 1) await h.work(claims(n));
    // Another runtime, or an hour later: the time since when they are the person's does not move.
    const before = await ownedClients(h.db, 'user-1', 0, Date.now() + 1, 9);
    for (const [n, name] of names.entries()) {
      const { sub } = claims(n);
      const principal = {
        subject: sub,
        clientId: sub,
        scopes: [],
        kind: 'service' as const,
        serviceOwner: { type: 'user' as const, id: 'user-1' },
        serviceName: `${name} renamed`,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
      };
      await touchServiceTenant(h.db, principal, Date.now() + 5000);
    }
    const after = await ownedClients(h.db, 'user-1', 0, Date.now() + 1, 9);
    expect(new Map(after.map((client) => [client.subject, client.ownedSince]))).toEqual(
      new Map(before.map((client) => [client.subject, client.ownedSince])),
    );
    // One that became the person's after the window is not of it.
    expect(await ownedClients(h.db, 'user-1', 0, Math.min(...after.map((client) => client.ownedSince)), 9)).toEqual([]);
    const { runs } = await h.runs();
    expect(new Map(runs.map((run: Payload) => [run.app, run.calls.total]))).toEqual(
      new Map([
        ['one renamed', 1],
        ['two renamed', 2],
        ['three renamed', 3],
      ]),
    );
  });

  it('decides over several runtimes who the owner is, and since when', async () => {
    const h = await setup();
    const at = Date.now();
    // Any request creates the tables.
    await h.runs();
    /** One request of the client in a runtime that remembers nothing. */
    const request = (owner: string, minute: number, exp: number, name = owner) =>
      touchServiceTenant(
        { prepare: (sql: string) => h.db.prepare(sql) } as typeof h.db,
        {
          subject: BOT,
          clientId: BOT,
          scopes: [],
          kind: 'service',
          serviceOwner: { type: 'user', id: owner },
          serviceName: name,
          expiresAt: exp,
        },
        at + minute * 60_000,
      );
    const clients = async (user: string, since = 0) =>
      (await ownedClients(h.db, user, at + since * 60_000, at + 1e9, 9)).map(({ name, ownedSince }) => [
        name,
        (ownedSince - at) / 60_000,
      ]);
    await request('user-1', 0, 100);
    await request('user-2', 10, 200);
    // An older token of the first owner is still in use, in another runtime.
    await request('user-1', 11, 150);
    expect([await clients('user-1'), await clients('user-2')]).toEqual([[], [['user-2', 10]]]);
    // An older build stores the next owner without the time; this build then notices it.
    await h.db.prepare("UPDATE service_tenants SET service_owner = 'user:user-1'").run();
    await request('user-1', 20, 300);
    expect([await clients('user-1'), await clients('user-2')]).toEqual([[['user-1', 20]], []]);
    // Last seen at 20: its background work may leave a trace for up to three hours.
    expect(await clients('user-1', 199)).toHaveLength(1);
    expect(await clients('user-1', 201)).toEqual([]);
  });

  it('shows nobody a client whose owner an older build changed, or never recorded', async () => {
    const h = await setup();
    await h.work();
    await h.db.prepare("UPDATE service_tenants SET service_owner = 'user:user-2'").run();
    expect((await h.runs('user-1')).runs).toEqual([]);
    expect((await h.runs('user-2')).runs).toEqual([]);
    await h.db
      .prepare("UPDATE service_tenants SET service_owner = 'user:user-1', owned_by = NULL, owned_since = NULL")
      .run();
    expect((await h.runs('user-1')).runs).toEqual([]);
  });

  it('gives a new owner only what the client did since, and the one before nothing more', async () => {
    const h = await setup();
    await h.work();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.work({ owner_id: 'user-2', client_name: undefined }, 'missing');
    expect((await h.runs('user-1')).runs).toEqual([]);
    const { runs } = await h.runs('user-2');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ app: null, calls: { succeeded: 0 } });
    expect(runs[0].headline).toMatch(/^A service client of yours made/);
  });
});
