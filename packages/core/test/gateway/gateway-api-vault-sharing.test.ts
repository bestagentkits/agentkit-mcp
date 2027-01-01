import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import type { GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { MIGRATIONS } from '../../src/store/sql.js';
import { CANARY, CANARY_MEMBER, canaryForms, createFakeRest, REST_BASE_URL, REST_HOST } from '../upstream/fake-rest.js';
import { createGatewayHarness, type Payload, payload, stoppedClock } from './gateway-harness.js';

/**
 * Workspace sharing of REST collections (ADR 0039): separate viewer, caller, editor, approver and
 * admin roles; definitions shared without the owner's credential; explicit, expiring delegation;
 * per-agent, parameter, data, rate, count and cost limits with zero sends on breach; approval
 * expiry caps; cross-workspace denial; prompt revocation across discovery, calls, pinned tools,
 * held calls and history.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { API_VAULT_ENABLED: 'true', API_VAULT_SHARING_ENABLED: 'true' };
const SERVER = 'S_acme_billing';

type CallResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Payload };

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
    description: 'Create an item',
    method: 'POST',
    path: '/items',
    body: { required: true, schema: { type: 'object', properties: { label: { type: 'string' } } } },
    risk: 'write',
  },
  { name: 'whoami', description: 'Whose credential arrived', method: 'GET', path: '/whoami', risk: 'read' },
  { name: 'large', description: 'A large answer', method: 'GET', path: '/large', risk: 'read' },
];

async function setup(env: Record<string, string> = ON, moduleOptions: GatewayModuleOptions = {}) {
  const rest = createFakeRest();
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const h = await createGatewayHarness(
    env,
    { resolver: async () => ['93.184.216.34'], ...moduleOptions },
    { intercept: rest.handle },
  );
  const owner = await h.token(MANAGE, 'owner-1', 'console');
  const ownerReview = await h.token(MANAGE, 'owner-1', 'console-review');
  const manage = (subject: string, client = 'console') => h.token(MANAGE, subject, client);
  const results: string[] = [];
  const agents = new Map<string, Awaited<ReturnType<typeof h.mcp>>>();
  const agentOf = async (subject: string, client = `agent-${subject}`) => {
    const key = `${subject}/${client}`;
    let found = agents.get(key);
    if (!found) {
      found = await h.mcp(await h.token(AGENT, subject, client));
      agents.set(key, found);
    }
    return found;
  };
  const call = async (
    subject: string,
    tool: string,
    args: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
    server = SERVER,
  ) => {
    const client = await agentOf(subject);
    const result = (await client.callTool({
      name: 'mcp_call_tool',
      arguments: { server, tool, arguments: args, ...extra },
    })) as CallResult;
    results.push(JSON.stringify(result));
    return result;
  };
  const meta = async (subject: string, name: string, args: Record<string, unknown>) => {
    const result = (await (await agentOf(subject)).callTool({ name, arguments: args })) as CallResult;
    results.push(JSON.stringify(result));
    return payload(result);
  };

  const created = await h.api('POST', '/connections', owner, {
    kind: 'rest',
    name: 'billing',
    environment: { name: 'prod', baseUrl: REST_BASE_URL },
    credential: { type: 'bearer', token: CANARY },
    operations: OPERATIONS,
  });
  expect(created.status).toBe(201);
  const connectionId = created.json.connection.id as string;
  const approveAll = async () => {
    const items = (await h.api('GET', `/connections/${connectionId}/tools?limit=100`, ownerReview)).json
      .items as Payload[];
    for (const item of items.filter((entry) => entry.state === 'quarantined')) {
      const approved = await h.api('PATCH', `/connections/${connectionId}/tools/${item.name}`, ownerReview, {
        approve: true,
        fingerprint: item.fingerprint,
      });
      expect(approved.status).toBe(200);
    }
  };
  await approveAll();
  const environmentId = (
    (await h.api('GET', `/connections/${connectionId}/environments`, owner)).json.items as Payload[]
  )[0]?.id as string;
  return {
    ...h,
    rest,
    logs,
    results,
    owner,
    ownerReview,
    manage,
    agentOf,
    call,
    meta,
    connectionId,
    environmentId,
    approveAll,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** The workspace `acme`, its members and the share of the owner's collection as `S_acme_billing`. */
async function workspace(h: Setup, share: Record<string, unknown> = {}) {
  const ws = await h.api('POST', '/api-workspaces', h.owner, { slug: 'acme', name: 'Acme' });
  expect(ws.status).toBe(201);
  const id = ws.json.workspace.id as string;
  const members: Record<string, string[]> = {
    alice: ['caller'],
    bob: ['viewer'],
    carol: ['approver'],
    dave: ['editor'],
    erin: ['caller', 'approver'],
  };
  for (const [subject, roles] of Object.entries(members)) {
    expect((await h.api('POST', `/api-workspaces/${id}/members`, h.owner, { subject, roles })).status).toBe(201);
  }
  const shared = await h.api('POST', `/api-workspaces/${id}/shares`, h.owner, {
    connectionId: h.connectionId,
    name: 'billing',
    pinned: ['get_user'],
    ...share,
  });
  expect(shared.status).toBe(201);
  expect(shared.json.share.server).toBe(SERVER);
  const shareId = shared.json.share.id as string;
  const base = `/api-workspaces/${id}/shares/${shareId}`;
  const setCredential = async (subject: string, token = CANARY_MEMBER) =>
    h.api('PUT', `${base}/credentials/${h.environmentId}`, await h.manage(subject), {
      credential: { type: 'bearer', token },
    });
  const limits = async (value: Record<string, unknown>) => {
    const patched = await h.api('PATCH', base, h.owner, { limits: value });
    expect(patched.status).toBe(200);
  };
  const decide = async (subject: string, approvalId: string, decision: 'approved' | 'denied' = 'approved') =>
    h.api('POST', `/api-workspaces/${id}/approvals/${approvalId}/decision`, await h.manage(subject), { decision });
  return { id, shareId, base, setCredential, limits, decide };
}

/** No form of the owner's or the member's secret in any answer, tool result, audit row or log line. */
async function expectNoCanary(h: Setup) {
  const tables = await Promise.all(
    ['audit_events', 'api_call_history', 'api_share_credentials', 'approvals'].map(async (table) =>
      JSON.stringify((await h.db.prepare(`SELECT * FROM ${table}`).all()).results),
    ),
  );
  for (const form of [...canaryForms(CANARY), ...canaryForms(CANARY_MEMBER)]) {
    for (const text of [...h.bodies, ...h.results, ...tables, ...h.logs]) expect(text).not.toContain(form);
  }
}

/** The credential each request to the collection's host carried, by whose it was. */
function sentAs(h: Setup): string[] {
  return h.rest.requests
    .filter((request) => request.host === REST_HOST)
    .map((request) =>
      request.headers.authorization === `Bearer ${CANARY_MEMBER}`
        ? 'member'
        : request.headers.authorization === `Bearer ${CANARY}`
          ? 'owner'
          : 'none',
    );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault sharing: flag', () => {
  it('needs API_VAULT_ENABLED and mounts nothing while off', async () => {
    const base = {
      MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
      OAUTH_ISSUER: 'https://staging.agentkit.best',
      MODULES: 'gateway',
    };
    expect(parseConfig({ ...base, API_VAULT_ENABLED: 'true' }, { version: '1' }).apiVaultSharingEnabled).toBe(false);
    expect(() => parseConfig({ ...base, API_VAULT_SHARING_ENABLED: 'true' }, { version: '1' })).toThrow(
      'API_VAULT_SHARING_ENABLED needs API_VAULT_ENABLED',
    );
    const h = await setup({ API_VAULT_ENABLED: 'true' });
    expect((await h.api('GET', '/api-workspaces', h.owner)).status).toBe(404);
    expect((await h.api('POST', '/api-workspaces', h.owner, { slug: 'acme', name: 'Acme' })).status).toBe(404);
    // Even a share row left from earlier is never read: the shared server does not exist.
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('server_not_found');
    expect(h.rest.count()).toBe(0);
  });
});

