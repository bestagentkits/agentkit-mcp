import { describe, expect, it } from 'vitest';
import { PRESET_NOTICE_MS } from '../../src/policy/permission-choice.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS } from '../../src/store/sql.js';
import { auditRows, createGatewayHarness, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OWNER = 'user-1';
const SERVICE = 'aksvc_CCCCCCCCCCCCCCCCCCCCCC';
const RAN = { ranUpstream: true, isError: true };

/** A gateway with the shipped preset; `fails` has unknown risk, so the risk default would hold it. */
async function setup(env: Record<string, string> = { PERMISSION_PRESET: '' }) {
  const clock = { now: Date.now() };
  const h = await createGatewayHarness(env, { now: () => clock.now });
  const manager = await h.token(MANAGE, OWNER, 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const agent = await h.mcp(await h.token(AGENT, OWNER, 'agent'));
  const call = async (tool: string, client = agent) => {
    const result = await client.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool, arguments: {} },
    });
    try {
      return payload(result);
    } catch {
      return { ranUpstream: true, isError: result.isError === true };
    }
  };
  const mode = async () => (await h.api('GET', '/permissions', manager)).json;
  const older = () =>
    h.db.prepare("INSERT INTO permission_choices (owner, mode, updated_at) VALUES (?, 'notice', 0)").bind(OWNER).run();
  return { ...h, clock, manager, agent, connectionId: added.json.connection.id as string, call, mode, older };
}

