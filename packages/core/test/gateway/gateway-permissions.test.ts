import { describe, expect, it } from 'vitest';
import { MAX_POLICIES_PER_OWNER } from '../../src/modules/gateway/limits.js';
import { auditRows, createGatewayHarness, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OWNER = 'user-1';
const SERVICE = 'aksvc_CCCCCCCCCCCCCCCCCCCCCC';

async function setup() {
  const h = await createGatewayHarness();
  const manager = await h.token(MANAGE, OWNER, 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const agent = await h.mcp(await h.token(AGENT, OWNER, 'agent'));
  // A gateway answer (held, denied, ...) is JSON; an upstream answer is passed through as is.
  const call = async (tool: string) => {
    const result = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool, arguments: {} },
    });
    try {
      return payload(result);
    } catch {
      return { ranUpstream: true, isError: result.isError === true };
    }
  };
  return { ...h, manager, connectionId: added.json.connection.id as string, call };
}

describe('gateway REST API: permission mode', () => {
  it('defaults to risk defaults, and allow_all skips the approval prompt for every tool', async () => {
    const h = await setup();
    expect((await h.api('GET', '/permissions', h.manager)).json).toEqual({
      mode: 'default',
      source: 'preset',
      stoppedAt: null,
      upcoming: null,
      autoEnvironments: [],
      settingsUrl: 'https://as.test/account/mcp/permissions',
      userPolicyIds: [],
      overrides: [],
    });
    // `fails` has no annotations, so its risk is unknown and it is held for approval by default.
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required', reason: 'risk_unknown' });

    const set = await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' });
    expect(set.status).toBe(200);
    expect(set.json).toEqual({ mode: 'allow_all' });
    const read = await h.api('GET', '/permissions', h.manager);
    expect(read.json.mode).toBe('allow_all');
    expect(read.json.userPolicyIds).toHaveLength(1);
    // The call now reaches the upstream (which answers a tool error) instead of being held.
    expect(await h.call('fails')).toEqual({ ranUpstream: true, isError: true });
    // Setting it again replaces the rule instead of adding a second one.
    await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' });
    expect((await h.api('GET', '/policies', h.manager)).json.items).toHaveLength(1);

    expect((await h.api('PUT', '/permissions', h.manager, { mode: 'default' })).status).toBe(200);
    expect((await h.api('GET', '/permissions', h.manager)).json.mode).toBe('default');
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required' });

    const rows = await auditRows(h, 'gateway.permission_mode.set');
    expect(rows.map((row) => [row.outcome, row.detail.mode])).toEqual([
      ['success', 'allow_all'],
      ['success', 'allow_all'],
      ['success', 'default'],
    ]);
  });

  it('replaces account-wide approve rules and reports other account-wide rules as custom', async () => {
    const h = await setup();
    await h.api('POST', '/policies', h.manager, { action: 'invoke', effect: 'approve' });
    expect((await h.api('GET', '/permissions', h.manager)).json.mode).toBe('custom');
    expect(await h.call('echo')).toMatchObject({ status: 'approval_required', reason: 'policy_approve' });
    await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' });
    expect((await h.api('GET', '/policies', h.manager)).json.items).toMatchObject([{ level: 'user', effect: 'allow' }]);
    expect(await h.call('fails')).toEqual({ ranUpstream: true, isError: true });
  });

  it('keeps connection and tool overrides back to ask or deny under allow_all', async () => {
    const h = await setup();
    await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' });

    const ask = await h.api('PUT', '/permissions/overrides', h.manager, { connectionId: h.connectionId, mode: 'ask' });
    expect(ask.status).toBe(200);
    expect(ask.json.override).toEqual({ level: 'connection', connectionId: h.connectionId, tool: null, mode: 'ask' });
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required', reason: 'policy_approve' });
    // Even a read-only tool asks under a connection-level ask.
    expect(await h.call('echo')).toMatchObject({ status: 'approval_required' });

    await h.api('PUT', '/permissions/overrides', h.manager, { connectionId: h.connectionId, mode: 'inherit' });
    const deny = await h.api('PUT', '/permissions/overrides', h.manager, {
      connectionId: h.connectionId,
      tool: 'fails',
      mode: 'deny',
    });
    expect(deny.json.override).toMatchObject({ level: 'tool', tool: 'fails', mode: 'deny' });
    expect((await h.call('fails')).error.code).toBe('policy_denied');
    expect(await h.call('echo')).not.toHaveProperty('error');

    const read = await h.api('GET', '/permissions', h.manager);
    expect(read.json).toMatchObject({
      mode: 'allow_all',
      overrides: [{ level: 'tool', connectionId: h.connectionId, tool: 'fails', mode: 'deny' }],
    });

    await h.api('PUT', '/permissions/overrides', h.manager, {
      connectionId: h.connectionId,
      tool: 'fails',
      mode: 'inherit',
    });
    expect((await h.api('GET', '/permissions', h.manager)).json.overrides).toEqual([]);
    expect(await h.call('fails')).toEqual({ ranUpstream: true, isError: true });

    const rows = await auditRows(h, 'gateway.permission_override.set');
    expect(rows.map((row) => row.detail.mode)).toEqual(['ask', 'inherit', 'deny', 'inherit']);
  });

  it('lets an auto override skip the prompt for one tool while the account keeps risk defaults', async () => {
    const h = await setup();
    await h.api('PUT', '/permissions/overrides', h.manager, {
      connectionId: h.connectionId,
      tool: 'fails',
      mode: 'auto',
    });
    expect(await h.call('fails')).toEqual({ ranUpstream: true, isError: true });
    expect((await h.api('GET', '/permissions', h.manager)).json.mode).toBe('default');
  });

  it('never lifts the tool state gates: a quarantined tool stays unavailable under allow_all', async () => {
    const h = await setup();
    await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' });
    await h.api('PATCH', `/connections/${h.connectionId}/tools/fails`, h.manager, { quarantine: true });
    expect((await h.call('fails')).error.code).toBe('tool_not_found');
    await h.api('PATCH', `/connections/${h.connectionId}/tools/fails`, h.manager, { enabled: false });
    expect((await h.call('fails')).error).toBeDefined();
  });

  it('validates targets and bodies', async () => {
    const h = await setup();
    const other = await h.token(MANAGE, 'someone-else', 'console-b');
    expect(
      (await h.api('PUT', '/permissions/overrides', other, { connectionId: h.connectionId, mode: 'deny' })).json.error,
    ).toBe('invalid_target');
    expect(
      (await h.api('PUT', '/permissions/overrides', h.manager, { connectionId: `${h.connectionId}/x`, mode: 'deny' }))
        .status,
    ).toBe(400);
    expect((await h.api('PUT', '/permissions', h.manager, { mode: 'yolo' })).status).toBe(400);
    expect((await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all', extra: 1 })).status).toBe(400);
    // Another owner's mode never changes this owner's calls.
    await h.api('PUT', '/permissions', other, { mode: 'allow_all' });
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required' });
  });

  it('lets only a person signed in directly turn on allow_all, and never a token that can invoke', async () => {
    const h = await setup();
    const delegated = await h.issuer.sign({ sub: OWNER, client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    expect((await h.api('PUT', '/permissions', delegated, { mode: 'allow_all' })).json.error).toBe(
      'principal_not_allowed',
    );
    const invoker = await h.token(`${MANAGE} mcp:invoke`, OWNER, 'agent');
    expect((await h.api('PUT', '/permissions', invoker, { mode: 'allow_all' })).status).toBe(403);
    expect((await h.api('GET', '/permissions', h.manager)).json.mode).toBe('default');

    const service = await h.issuer.sign(
      {
        sub: SERVICE,
        client_id: SERVICE,
        principal_type: 'service',
        owner_type: 'user',
        owner_id: OWNER,
        scope: MANAGE,
      },
      { expiresIn: '60s' },
    );
    expect((await h.api('PUT', '/permissions', service, { mode: 'allow_all' })).json.error).toBe(
      'principal_not_allowed',
    );
    const denied = await auditRows(h, 'gateway.permission_mode.set');
    expect(denied.map((row) => [row.outcome, row.detail.reason])).toEqual([
      ['denied', 'principal_not_allowed'],
      ['denied', 'principal_not_allowed'],
    ]);
  });

  it('never removes an account-wide deny, and names the rules it removes in the audit record', async () => {
    const h = await setup();
    const deny = (await h.api('POST', '/policies', h.manager, { action: 'invoke', effect: 'deny' })).json.policy.id;
    await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' });
    expect((await h.api('GET', '/permissions', h.manager)).json.mode).toBe('custom');
    expect((await h.call('echo')).error.code).toBe('policy_denied');
    await h.api('PUT', '/permissions', h.manager, { mode: 'default' });
    const left = (await h.api('GET', '/policies', h.manager)).json.items;
    expect(left.map((rule: { id: string }) => rule.id)).toEqual([deny]);
    const rows = await auditRows(h, 'gateway.permission_mode.set');
    expect(rows[1]?.detail).toMatchObject({ mode: 'default', removedEffects: 'allow' });
    expect(rows[1]?.detail.removedPolicyIds).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('refuses a change past the policy cap without removing anything', async () => {
    const h = await setup();
    await h.api('PUT', '/permissions/overrides', h.manager, { connectionId: h.connectionId, mode: 'ask' });
    const now = Date.now();
    for (let i = 1; i < MAX_POLICIES_PER_OWNER; i++) {
      await h.db
        .prepare(
          "INSERT INTO policies (id, owner, level, target, action, effect, created_at) VALUES (?, ?, 'tool', ?, 'invoke', 'deny', ?)",
        )
        .bind(`filler-${i}`, OWNER, `${h.connectionId}/tool-${i}`, now)
        .run();
    }
    const refused = await h.api('PUT', '/permissions/overrides', h.manager, {
      connectionId: h.connectionId,
      tool: 'echo',
      mode: 'auto',
    });
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe('limit_reached');
    // Replacing a rule at a target that has one still fits: the replaced rule is not counted.
    const replaced = await h.api('PUT', '/permissions/overrides', h.manager, {
      connectionId: h.connectionId,
      mode: 'deny',
    });
    expect(replaced.status).toBe(200);
    const count = await h.db.prepare('SELECT COUNT(*) AS n FROM policies WHERE owner = ?').bind(OWNER).first();
    expect(count).toEqual({ n: MAX_POLICIES_PER_OWNER });
    const rows = await auditRows(h, 'gateway.permission_override.set');
    expect(rows.map((row) => [row.outcome, row.detail.reason ?? null])).toEqual([
      ['success', null],
      ['denied', 'limit_reached'],
      ['success', null],
    ]);
    // The account-wide mode is exempt, so a full cap never keeps a person from choosing it.
    expect((await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' })).status).toBe(200);
  });

  it('lets a service principal or delegated actor tighten overrides but never set auto', async () => {
    const h = await setup();
    const delegated = await h.issuer.sign({ sub: OWNER, client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    const target = { connectionId: h.connectionId, tool: 'echo' };
    expect((await h.api('PUT', '/permissions/overrides', delegated, { ...target, mode: 'auto' })).json.error).toBe(
      'principal_not_allowed',
    );
    expect((await h.api('PUT', '/permissions/overrides', delegated, { ...target, mode: 'ask' })).status).toBe(200);
    expect(await h.call('echo')).toMatchObject({ status: 'approval_required' });

    const service = await h.issuer.sign(
      {
        sub: SERVICE,
        client_id: SERVICE,
        principal_type: 'service',
        owner_type: 'user',
        owner_id: OWNER,
        scope: MANAGE,
      },
      { expiresIn: '60s' },
    );
    // A service principal's tenant is its own client id, so it has no connection of the owner's.
    expect(
      (await h.api('PUT', '/permissions/overrides', service, { connectionId: h.connectionId, mode: 'auto' })).json
        .error,
    ).toBe('principal_not_allowed');
  });

  it('reads only the caller’s own permissions', async () => {
    const h = await setup();
    await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' });
    await h.api('PUT', '/permissions/overrides', h.manager, { connectionId: h.connectionId, mode: 'deny' });
    const other = await h.token(MANAGE, 'someone-else', 'console-b');
    expect((await h.api('GET', '/permissions', other)).json).toEqual({
      mode: 'default',
      source: 'preset',
      stoppedAt: null,
      upcoming: null,
      autoEnvironments: [],
      settingsUrl: 'https://as.test/account/mcp/permissions',
      userPolicyIds: [],
      overrides: [],
    });
  });
});