describe('API Vault sharing: definitions, never the owner credential', () => {
  it('refuses a member without their own credential (auth_required, zero sends) and sends theirs once set', async () => {
    const h = await setup();
    const ws = await workspace(h);
    const refused = payload(await h.call('alice', 'whoami'));
    expect(refused.error.code).toBe('auth_required');
    expect(h.rest.count()).toBe(0);

    expect((await ws.setCredential('alice')).json).toMatchObject({ environments: [h.environmentId] });
    const answered = await h.call('alice', 'whoami');
    expect(answered.isError).toBeFalsy();
    expect(JSON.stringify(answered.structuredContent)).toContain('member');
    expect(sentAs(h)).toEqual(['member']);
    // A member's own credential being refused upstream marks nothing of the owner's connection.
    await ws.setCredential('alice', 'not-the-right-one');
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('auth_required');
    const connection = (await h.api('GET', `/connections/${h.connectionId}`, h.owner)).json.connection as Payload;
    expect(connection.status).not.toBe('auth_required');
    // The owner still calls with their own credential.
    expect(JSON.stringify((await h.call('owner-1', 'whoami', {}, {}, 'billing')).structuredContent)).toContain('owner');
    // The member's call is in the owner's history with the workspace and the caller, never a payload.
    const history = (await h.api('GET', '/api-history', h.owner)).json.items as Payload[];
    expect(history.filter((row) => row.callerSubject === 'alice').length).toBe(3);
    expect(history.find((row) => row.callerSubject === 'alice')).toMatchObject({
      workspaceId: ws.id,
      hasPayload: false,
    });
    await expectNoCanary(h);
  });

  it('uses the owner credential only under an explicit, scoped, expiring, revocable delegation', async () => {
    const h = await setup();
    const ws = await workspace(h);
    const alice = await h.manage('alice');
    const delegate = (bearer: string, body: Record<string, unknown>) =>
      h.api('POST', `${ws.base}/delegations`, bearer, body);
    // Nobody but the owner lends the owner's credential, not even an admin.
    await h.api('PATCH', `/api-workspaces/${ws.id}/members/carol`, h.owner, { roles: ['approver', 'admin'] });
    expect(
      (await delegate(await h.manage('carol'), { environmentId: h.environmentId, expiresInSeconds: 600 })).status,
    ).toBe(403);
    expect((await delegate(alice, { environmentId: h.environmentId, expiresInSeconds: 600 })).status).toBe(403);
    // The owner, signed in directly, delegates to alice, for whoami only.
    const granted = await delegate(h.owner, {
      environmentId: h.environmentId,
      member: 'alice',
      operations: ['whoami'],
      expiresInSeconds: 600,
    });
    expect(granted.status).toBe(201);
    expect(granted.json.delegation).toMatchObject({ member: 'alice', operations: ['whoami'], active: true });
    expect(JSON.stringify((await h.call('alice', 'whoami')).structuredContent)).toContain('owner');
    // Not another operation, not another member.
    expect(payload(await h.call('alice', 'get_user', { id: '1' })).error.code).toBe('auth_required');
    expect(payload(await h.call('erin', 'whoami')).error.code).toBe('auth_required');
    expect(sentAs(h)).toEqual(['owner']);

    // Expired: refused at once, nothing sent.
    await h.db
      .prepare('UPDATE api_share_delegations SET expires_at = ?')
      .bind(Date.now() - 1)
      .run();
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('auth_required');
    // Revoked: refused at once, nothing sent.
    const again = await delegate(h.owner, { environmentId: h.environmentId, expiresInSeconds: 600 });
    expect(JSON.stringify((await h.call('erin', 'whoami')).structuredContent)).toContain('owner');
    const revoked = await h.api('POST', `${ws.base}/delegations/${again.json.delegation.id}/revoke`, h.owner);
    expect(revoked.json.delegation.active).toBe(false);
    expect(payload(await h.call('erin', 'whoami')).error.code).toBe('auth_required');
    expect(sentAs(h)).toEqual(['owner', 'owner']);
    const audited = await h.db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action LIKE 'gateway.api_vault.share.delegation.%'")
      .first<{ n: number }>();
    expect(audited?.n).toBeGreaterThanOrEqual(4);
    await expectNoCanary(h);
  });
});