describe('gateway: automatic preset', () => {
  it('runs a risky tool of a new account with no approval, and audits why', async () => {
    const h = await setup();
    expect(await h.mode()).toMatchObject({ mode: 'allow_all', source: 'preset', upcoming: null, userPolicyIds: [] });
    expect(await h.call('fails')).toEqual(RAN);
    expect((await auditRows(h, 'gateway.tool.invoke')).map((row) => row.outcome)).toEqual(['error']);
    const reader = await h.mcp(await h.token(`${MANAGE} ${AGENT}`, OWNER, 'reader'));
    const summary = await reader.readResource({ uri: 'agentkit-mcp://gateway/policy-summary' });
    expect((summary.contents[0] as { text: string }).text).toContain('Automatic mode');
  });

  it('holds the next risky call once review is chosen, and stays there without any rule', async () => {
    const h = await setup();
    expect((await h.api('PUT', '/permissions', h.manager, { mode: 'default' })).status).toBe(200);
    expect(await h.mode()).toMatchObject({ mode: 'default', source: 'chosen', userPolicyIds: [] });
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required', reason: 'risk_unknown' });
    expect(await h.call('fails')).not.toHaveProperty('notice');
  });

  it('asks again when a chosen account-wide allow rule is removed', async () => {
    const h = await setup();
    await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' });
    const [id] = (await h.mode()).userPolicyIds;
    expect((await h.api('DELETE', `/policies/${id}`, h.manager)).status).toBe(204);
    expect(await h.mode()).toMatchObject({ mode: 'default', source: 'chosen' });
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required' });
  });

  it('asks again when an account-wide rule written as a policy is removed', async () => {
    for (const effect of ['allow', 'approve']) {
      const h = await setup();
      const added = await h.api('POST', '/policies', h.manager, { action: 'invoke', effect });
      await h.api('DELETE', `/policies/${added.json.policy.id}`, h.manager);
      expect(await h.call('fails'), effect).toMatchObject({ status: 'approval_required', reason: 'risk_unknown' });
    }
  });

  it('returns to the preset after an account-wide deny, which stops calls but chooses no mode', async () => {
    const h = await setup();
    const added = await h.api('POST', '/policies', h.manager, { action: 'invoke', effect: 'deny' });
    expect((await h.call('fails')).error.code).toBe('policy_denied');
    await h.api('DELETE', `/policies/${added.json.policy.id}`, h.manager);
    expect(await h.call('fails')).toEqual(RAN);
  });

  it('refuses a delegated actor that removes an ask or deny override', async () => {
    const h = await setup();
    const delegated = await h.issuer.sign({ sub: OWNER, client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    const set = (bearer: string, mode: string) =>
      h.api('PUT', '/permissions/overrides', bearer, { connectionId: h.connectionId, mode });
    for (const mode of ['ask', 'deny']) {
      expect((await set(delegated, mode)).status).toBe(200);
      expect((await set(delegated, 'inherit')).json.error).toBe('principal_not_allowed');
      expect(await h.call('fails')).not.toEqual(RAN);
    }
    // Nor may it weaken a deny to ask; the refusal names the override and nothing changed.
    expect((await set(delegated, 'ask')).json.error).toBe('principal_not_allowed');
    expect((await h.call('fails')).error.code).toBe('policy_denied');
    expect((await auditRows(h, 'gateway.permission_override.set')).at(-1)).toMatchObject({
      outcome: 'denied',
      target: h.connectionId,
      detail: { reason: 'principal_not_allowed', mode: 'ask' },
    });
    expect((await set(h.manager, 'inherit')).status).toBe(200);
    expect((await set(delegated, 'inherit')).status).toBe(200);
    expect(await h.call('fails')).toEqual(RAN);
  });

  it('refuses a delegated actor that lifts an account-wide approve rule with the default mode', async () => {
    const h = await setup();
    const delegated = await h.issuer.sign({ sub: OWNER, client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    await h.api('POST', '/policies', h.manager, { action: 'invoke', effect: 'approve' });
    const refused = await h.api('PUT', '/permissions', delegated, { mode: 'default' });
    expect([refused.status, refused.json.error]).toEqual([403, 'principal_not_allowed']);
    expect(await h.call('echo')).toMatchObject({ status: 'approval_required', reason: 'policy_approve' });
    // The person may, and without such a rule choosing review only tightens.
    expect((await h.api('PUT', '/permissions', h.manager, { mode: 'default' })).status).toBe(200);
    expect((await h.api('PUT', '/permissions', delegated, { mode: 'default' })).status).toBe(200);
  });

  it('keeps every override and gate above the preset', async () => {
    const h = await setup();
    const set = (mode: string) =>
      h.api('PUT', '/permissions/overrides', h.manager, { connectionId: h.connectionId, tool: 'fails', mode });
    await set('ask');
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required', reason: 'policy_approve' });
    await set('deny');
    expect((await h.call('fails')).error.code).toBe('policy_denied');
    await set('inherit');
    await h.api('PATCH', `/connections/${h.connectionId}/tools/fails`, h.manager, { quarantine: true });
    expect((await h.call('fails')).error.code).toBe('tool_not_found');
  });

  it('never covers a service principal', async () => {
    const h = await setup();
    const service = (scope: string) =>
      h.issuer.sign(
        { sub: SERVICE, client_id: SERVICE, principal_type: 'service', owner_type: 'user', owner_id: OWNER, scope },
        { expiresIn: '60s' },
      );
    const manage = await service(MANAGE);
    expect((await h.addConnection(manage)).status).toBe(201);
    expect((await h.api('GET', '/permissions', manage)).json.mode).toBe('default');
    const result = await h.call('fails', await h.mcp(await service(AGENT)));
    expect(result.error.code).toBe('approval_unavailable');
  });

  it('lets the operator keep review as the preset', async () => {
    const h = await setup({ PERMISSION_PRESET: 'review' });
    await h.older();
    expect(await h.mode()).toMatchObject({ mode: 'default', source: 'preset', upcoming: null });
    expect(await h.call('fails')).not.toHaveProperty('notice');
    await expect(createGatewayHarness({ PERMISSION_PRESET: 'yolo' })).rejects.toThrow(/PERMISSION_PRESET/);
  });
});

describe('gateway: an account older than the preset', () => {
  it('is told with its held calls and switches after the notice period', async () => {
    const h = await setup();
    await h.older();
    expect(await h.mode()).toMatchObject({ mode: 'default', upcoming: { mode: 'allow_all', at: null } });
    // A read runs and announces nothing.
    await h.call('echo');
    expect((await h.mode()).upcoming.at).toBeNull();

    const at = h.clock.now + PRESET_NOTICE_MS;
    const held = await h.call('fails');
    expect(held).toMatchObject({ status: 'approval_required' });
    expect(held.notice).toContain(new Date(at).toISOString());
    expect(held.notice).toContain('/account/mcp/permissions');
    expect((await h.mode()).upcoming).toEqual({ mode: 'allow_all', at });
    // Repeated with the same date, so a lost answer does not use the notice up.
    h.clock.now += 60_000;
    expect((await h.call('fails')).notice).toBe(held.notice);

    h.clock.now = at - 1;
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required' });
    h.clock.now = at;
    expect(await h.call('fails')).toEqual(RAN);
    expect(await h.mode()).toMatchObject({ mode: 'allow_all', source: 'preset', upcoming: null });
    expect(await auditRows(h, 'gateway.permission_mode.notice')).toHaveLength(1);
  });

  it('gives parallel first calls the same date, and shows it under an account-wide deny', async () => {
    const h = await setup();
    await h.older();
    const notices = (await Promise.all([1, 2, 3].map(() => h.call('fails')))).map((held) => held.notice);
    expect(notices[0]).toMatch(/without asking/);
    expect(new Set(notices).size).toBe(1);
    await h.api('POST', '/policies', h.manager, { action: 'invoke', effect: 'deny' });
    expect(await h.mode()).toMatchObject({
      mode: 'custom',
      source: 'preset',
      upcoming: { mode: 'allow_all', at: h.clock.now + PRESET_NOTICE_MS },
    });
  });

  it('never starts the period with a call of a delegated actor', async () => {
    const h = await setup();
    await h.older();
    const bot = await h.mcp(await h.issuer.sign({ sub: OWNER, client_id: 'agent', scope: AGENT, act: { sub: 'bot' } }));
    const held = payload(
      await bot.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'fails', arguments: {} } }),
    );
    expect(held).toMatchObject({ status: 'approval_required' });
    expect(held).not.toHaveProperty('notice');
    expect((await h.mode()).upcoming.at).toBeNull();
  });

  it('keeps asking when the owner chooses review after the notice', async () => {
    const h = await setup();
    await h.older();
    await h.call('fails');
    await h.api('PUT', '/permissions', h.manager, { mode: 'default' });
    h.clock.now += 2 * PRESET_NOTICE_MS;
    expect(await h.mode()).toMatchObject({ mode: 'default', source: 'chosen', upcoming: null });
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required' });
  });
});

describe('migration 0062_permission_choices', () => {
  it('keeps every earlier choice and marks the other accounts for the notice', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    await db.prepare('DROP TABLE permission_choices').run();
    const connection = (owner: string) =>
      db
        .prepare(
          `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, created_at, updated_at)
           VALUES (?, ?, 'c', 'https://u.test', 'none', 'active', 1, 1)`,
        )
        .bind(`c-${owner}`, owner)
        .run();
    const rule = (owner: string, effect: string) =>
      db
        .prepare(
          `INSERT INTO policies (id, owner, level, target, action, effect, created_at)
           VALUES (?, ?, 'user', '*', 'invoke', ?, 1)`,
        )
        .bind(`p-${owner}`, owner, effect)
        .run();
    let n = 0;
    const audit = (owner: string, detail: string, at: number, outcome = 'success') =>
      db
        .prepare(
          `INSERT INTO audit_events (id, at, subject, action, outcome, detail)
           VALUES (?, ?, ?, 'gateway.permission_mode.set', ?, ?)`,
        )
        .bind(`a-${n++}`, at, owner, outcome, detail)
        .run();
    const owners = ['allows', 'approves', 'went-back', 'left-ask', 'refused', 'never', 'denies', SERVICE];
    for (const owner of owners) await connection(owner);
    await rule('allows', 'allow');
    await rule('approves', 'approve');
    await rule('denies', 'deny');
    await audit('went-back', '{"mode":"allow_all"}', 1);
    await audit('went-back', '{"mode":"default"}', 2);
    // Turned allow-all on last, then removed the rule: that was a way back to being asked.
    await audit('left-ask', '{"mode":"default"}', 1);
    await audit('left-ask', '{"mode":"allow_all"}', 2);
    await audit('refused', '{"mode":"default"}', 1, 'denied');

    const migration = MIGRATIONS.find((m) => m.id === '0062_permission_choices');
    for (let run = 0; run < 2; run++) {
      await db.batch((migration?.statements ?? []).map((sql) => db.prepare(sql)));
      const { results } = await db
        .prepare('SELECT owner, mode FROM permission_choices ORDER BY owner')
        .all<{ owner: string; mode: string }>();
      expect(Object.fromEntries(results.map((row) => [row.owner, row.mode]))).toEqual({
        allows: 'chosen',
        approves: 'chosen',
        'went-back': 'chosen',
        'left-ask': 'chosen',
        refused: 'notice',
        never: 'notice',
        denies: 'notice',
      });
    }
  });
});