describe('API Vault sharing: roles keep call, edit, approval and sharing apart', () => {
  it('lets each role do only its own part', async () => {
    const h = await setup();
    const ws = await workspace(h);
    for (const subject of ['alice', 'bob', 'dave', 'erin']) await ws.setCredential(subject);
    // Viewer and editor discover, but cannot call; nothing is sent.
    for (const subject of ['bob', 'dave']) {
      const servers = (await h.meta(subject, 'mcp_list_servers', {})).servers as Payload[];
      expect(servers.map((server) => server.name)).toContain(SERVER);
      expect(payload(await h.call(subject, 'whoami')).error.code).toBe('share_forbidden');
    }
    expect((await ws.setCredential('carol')).status).toBe(403);
    expect(h.rest.count()).toBe(0);

    // Only admins manage members and shares; only editors edit; only approvers decide.
    const alice = await h.manage('alice');
    expect(
      (await h.api('POST', `/api-workspaces/${ws.id}/members`, alice, { subject: 'x', roles: ['caller'] })).status,
    ).toBe(403);
    expect((await h.api('PATCH', ws.base, alice, { pinned: [] })).status).toBe(403);
    expect((await h.api('GET', `/api-workspaces/${ws.id}/approvals`, alice)).status).toBe(403);
    const edit = { method: 'GET', path: '/whoami', risk: 'read', description: 'Changed by an editor' };
    expect((await h.api('PUT', `${ws.base}/operations/whoami`, await h.manage('carol'), edit)).status).toBe(403);

    // An editor's change quarantines the operation: no member call goes out until an approver approves.
    const edited = await h.api('PUT', `${ws.base}/operations/whoami`, await h.manage('dave'), edit);
    expect(edited.status).toBe(200);
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('tool_quarantined');
    expect(h.rest.count()).toBe(0);
    const tool = (await h.api('GET', `/connections/${h.connectionId}/tools?limit=100`, h.owner)).json.items.find(
      (item: Payload) => item.name === 'whoami',
    ) as Payload;
    const approve = (subject: string) =>
      h
        .manage(subject)
        .then((bearer) =>
          h.api('POST', `${ws.base}/operations/whoami/approve`, bearer, { fingerprint: tool.fingerprint }),
        );
    expect((await approve('dave')).status).toBe(403);
    // An editor who is also an approver still cannot approve their own change.
    await h.api('PATCH', `/api-workspaces/${ws.id}/members/dave`, h.owner, { roles: ['editor', 'approver'] });
    expect((await approve('dave')).json.error).toBe('separation_of_duties');
    expect((await approve('carol')).status).toBe(200);
    expect((await h.call('alice', 'whoami')).isError).toBeFalsy();
    // The owner's versions say which member edited.
    const audit = await h.db
      .prepare("SELECT subject FROM audit_events WHERE action = 'gateway.api_vault.share.operation.update'")
      .all<{ actor: string }>();
    expect(JSON.stringify(audit.results)).toContain('dave');

    // Held calls: an approver decides a member's call, never their own.
    await h.api('PUT', `/connections/${h.connectionId}/policy`, h.owner, { operation: 'create_item', mode: 'ask' });
    const held = payload(await h.call('erin', 'create_item', { body: { label: 'x' } }));
    expect(held).toMatchObject({ status: 'approval_required', workspace: 'acme', server: SERVER });
    expect((await ws.decide('erin', held.approvalId)).json.error).toBe('self_approval');
    expect((await ws.decide('alice', held.approvalId)).status).toBe(403);
    // The owner's own approval routes never see a member's held call.
    expect(
      (await h.api('POST', `/approvals/${held.approvalId}/decision`, h.ownerReview, { decision: 'approved' })).status,
    ).toBe(404);
    const listed = (await h.api('GET', `/api-workspaces/${ws.id}/approvals?status=pending`, await h.manage('carol')))
      .json.items as Payload[];
    expect(listed.map((item) => [item.id, item.requester])).toEqual([[held.approvalId, 'erin']]);
    expect((await ws.decide('carol', held.approvalId)).json.approval).toMatchObject({
      status: 'approved',
      decidedBy: 'carol',
    });
    expect(h.rest.count()).toBe(1);
    const sent = await h.call('erin', 'create_item', { body: { label: 'x' } }, { approvalId: held.approvalId });
    expect(sent.isError).toBeFalsy();
    expect(h.rest.count()).toBe(2);
    await expectNoCanary(h);
  });
});

describe('API Vault sharing: the owner runs in Automatic mode', () => {
  it('still holds a member call that is not a read, with no notice', async () => {
    const h = await setup({ ...ON, PERMISSION_PRESET: 'automatic' });
    const ws = await workspace(h);
    await ws.setCredential('erin');
    const mode = (await h.api('GET', '/permissions', h.owner)).json;
    expect(mode).toMatchObject({ mode: 'allow_all', source: 'preset' });
    const sent = h.rest.count();
    const held = payload(await h.call('erin', 'create_item', { body: { label: 'x' } }));
    expect(held).toMatchObject({ status: 'approval_required', reason: 'risk_write', workspace: 'acme' });
    expect(held).not.toHaveProperty('notice');
    // Nor does Automatic the owner chose; an Auto on the operation does, as a decision about this collection.
    expect((await h.api('PUT', '/permissions', h.owner, { mode: 'allow_all' })).status).toBe(200);
    expect(payload(await h.call('erin', 'create_item', { body: { label: 'y' } }))).toMatchObject({
      status: 'approval_required',
    });
    expect(h.rest.count()).toBe(sent);
    await h.api('PUT', `/connections/${h.connectionId}/policy`, h.owner, { operation: 'create_item', mode: 'auto' });
    expect((await h.call('erin', 'create_item', { body: { label: 'z' } })).isError).toBeFalsy();
    expect(h.rest.count()).toBe(sent + 1);
    // The owner's account-wide Deny still reaches members.
    await h.api('POST', '/policies', h.owner, { action: 'invoke', effect: 'deny' });
    expect(payload(await h.call('erin', 'create_item', { body: { label: 'w' } })).error.code).toBe('policy_denied');
  });

  it('keeps the Ask an import wrote where an Auto would start to let members write', async () => {
    const h = await setup();
    const ws = await workspace(h);
    await ws.setCredential('erin');
    const target = `${h.connectionId}/create_item`;
    const imported = () =>
      h.db
        .prepare(
          `INSERT OR REPLACE INTO policies (id, owner, level, target, action, effect, created_at, origin)
           VALUES ('old-import', 'owner-1', 'tool', ?, 'invoke', 'approve', 1, 'import')`,
        )
        .bind(target)
        .run();
    const migrate = async () => {
      const migration = MIGRATIONS.find((entry) => entry.id === '0063_api_vault_import_policies');
      for (const statement of migration?.statements ?? []) await h.db.prepare(statement).run();
      return (await h.db.prepare("SELECT id FROM policies WHERE origin = 'import'").all()).results.length;
    };
    await imported();
    expect(await migrate()).toBe(0);
    await imported();
    const auto = { level: 'connection', target: h.connectionId, action: 'invoke', effect: 'allow' };
    expect((await h.api('POST', '/policies', h.owner, auto)).status).toBe(201);
    expect(await migrate()).toBe(1);
    const held = payload(await h.call('erin', 'create_item', { body: { label: 'x' } }));
    expect(held).toMatchObject({ status: 'approval_required', reason: 'policy_approve' });
    // The owner decides that the Auto covers members.
    await h.api('PUT', `/connections/${h.connectionId}/policy`, h.owner, { operation: 'create_item', mode: 'inherit' });
    expect((await h.call('erin', 'create_item', { body: { label: 'x' } })).isError).toBeFalsy();
  });
});

describe('API Vault sharing: cross-workspace denial', () => {
  it('answers a non-member exactly like an unknown workspace or server', async () => {
    const h = await setup();
    const ws = await workspace(h);
    await ws.setCredential('alice');
    const mallory = await h.manage('mallory');
    const other = await h.api('POST', '/api-workspaces', mallory, { slug: 'other', name: 'Other' });
    expect(other.status).toBe(201);
    await h.api('POST', `/api-workspaces/${other.json.workspace.id}/members`, mallory, {
      subject: 'alice',
      roles: ['caller'],
    });
    await h.api('PATCH', `/api-workspaces/${other.json.workspace.id}/members/mallory`, mallory, {
      roles: ['admin', 'approver'],
    });

    for (const path of [`/api-workspaces/${ws.id}`, `/api-workspaces/${ws.id}/members`, ws.base]) {
      expect((await h.api('GET', path, mallory)).status).toBe(404);
    }
    expect(payload(await h.call('mallory', 'whoami')).error.code).toBe('server_not_found');
    expect((await h.meta('mallory', 'mcp_search_tools', { query: 'whoami' })).results).toEqual([]);
    // Nobody shares a collection they do not own, even into their own workspace.
    expect(
      (
        await h.api('POST', `/api-workspaces/${other.json.workspace.id}/shares`, mallory, {
          connectionId: h.connectionId,
          name: 'stolen',
        })
      ).status,
    ).toBe(404);
    // An approver of another workspace cannot reach this one's held calls.
    await h.api('PUT', `/connections/${h.connectionId}/policy`, h.owner, { operation: 'create_item', mode: 'ask' });
    const held = payload(await h.call('alice', 'create_item', { body: { label: 'x' } }));
    const decided = await h.api(
      'POST',
      `/api-workspaces/${other.json.workspace.id}/approvals/${held.approvalId}/decision`,
      mallory,
      { decision: 'approved' },
    );
    expect(decided.status).toBe(404);
    // A share name of one workspace never resolves through another.
    expect(payload(await h.call('alice', 'whoami', {}, {}, 'S_other_billing')).error.code).toBe('server_not_found');
    expect(h.rest.count()).toBe(0);
  });
});

describe('API Vault sharing: limits, each refused with zero sends', () => {
  it('enforces agent, parameter, page and data limits before or while reading', async () => {
    const h = await setup();
    const ws = await workspace(h);
    await ws.setCredential('alice');
    await ws.limits({ agents: ['agent-other'] });
    expect(payload(await h.call('alice', 'whoami')).error).toMatchObject({ code: 'share_limit_exceeded' });
    await ws.limits({ parameters: { get_user: { id: { enum: ['1', '2'] } } }, data: { maxPages: 1 } });
    const parameter = payload(await h.call('alice', 'get_user', { id: '3' })).error;
    expect(parameter.code).toBe('share_limit_exceeded');
    expect(JSON.stringify(parameter)).toContain('parameter');
    const pages = payload(await h.call('alice', 'get_user', { id: '1' }, { page: { follow: 2 } })).error;
    expect(JSON.stringify(pages)).toContain('pages');
    expect(h.rest.count()).toBe(0);
    expect((await h.call('alice', 'get_user', { id: '1' })).isError).toBeFalsy();
    expect(h.rest.count()).toBe(1);
    // A data cap bounds what one call reads: the 40 KiB answer never comes back whole.
    await ws.limits({ data: { maxResponseBytes: 1024 } });
    const large = await h.call('alice', 'large');
    expect(JSON.stringify(large).length).toBeLessThan(8 * 1024);
  });

  it('enforces rate and count limits per member and per workspace', async () => {
    // The rate window is a calendar minute: start just after a minute begins so the calls stay in one window.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(Math.ceil(Date.now() / 60_000) * 60_000 + 1_000);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = await setup();
    const ws = await workspace(h);
    await ws.setCredential('alice');
    await ws.setCredential('erin');
    await ws.limits({ rate: { perMinute: 2, per: 'member' } });
    for (let i = 0; i < 2; i += 1) expect((await h.call('alice', 'whoami')).isError).toBeFalsy();
    const rate = payload(await h.call('alice', 'whoami')).error;
    expect(rate).toMatchObject({ code: 'share_limit_exceeded', limit: 'rate', retryable: true });
    expect((await h.call('erin', 'whoami')).isError).toBeFalsy();
    expect(h.rest.count()).toBe(3);

    await ws.limits({ count: [{ max: 4, windowSeconds: 3600, per: 'workspace' }] });
    expect((await h.call('erin', 'whoami')).isError).toBeFalsy();
    expect((await h.call('alice', 'whoami')).isError).toBeFalsy();
    expect((await h.call('erin', 'whoami')).isError).toBeFalsy();
    expect((await h.call('alice', 'whoami')).isError).toBeFalsy();
    expect(payload(await h.call('erin', 'whoami')).error).toMatchObject({ limit: 'count' });
    expect(h.rest.count()).toBe(7);
  });

  it('never passes a cost budget under parallel calls, and gives back what a refused call took', async () => {
    const h = await setup(ON, { now: stoppedClock() });
    const ws = await workspace(h);
    await ws.setCredential('alice');
    await ws.setCredential('erin');
    await ws.limits({ cost: { budget: 10, windowSeconds: 3600, per: 'workspace', weights: { get_user: 2 } } });
    const calls = await Promise.all(
      Array.from({ length: 12 }, (_, index) => h.call(index % 2 ? 'alice' : 'erin', 'get_user', { id: '1' })),
    );
    const passed = calls.filter((result) => !result.isError).length;
    expect(passed).toBe(5);
    expect(h.rest.count()).toBe(5);
    for (const result of calls.filter((entry) => entry.isError)) {
      expect(payload(result).error).toMatchObject({ code: 'share_limit_exceeded', limit: 'cost' });
    }
    // A refused call is never charged: with a budget of one, two refusals leave it for the next call.
    await ws.limits({ cost: { budget: 1, windowSeconds: 60, per: 'member', defaultWeight: 1 } });
    await h.api('DELETE', `${ws.base}/credentials/${h.environmentId}`, await h.manage('alice'));
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('auth_required');
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('auth_required');
    await ws.setCredential('alice');
    expect((await h.call('alice', 'whoami')).isError).toBeFalsy();
    expect(payload(await h.call('alice', 'whoami')).error).toMatchObject({ limit: 'cost' });
    expect(h.rest.count()).toBe(6);
  });

  it('caps the lifetime of a member approval at the workspace maximum, and expiry refuses the call', async () => {
    const h = await setup();
    const ws = await workspace(h);
    await ws.setCredential('alice');
    expect(
      (await h.api('PATCH', `/api-workspaces/${ws.id}`, h.owner, { maxApprovalTtlSeconds: 60 })).json.workspace
        .maxApprovalTtlSeconds,
    ).toBe(60);
    await h.api('PUT', `/connections/${h.connectionId}/policy`, h.owner, { operation: 'create_item', mode: 'ask' });
    const held = payload(await h.call('alice', 'create_item', { body: { label: 'x' } }));
    const row = await h.db
      .prepare('SELECT created_at, expires_at FROM approvals WHERE id = ?')
      .bind(held.approvalId)
      .first<{ created_at: number; expires_at: number }>();
    expect((row?.expires_at ?? 0) - (row?.created_at ?? 0)).toBe(60_000);
    expect((await ws.decide('carol', held.approvalId)).status).toBe(200);
    await h.db
      .prepare('UPDATE approvals SET expires_at = ? WHERE id = ?')
      .bind(Date.now() - 1, held.approvalId)
      .run();
    const expired = payload(
      await h.call('alice', 'create_item', { body: { label: 'x' } }, { approvalId: held.approvalId }),
    );
    expect(expired.error.code).toBe('approval_invalid');
    expect(h.rest.count()).toBe(0);
  });
});

describe('API Vault sharing: prompt revocation', () => {
  it('removes a member mid-session from discovery, calls, pinned tools, held calls and replay', async () => {
    const h = await setup();
    const ws = await workspace(h);
    await ws.setCredential('alice');
    const alice = await h.agentOf('alice');
    // An operation is never a listed tool, shared or not; its alias still calls it.
    expect((await alice.listTools()).tools.map((tool) => tool.name)).not.toContain(`${SERVER}__get_user`);
    const pinned = await alice.callTool({ name: `${SERVER}__get_user`, arguments: { id: '1' } });
    expect(pinned.isError).toBeFalsy();
    expect((await h.call('alice', 'whoami')).isError).toBeFalsy();
    await h.api('PUT', `/connections/${h.connectionId}/policy`, h.owner, { operation: 'create_item', mode: 'ask' });
    const pending = payload(await h.call('alice', 'create_item', { body: { label: 'x' } }));
    const approved = payload(await h.call('alice', 'create_item', { body: { label: 'y' } }));
    expect((await ws.decide('carol', approved.approvalId)).status).toBe(200);
    expect(h.rest.count()).toBe(2);

    expect((await h.api('DELETE', `/api-workspaces/${ws.id}/members/alice`, h.owner)).status).toBe(204);

    // The same session: nothing of the share is reachable any more.
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('server_not_found');
    expect(
      payload(await h.call('alice', 'create_item', { body: { label: 'y' } }, { approvalId: approved.approvalId })).error
        .code,
    ).toBe('server_not_found');
    expect((await alice.listTools()).tools.map((tool) => tool.name)).not.toContain(`${SERVER}__get_user`);
    expect(payload(await alice.callTool({ name: `${SERVER}__get_user`, arguments: { id: '1' } })).error).toBeDefined();
    expect(((await h.meta('alice', 'mcp_list_servers', {})).servers as Payload[]).map((s) => s.name)).not.toContain(
      SERVER,
    );
    const reachable = (await h.meta('alice', 'mcp_search_tools', { query: 'user' })).results as Payload[];
    expect(reachable.filter((hit) => hit.server !== undefined)).toEqual([]);
    expect(h.rest.count()).toBe(2);
    // Held calls voided, credential gone.
    expect((await ws.decide('carol', pending.approvalId)).status).toBe(409);
    const left = await h.db
      .prepare(
        "SELECT COUNT(*) AS n FROM approvals WHERE owner LIKE 'api-workspace:%' AND status IN ('pending', 'approved') AND expires_at > ?",
      )
      .bind(Date.now())
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    expect((await h.db.prepare('SELECT COUNT(*) AS n FROM api_share_credentials').first<{ n: number }>())?.n).toBe(0);
    // History keeps what happened, under the owner, and is never replayed for anyone.
    const history = (await h.api('GET', '/api-history', h.owner)).json.items as Payload[];
    const mine = history.filter((row) => row.callerSubject === 'alice');
    expect(mine.length).toBe(4);
    expect((await h.api('GET', '/api-history', await h.manage('alice'))).json.items).toEqual([]);
    const ownerAgent = await h.mcp(await h.token(AGENT, 'owner-1', 'agent-owner'));
    const replay = payload(await ownerAgent.callTool({ name: 'api_history_replay', arguments: { id: mine[0]?.id } }));
    expect(replay.error.code).toBe('replay_unavailable');
    expect(h.rest.count()).toBe(2);
    await expectNoCanary(h);
  });

  it('takes a lost right away at once: a downgraded caller and a removed approver', async () => {
    const h = await setup();
    const ws = await workspace(h);
    await ws.setCredential('alice');
    await ws.setCredential('erin');
    await h.api('PUT', `/connections/${h.connectionId}/policy`, h.owner, { operation: 'create_item', mode: 'ask' });
    const held = payload(await h.call('alice', 'create_item', { body: { label: 'x' } }));
    expect((await ws.decide('carol', held.approvalId)).status).toBe(200);
    // The approver leaves before the call is made: what they approved can no longer be used.
    expect((await h.api('DELETE', `/api-workspaces/${ws.id}/members/carol`, await h.manage('carol'))).status).toBe(204);
    expect(
      payload(await h.call('alice', 'create_item', { body: { label: 'x' } }, { approvalId: held.approvalId })).error
        .code,
    ).toBe('approval_invalid');
    // A caller downgraded to viewer can no longer call.
    await h.api('PATCH', `/api-workspaces/${ws.id}/members/erin`, h.owner, { roles: ['viewer'] });
    expect(payload(await h.call('erin', 'whoami')).error.code).toBe('share_forbidden');
    expect(h.rest.count()).toBe(0);
    // The owner cannot be removed or lose admin; deleting the workspace removes every share.
    expect((await h.api('DELETE', `/api-workspaces/${ws.id}/members/owner-1`, h.owner)).status).toBe(409);
    expect((await h.api('DELETE', `/api-workspaces/${ws.id}`, h.owner)).status).toBe(204);
    expect(payload(await h.call('alice', 'whoami')).error.code).toBe('server_not_found');
  });
});
