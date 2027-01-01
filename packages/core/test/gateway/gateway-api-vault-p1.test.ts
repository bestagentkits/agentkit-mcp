import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateOperation } from '../../src/apivault/model.js';
import { fsFixture, type StorageFixture } from '../artifacts/artifact-fixtures.js';
import {
  ALT_REST_HOST,
  CANARY,
  CANARY_ALT,
  canaryForms,
  createFakeRest,
  EVIL_HOST,
  REST_BASE_URL,
  REST_HOST,
} from '../upstream/fake-rest.js';
import { auditRows, createGatewayHarness, onlyAgentSends, type Payload, payload } from './gateway-harness.js';

/**
 * The second API Vault phase (ADR 0034): personal REST collections with several environments and
 * per-environment credentials, and progressive MCP discovery and execution of their operations
 * (tag search, projection, pagination, binary results as artifacts, pinned calls).
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { API_VAULT_ENABLED: 'true' };
const ALT_BASE_URL = `https://${ALT_REST_HOST}/v1`;

type CallResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Payload };

const OPERATIONS = [
  {
    name: 'get_user',
    title: 'Get a user',
    description: 'Read one user by id',
    tags: ['users', 'crm'],
    method: 'GET',
    path: '/users/{id}',
    parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
    risk: 'read',
  },
  {
    name: 'create_item',
    description: 'Create an item',
    tags: ['items'],
    method: 'POST',
    path: '/items',
    body: { required: true, schema: { type: 'object', properties: { label: { type: 'string' } } } },
    risk: 'write',
  },
  {
    name: 'inspect',
    description: 'Show how the request arrived',
    tags: ['debug'],
    method: 'GET',
    path: '/inspect',
    headers: { 'X-Api-Version': '{{version}}', 'X-Tenant': 'tenant-{{tenant}}' },
    query: { region: '{{region}}' },
    risk: 'read',
  },
  {
    name: 'list_cursor',
    description: 'List items by cursor',
    tags: ['items', 'paged'],
    method: 'GET',
    path: '/paged/cursor',
    pagination: { style: 'cursor', cursorPath: 'next', cursorParam: 'cursor', itemsPath: 'data' },
    risk: 'read',
  },
  {
    name: 'list_link',
    description: 'List items by Link header',
    tags: ['items', 'paged'],
    method: 'GET',
    path: '/paged/link',
    pagination: { style: 'link', pathPrefix: '/v1/paged' },
    risk: 'read',
  },
  {
    name: 'list_evil_link',
    description: 'List items whose third page links to another origin',
    method: 'GET',
    path: '/paged/evil-link',
    pagination: { style: 'link', pathPrefix: '/v1/paged' },
    risk: 'read',
  },
  {
    name: 'list_pages',
    description: 'List items by page number',
    method: 'GET',
    path: '/paged/page',
    pagination: { style: 'page', perPage: 2, itemsPath: 'items' },
    risk: 'read',
  },
  {
    name: 'bulk_write',
    description: 'A paged write, which may never be paged',
    method: 'POST',
    path: '/items',
    pagination: { style: 'cursor', cursorPath: 'next', cursorParam: 'cursor' },
    risk: 'write',
  },
  { name: 'large', description: 'A large JSON report', method: 'GET', path: '/large', risk: 'read' },
  { name: 'report_pdf', description: 'Download a PDF report', method: 'GET', path: '/report.pdf', risk: 'read' },
  { name: 'binary_echo', method: 'GET', path: '/binary-echo', risk: 'read' },
  { name: 'forbidden', method: 'GET', path: '/forbidden', risk: 'read' },
  { name: 'slow_read', method: 'GET', path: '/slow', risk: 'read', timeoutMs: 1000 },
  { name: 'echo_secret', method: 'GET', path: '/echo', risk: 'read' },
];

interface SetupOptions {
  env?: Record<string, string>;
  credential?: unknown;
  storage?: StorageFixture;
}

async function setup({ env = ON, credential = { type: 'bearer', token: CANARY }, storage }: SetupOptions = {}) {
  const rest = createFakeRest();
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const h = await createGatewayHarness(
    env,
    { resolver: async () => ['93.184.216.34'] },
    { intercept: rest.handle, ...(storage ? { artifactStorage: storage.storage } : {}) },
  );
  const manager = await h.token(MANAGE, 'user-1', 'console');
  // The same person on another client: a REST operation is approved by a client that did not edit it.
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent-7'));
  const results: string[] = [];
  const call = async (tool: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    const result = (await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool, arguments: args, ...extra },
    })) as CallResult;
    results.push(JSON.stringify(result));
    return result;
  };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await agent.callTool({ name, arguments: args });
    results.push(JSON.stringify(result));
    return payload(result);
  };
  const create = async (body: Record<string, unknown> = {}) => {
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: {
        name: 'prod',
        baseUrl: REST_BASE_URL,
        variables: { version: '2026-01', tenant: 'p', region: 'eu' },
      },
      credential,
      operations: OPERATIONS,
      ...body,
    });
    expect(created.status).toBe(201);
    const id = created.json.connection.id as string;
    await approveAll(id);
    return id;
  };
  /** A person approves every quarantined tool of the connection, from the reviewing client. */
  async function approveAll(connectionId: string) {
    const items = (await h.api('GET', `/connections/${connectionId}/tools?limit=100`, reviewer)).json
      .items as Payload[];
    for (const item of items.filter((entry) => entry.state === 'quarantined')) {
      const approved = await h.api('PATCH', `/connections/${connectionId}/tools/${item.name}`, reviewer, {
        approve: true,
        fingerprint: item.fingerprint,
      });
      expect(approved.status).toBe(200);
    }
  }
  const environments = async (id: string) =>
    (await h.api('GET', `/connections/${id}/environments`, manager)).json.items as Payload[];
  /** A second environment with its own credential (the alternate canary on the alternate host). */
  const addDev = async (id: string, extra: Record<string, unknown> = {}) => {
    const added = await h.api('POST', `/connections/${id}/environments`, manager, {
      name: 'dev',
      baseUrl: ALT_BASE_URL,
      variables: { version: '2025-dev', tenant: 'd', region: 'us' },
      credential: { type: 'bearer', token: CANARY_ALT },
      ...extra,
    });
    expect(added.status).toBe(201);
    return added.json.environment as Payload;
  };
  const auditText = async () => {
    const events = await h.db.prepare('SELECT action, target, detail FROM audit_events').all();
    const payloads = await h.db.prepare('SELECT payload FROM audit_payloads').all();
    return JSON.stringify([events.results, payloads.results]);
  };
  /** No form of either secret in any management answer, tool result, audit row or log line. */
  const expectNoCanary = async () => {
    const haystacks = [...h.bodies, ...results, await auditText(), ...logs];
    for (const form of [...canaryForms(CANARY), ...canaryForms(CANARY_ALT)]) {
      for (const text of haystacks) expect(text).not.toContain(form);
    }
  };
  const policy = (target: string, action: 'invoke' | 'discover', effect: string) =>
    h.api('POST', '/policies', manager, { level: 'tool', target, action, effect });
  return {
    ...h,
    rest,
    logs,
    manager,
    reviewer,
    agent,
    call,
    tool,
    create,
    approveAll,
    environments,
    addDev,
    expectNoCanary,
    policy,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault P1: environments and their credentials', () => {
  it('sends each environment to its own base URL with its own credential and variables', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);
    expect(dev).toMatchObject({ name: 'dev', active: false, hasCredential: true, secretRef: `environment:${dev.id}` });

    const prod = await h.call('inspect');
    expect(prod.structuredContent?.body).toEqual({
      query: { region: 'eu' },
      version: '2026-01',
      tenant: 'tenant-p',
      host: REST_HOST,
      path: '/v1/inspect',
    });
    const inDev = await h.call('inspect', {}, { environment: 'dev' });
    expect(inDev.structuredContent?.body).toMatchObject({
      query: { region: 'us' },
      version: '2025-dev',
      tenant: 'tenant-d',
      host: ALT_REST_HOST,
    });
    expect(h.rest.requests.map((r) => [r.host, r.headers.authorization])).toEqual([
      [REST_HOST, `Bearer ${CANARY}`],
      [ALT_REST_HOST, `Bearer ${CANARY_ALT}`],
    ]);
    const [, devCall] = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'success');
    expect(devCall?.detail).toMatchObject({ environment: 'dev', runtime: 'cloud' });
    // An unknown environment sends nothing.
    expect(payload(await h.call('inspect', {}, { environment: 'staging' })).error.code).toBe('environment_not_found');
    expect(h.rest.count()).toBe(2);
    await h.expectNoCanary();
  });

  it('refuses variables that could change the destination, at save time', async () => {
    const h = await setup();
    const id = await h.create();
    for (const variables of [{ region: '//evil.test' }, { region: '../admin' }, { region: 'a\r\nb' }]) {
      const added = await h.api('POST', `/connections/${id}/environments`, h.manager, {
        name: 'bad',
        baseUrl: REST_BASE_URL,
        variables,
      });
      expect(added.status).toBe(400);
      expect(added.json.error).toBe('invalid_environment');
    }
    for (const operation of [
      { name: 'bad_header', method: 'GET', path: '/a', headers: { Authorization: 'Bearer {{token}}' } },
      { name: 'bad_ref', method: 'GET', path: '/a', query: { q: '{{not valid}}' } },
      { name: 'bad_brace', method: 'GET', path: '/a/{{x}', query: {} },
      { name: 'bad_value', method: 'GET', path: '/a', headers: { 'X-A': 'a\nb' } },
    ]) {
      const refused = await h.api('POST', `/connections/${id}/operations`, h.manager, operation);
      expect(refused.status, operation.name).toBe(400);
    }
    // A path variable is filled into one segment under the base URL, never a new origin.
    const op = validateOperation({ name: 'v', method: 'GET', path: '/v{{version}}/x' });
    expect(op.path).toBe('/v{{version}}/x');
    expect(h.rest.count()).toBe(0);
  });

  it('binds an approval to its environment: a prod approval never serves dev, and a destination change voids it', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);
    const held = payload(await h.call('create_item', { body: { label: 'x' } }));
    expect(held.status).toBe('approval_required');
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    const wrong = await h.call(
      'create_item',
      { body: { label: 'x' } },
      { approvalId: held.approvalId, environment: 'dev' },
    );
    expect(payload(wrong).error.code).toBe('approval_invalid');
    expect(h.rest.count()).toBe(0);

    const devHeld = payload(await h.call('create_item', { body: { label: 'x' } }, { environment: 'dev' }));
    expect(devHeld.status).toBe('approval_required');
    const [approval] = (await h.api('GET', '/approvals', h.manager)).json.items.filter(
      (item: Payload) => item.id === devHeld.approvalId,
    );
    expect(approval.fingerprint).not.toBe(
      (await h.api('GET', `/connections/${id}/tools`, h.manager)).json.items.find(
        (item: Payload) => item.name === 'create_item',
      ).fingerprint,
    );
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${devHeld.approvalId}/decision`, h.manager, { decision: 'approved' });
    // The manager retargets dev after the approval: the approval no longer matches.
    const moved = await h.api('PATCH', `/connections/${id}/environments/${dev.id}`, h.manager, {
      variables: { tenant: 'other' },
    });
    expect(moved.status).toBe(200);
    const stale = await h.call(
      'create_item',
      { body: { label: 'x' } },
      { approvalId: devHeld.approvalId, environment: 'dev' },
    );
    expect(payload(stale).error.code).toBe('approval_invalid');
    expect(h.rest.count()).toBe(0);
  });

  it('voids a call approval of an inactive environment changed away and back, so it never serves again', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);
    const held = payload(await h.call('create_item', { body: { label: 'x' } }, { environment: 'dev' }));
    expect(held.status).toBe('approval_required');
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    // Away and back to the reviewed binding: the approval was voided by the first change.
    for (const variables of [{ tenant: 'other' }, dev.variables]) {
      const moved = await h.api('PATCH', `/connections/${id}/environments/${dev.id}`, h.manager, { variables });
      expect(moved.status).toBe(200);
    }
    const revived = await h.call(
      'create_item',
      { body: { label: 'x' } },
      { approvalId: held.approvalId, environment: 'dev' },
    );
    expect(payload(revived).error.code).toBe('approval_invalid');
    expect(h.rest.count()).toBe(0);
  });

  it('applies the environment policy binding: deny refuses with zero sends, approve holds even a read', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);
    await h.api('PATCH', `/connections/${id}/environments/${dev.id}`, h.manager, { invoke: 'deny' });
    const denied = await h.call('get_user', { id: '1' }, { environment: 'dev' });
    expect(payload(denied).error.code).toBe('policy_denied');
    expect(h.rest.count()).toBe(0);
    await h.api('PATCH', `/connections/${id}/environments/${dev.id}`, h.manager, { invoke: 'approve' });
    const held = payload(await h.call('get_user', { id: '1' }, { environment: 'dev' }));
    expect(held.status).toBe('approval_required');
    expect(h.rest.count()).toBe(0);
    // The active environment keeps the tool's own policy: a read goes through.
    expect((await h.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
    expect(h.rest.count()).toBe(1);
    const prod = (await h.environments(id)).find((env) => env.name === 'prod');
    await h.api('PATCH', `/connections/${id}/environments/${prod?.id}`, h.manager, { invoke: 'deny' });
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('policy_denied');
    expect(h.rest.count()).toBe(1);
  });

  it('revokes: a removed credential or environment sends nothing and voids in-flight approvals', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);
    expect((await h.call('get_user', { id: '1' }, { environment: 'dev' })).structuredContent?.status).toBe(200);
    expect(h.rest.count()).toBe(1);

    // An approved write in dev, then the credential is rotated: the approval is void.
    const held = payload(await h.call('create_item', { body: { label: 'x' } }, { environment: 'dev' }));
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    const rotated = await h.api('PUT', `/connections/${id}/environments/${dev.id}/credential`, h.manager, {
      credential: { type: 'bearer', token: CANARY_ALT },
    });
    expect(rotated.status).toBe(200);
    expect(rotated.json.environment).toMatchObject({ hasCredential: true });
    const voided = await h.call(
      'create_item',
      { body: { label: 'x' } },
      { approvalId: held.approvalId, environment: 'dev' },
    );
    expect(payload(voided).error.code).toBe('approval_invalid');
    expect(h.rest.count()).toBe(1);

    // Removed: the slot stays named, so nothing falls back to the connection's credential.
    const removed = await h.api('DELETE', `/connections/${id}/environments/${dev.id}/credential`, h.manager);
    expect(removed.json.environment).toMatchObject({ hasCredential: false, secretRef: `environment:${dev.id}` });
    expect(payload(await h.call('get_user', { id: '1' }, { environment: 'dev' })).error.code).toBe('auth_required');
    expect(h.rest.count()).toBe(1);

    // A pending approval in prod is voided when the dev environment is removed.
    const pending = payload(await h.call('create_item', { body: { label: 'y' } }));
    expect((await h.api('DELETE', `/connections/${id}/environments/${dev.id}`, h.manager)).status).toBe(204);
    await onlyAgentSends(h);
    const decided = await h.api('POST', `/approvals/${pending.approvalId}/decision`, h.manager, {
      decision: 'approved',
    });
    expect(decided.status).not.toBe(200);
    expect(payload(await h.call('get_user', { id: '1' }, { environment: 'dev' })).error.code).toBe(
      'environment_not_found',
    );
    expect(h.rest.count()).toBe(1);
    const actions = (await auditRows(h, 'gateway.api_vault.environment.credential.set')).map((row) => row.detail);
    expect(actions).toEqual([{ environment: dev.id, authType: 'api_key', replaced: true }]);
    await h.expectNoCanary();
  });

  it('marks the connection auth_required on 401 (never on 403) and recovers after a successful test', async () => {
    const h = await setup({ credential: { type: 'bearer', token: 'wrong-token-value' } });
    const id = await h.create();
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('auth_required');
    expect((await h.api('GET', `/connections/${id}`, h.manager)).json.connection.status).toBe('auth_required');
    // A pending approval is voided when the connection's credential is replaced.
    const pending = payload(await h.call('create_item', { body: { label: 'x' } }));
    expect(pending.status).toBe('approval_required');
    await h.api('PATCH', `/connections/${id}`, h.manager, { credential: { type: 'bearer', token: CANARY } });
    const late = await h.api('POST', `/approvals/${pending.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(late.status).not.toBe(200);
    expect((await h.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
    // A 403 forbids one request; the credential works, so the connection's health is untouched.
    expect(payload(await h.call('forbidden')).error).toMatchObject({ code: 'upstream_forbidden', status: 403 });
    expect((await h.api('GET', `/connections/${id}`, h.manager)).json.connection.status).toBe('connected');
    await h.api('PATCH', `/connections/${id}`, h.manager, {
      credential: { type: 'bearer', token: 'wrong-token-value' },
    });
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('auth_required');
    await h.api('PATCH', `/connections/${id}`, h.manager, { credential: { type: 'bearer', token: CANARY } });
    const tested = await h.api('POST', `/connections/${id}/test`, h.manager);
    expect(tested.json).toMatchObject({ ok: true });
    expect((await h.api('GET', `/connections/${id}`, h.manager)).json.connection.status).toBe('connected');
  });

  it('sends an API key header from an environment credential and keeps it out of every answer', async () => {
    const h = await setup();
    const id = await h.create();
    const added = await h.api('POST', `/connections/${id}/environments`, h.manager, {
      name: 'svc',
      baseUrl: REST_BASE_URL,
      variables: { version: 'x', tenant: 't', region: 'r' },
      credential: { type: 'api_key', headers: { 'X-Service-Key': CANARY } },
    });
    expect(added.status).toBe(201);
    expect((await h.call('get_user', { id: '1' }, { environment: 'svc' })).structuredContent?.status).toBe(200);
    expect(h.rest.requests[0]?.headers['x-service-key']).toBe(CANARY);
    expect(h.rest.requests[0]?.headers.authorization).toBeUndefined();
    expect((await h.call('echo_secret', {}, { environment: 'svc' })).isError).toBeFalsy();
    await h.expectNoCanary();
  });

  it('exports a secret-free collection document', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);
    const exported = await h.api('GET', `/connections/${id}/export`, h.manager);
    expect(exported.status).toBe(200);
    expect(exported.json).toMatchObject({ format: 'agentkit.api-collection/v1', name: 'billing', authType: 'api_key' });
    expect(exported.json.operations).toHaveLength(OPERATIONS.length);
    expect(exported.json.environments).toEqual([
      expect.objectContaining({ name: 'dev', secretRef: `environment:${dev.id}`, hasCredential: true, active: false }),
      expect.objectContaining({ name: 'prod', secretRef: `connection:${id}`, active: true }),
    ]);
    // Tool schemas carry no binding either.
    const detail = await h.tool('mcp_get_tool', { server: 'billing', tool: 'inspect' });
    expect(JSON.stringify(detail)).not.toContain(REST_HOST);
    expect(JSON.stringify(detail)).not.toContain('{{version}}');
    await h.expectNoCanary();
  });

  it('keeps tenants apart: environments, credentials and exports are owner-scoped', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);
    const other = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', `/connections/${id}/export`, other)).status).toBe(404);
    const steal = await h.api('PUT', `/connections/${id}/environments/${dev.id}/credential`, other, {
      credential: { type: 'bearer', token: 'x-token' },
    });
    expect(steal.status).toBe(404);
    // user-2 builds a same-named collection; each owner's calls use only their own secrets.
    const otherCreated = await h.api('POST', '/connections', other, {
      kind: 'rest',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: 'other-owner-token' },
      operations: [OPERATIONS[0]],
    });
    expect(otherCreated.status).toBe(201);
    const otherReviewer = await h.token(MANAGE, 'user-2', 'console-review');
    const otherTool = (await h.api('GET', `/connections/${otherCreated.json.connection.id}/tools`, otherReviewer)).json
      .items[0] as Payload;
    await h.api('PATCH', `/connections/${otherCreated.json.connection.id}/tools/${otherTool.name}`, otherReviewer, {
      approve: true,
      fingerprint: otherTool.fingerprint,
    });
    const otherAgent = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    const refused = payload(
      await otherAgent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'billing', tool: 'get_user', arguments: { id: '1' }, environment: 'dev' },
      }),
    );
    expect(refused.error.code).toBe('environment_not_found');
    const search = payload(
      await otherAgent.callTool({ name: 'mcp_search_tools', arguments: { query: 'items', tags: ['items'] } }),
    );
    expect(search.results).toEqual([]);
    expect(h.rest.count()).toBe(0);
    await h.expectNoCanary();
  });

  it('bounds timeouts: a per-operation timeout above the cap is refused, and a slow read stops at its own', async () => {
    const h = await setup();
    const id = await h.create();
    const refused = await h.api('POST', `/connections/${id}/operations`, h.manager, {
      name: 'too_slow',
      method: 'GET',
      path: '/slow',
      timeoutMs: 60_000,
    });
    expect(refused.status).toBe(400);
    const started = Date.now();
    const result = payload(await h.call('slow_read'));
    expect(result.error).toMatchObject({ code: 'timeout', outcome: 'unknown', retryable: true });
    expect(Date.now() - started).toBeLessThan(1450);
  });
});

describe('API Vault P1: discovery and execution', () => {
  it('demo: search by tag, describe, call and filter with a projection', async () => {
    const h = await setup();
    await h.create();
    const found = await h.tool('mcp_search_tools', { query: 'list items', tags: ['paged'] });
    expect(found.results.map((hit: Payload) => hit.tool).sort()).toEqual(['list_cursor', 'list_link']);
    const described = await h.tool('mcp_get_tool', { server: 'billing', tool: 'list_cursor' });
    expect(described.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    const called = await h.call(
      'list_cursor',
      {},
      {
        fingerprint: described.fingerprint,
        projection: { syntax: 'jmespath', expression: 'data[].id' },
      },
    );
    expect(called.structuredContent).toMatchObject({ status: 200, body: ['a', 'b'] });
    expect(called.structuredContent?.pagination).toMatchObject({ pages: 1, more: true, next: { cursor: '2' } });
    const jsonpath = await h.call(
      'get_user',
      { id: '7' },
      { projection: { syntax: 'jsonpath', expression: '$.name' } },
    );
    expect(jsonpath.structuredContent?.body).toEqual(['Ada']);
    expect(h.rest.count()).toBe(2);
  });

  it('refuses bad projections before sending, and controls on MCP tools or with the flag off', async () => {
    const h = await setup();
    await h.create();
    const invalid = await h.call('get_user', { id: '1' }, { projection: { syntax: 'jmespath', expression: 'a[' } });
    expect(payload(invalid).error.code).toBe('invalid_projection');
    const complex = await h.call(
      'get_user',
      { id: '1' },
      { projection: { syntax: 'jsonpath', expression: `$${'.a'.repeat(300)}` } },
    );
    expect(payload(complex).error.code).toBe('projection_too_complex');
    expect(h.rest.count()).toBe(0);
    // An MCP tool takes no REST control.
    await h.addConnection(h.manager);
    const mcp = await h.agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'x' }, environment: 'prod' },
    });
    expect(payload(mcp).error.code).toBe('invalid_arguments');
  });

  it('keeps the meta-tool schemas unchanged while the flag is off', async () => {
    const off = await createGatewayHarness({});
    const on = await createGatewayHarness(ON);
    const schemas = async (h: Awaited<ReturnType<typeof createGatewayHarness>>) => {
      const client = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
      const tools = (await client.listTools()).tools;
      return Object.fromEntries(
        tools
          .filter((t) => t.name === 'mcp_call_tool' || t.name === 'mcp_search_tools')
          .map((t) => [t.name, t.inputSchema]),
      ) as Record<string, { properties: Record<string, unknown> }>;
    };
    const offSchemas = await schemas(off);
    const onSchemas = await schemas(on);
    expect(Object.keys(offSchemas.mcp_call_tool?.properties ?? {})).toEqual([
      'server',
      'tool',
      'arguments',
      'fingerprint',
      'approvalId',
      'idempotencyKey',
      'projection',
    ]);
    expect(Object.keys(offSchemas.mcp_search_tools?.properties ?? {})).toEqual(['query', 'server', 'limit']);
    expect(Object.keys(onSchemas.mcp_call_tool?.properties ?? {})).toEqual(
      expect.arrayContaining(['environment', 'projection', 'page']),
    );
    expect(Object.keys(onSchemas.mcp_search_tools?.properties ?? {})).toContain('tags');
  });

  it('applies a projection before the result cap, so a filter can reduce an oversized body', async () => {
    const h = await setup({ env: { ...ON, UPSTREAM_MAX_RESULT_BYTES: '16384' } });
    await h.create();
    const whole = await h.call('large');
    expect(payload(whole).error.code).toBe('too_large');
    const filtered = await h.call('large', {}, { projection: { syntax: 'jmespath', expression: 'total' } });
    expect(filtered.structuredContent).toMatchObject({ status: 200, body: 400 });
    const still = await h.call('large', {}, { projection: { syntax: 'jmespath', expression: 'rows' } });
    expect(payload(still).error.code).toBe('too_large');
  });

  it('follows cursor pages within the request budget and passes a cursor through', async () => {
    const h = await setup();
    await h.create();
    const all = await h.call('list_cursor', {}, { page: { follow: 3 } });
    expect(all.structuredContent?.body).toEqual(['a', 'b', 'c', 'd', 'e'].map((id) => expect.objectContaining({ id })));
    expect(all.structuredContent?.pagination).toMatchObject({ pages: 3, items: 5, more: false, next: null });
    expect(h.rest.requests.map((r) => r.search)).toEqual(['', '?cursor=2', '?cursor=4']);
    const [invoke] = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'success');
    expect(invoke?.detail.upstreamRequests).toBe(3);

    const second = await h.call('list_cursor', {}, { page: { cursor: '2' } });
    expect(second.structuredContent?.body).toMatchObject({ data: [{ id: 'c' }, { id: 'd' }] });
    expect(second.structuredContent?.pagination).toMatchObject({ next: { cursor: '4' }, more: true });
    const pages = await h.call('list_pages', {}, { page: { page: 2 } });
    expect(pages.structuredContent?.body).toEqual({
      items: [
        { id: 'c', n: 3, owner: 'ada' },
        { id: 'd', n: 4, owner: 'ada' },
      ],
    });
    expect(h.rest.requests.at(-1)?.search).toBe('?page=2&per_page=2');
    // Merged pages are projected as one list.
    const ids = await h.call(
      'list_cursor',
      {},
      { page: { follow: 2 }, projection: { syntax: 'jmespath', expression: '[].id' } },
    );
    expect(ids.structuredContent?.body).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('follows Link headers on the same origin only, and never past the request budget', async () => {
    const h = await setup();
    await h.create();
    const linked = await h.call('list_link', {}, { page: { follow: 2 } });
    expect(linked.structuredContent?.body).toHaveLength(5);
    expect(linked.structuredContent?.pagination).toMatchObject({ pages: 3, more: false });
    const evil = await h.call('list_evil_link', {}, { page: { follow: 3 } });
    expect(evil.structuredContent?.body).toHaveLength(4);
    expect(evil.structuredContent?.pagination).toMatchObject({ pages: 2, more: false, stop: 'unsafe_next_link' });
    expect(h.rest.count(EVIL_HOST)).toBe(0);
    const tooMany = await h.call('list_link', {}, { page: { follow: 4 } });
    expect(tooMany.isError).toBe(true);
    const wrongKind = await h.call('list_link', {}, { page: { cursor: 'x' } });
    expect(payload(wrongKind).error.code).toBe('invalid_arguments');
    expect(h.rest.count()).toBe(5);
  });

  it('refuses pagination of a write and of an operation without a spec, sending nothing', async () => {
    const h = await setup();
    await h.create();
    expect(payload(await h.call('bulk_write', {}, { page: { follow: 1 } })).error.code).toBe('pagination_refused');
    expect(payload(await h.call('get_user', { id: '1' }, { page: { follow: 1 } })).error.code).toBe(
      'pagination_unsupported',
    );
    expect((await h.api('GET', '/approvals', h.manager)).json.items).toEqual([]);
    expect(h.rest.count()).toBe(0);
  });

  it('never returns an inaccessible operation, with or without a tag filter', async () => {
    const h = await setup();
    const id = await h.create();
    await h.policy(`${id}/list_link`, 'discover', 'deny');
    const profile = await h.api('POST', '/profiles', h.manager, {
      name: 'p',
      isDefault: true,
      mode: 'on_demand',
      tools: OPERATIONS.filter((op) => op.name !== 'get_user').map((op) => `${id}/${op.name}`),
    });
    expect(profile.status).toBe(201);
    for (const args of [
      { query: 'list items' },
      { query: 'list items', tags: ['paged'] },
      { query: 'user', tags: ['crm'] },
    ]) {
      const hits = (await h.tool('mcp_search_tools', args)).results.map((hit: Payload) => hit.tool);
      expect(hits).not.toContain('list_link');
      expect(hits).not.toContain('get_user');
    }
    expect(
      (await h.tool('mcp_search_tools', { query: 'items', tags: ['paged'] })).results.map((r: Payload) => r.tool),
    ).toEqual(['list_cursor']);
    // An edited operation is quarantined until a person approves it: not found meanwhile.
    const edited = await h.api('PUT', `/connections/${id}/operations/list_cursor`, h.manager, {
      ...OPERATIONS[3],
      description: 'List items by cursor, edited',
    });
    expect(edited.json.catalog).toMatchObject({ quarantined: 1 });
    expect((await h.tool('mcp_search_tools', { query: 'items', tags: ['paged'] })).results).toEqual([]);
    expect(h.rest.count()).toBe(0);
  });

  it('rechecks grants on a pinned call: revoking the invoke policy refuses it with zero sends', async () => {
    const h = await setup();
    const id = await h.create();
    const profile = await h.api('POST', '/profiles', h.manager, {
      name: 'pinned',
      isDefault: true,
      mode: 'hybrid',
      pinned: [`${id}/get_user`],
    });
    expect(profile.status).toBe(201);
    const listed = (await h.agent.listTools()).tools.map((tool) => tool.name);
    // Pinning an operation lists nothing (ADR 0091): only its alias keeps working.
    expect(listed).not.toContain('billing__get_user');
    const first = await h.agent.callTool({ name: 'billing__get_user', arguments: { id: '1' } });
    expect(payload(first)).toMatchObject({ status: 200, body: { id: '1' } });
    // Direct calls take the REST controls in _meta.
    const projected = await h.agent.callTool({
      name: 'billing__get_user',
      arguments: { id: '2' },
      _meta: { 'best.agentkit/projection': { syntax: 'jmespath', expression: 'name' } },
    });
    expect(payload(projected).body).toBe('Ada');
    expect(h.rest.count()).toBe(2);
    await h.policy(`${id}/get_user`, 'invoke', 'deny');
    // The pinned alias is refused (no longer listed as callable), and so is the same call by name.
    const revoked = await h.agent.callTool({ name: 'billing__get_user', arguments: { id: '1' } });
    expect(revoked.isError).toBe(true);
    expect(['policy_denied', 'tool_not_found']).toContain(payload(revoked).error.code);
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('policy_denied');
    await h.policy(`${id}/get_user`, 'discover', 'deny');
    const hidden = await h.agent.callTool({ name: 'billing__get_user', arguments: { id: '1' } });
    expect(hidden.isError).toBe(true);
    expect(h.rest.count()).toBe(2);
    const badMeta = await h.agent.callTool({
      name: 'billing__get_user',
      arguments: { id: '1' },
      _meta: { 'best.agentkit/page': { follow: 99 } },
    });
    expect(badMeta.isError).toBe(true);
  });

  it('refreshes clients: a new operation bumps the tool list revision and is usable through the meta-tools once approved', async () => {
    const h = await setup();
    const id = await h.create();
    const revision = async () =>
      (await h.db.prepare("SELECT tools FROM catalog_revisions WHERE owner = 'user-1'").first<{ tools: number }>())
        ?.tools ?? 0;
    const before = await revision();
    const added = await h.api('POST', `/connections/${id}/operations`, h.manager, {
      name: 'lookup_user',
      description: 'Look a customer up by id',
      tags: ['crm'],
      method: 'GET',
      path: '/users/{id}',
      parameters: [{ name: 'id', in: 'path' }],
      risk: 'read',
    });
    expect(added.json.catalog).toMatchObject({ added: 1, quarantined: 1 });
    // The same endpoint as get_user under another name, so it is quarantined until a person approves it from another client than the one that added it.
    expect((await h.tool('mcp_search_tools', { query: 'customer', tags: ['crm'] })).results).toEqual([]);
    await h.approveAll(id);
    // A client with dynamic refresh is told the list changed (the change feed reads this counter).
    expect(await revision()).toBeGreaterThan(before);
    // A client without it keeps its listing and reaches the new operation through the meta-tools.
    const hits = (await h.tool('mcp_search_tools', { query: 'customer', tags: ['crm'] })).results;
    expect(hits.map((hit: Payload) => hit.tool)).toEqual(['lookup_user']);
    expect((await h.call('lookup_user', { id: '9' })).structuredContent?.body).toMatchObject({ id: '9' });
  });

  describe('binary and oversized answers', () => {
    let fixture: StorageFixture;
    afterEach(() => fixture?.cleanup());

    it('stores a binary answer as an artifact of the caller with an authorized download', async () => {
      fixture = await fsFixture();
      const h = await setup({ env: { ...ON, ARTIFACTS_ENABLED: 'true' }, storage: fixture });
      await h.create();
      const result = await h.call('report_pdf');
      const body = result.structuredContent as Payload;
      expect(body).toMatchObject({ status: 200, body: null, bodyOmitted: 'binary' });
      expect(body.artifact).toMatchObject({ contentType: 'application/pdf', bytes: 17 });
      expect(await fixture.count()).toBe(1);
      const download = await h.fetchApp(body.artifact.download.url, { headers: body.artifact.download.headers });
      expect(download.status).toBe(200);
      expect(await download.text()).toBe('%PDF-1.7\n%report\n');
      // Without the intent header the bytes are not served.
      expect((await h.fetchApp(body.artifact.download.url)).status).not.toBe(200);
      // Another owner cannot read it.
      const other = await h.token('mcp:manage', 'user-2', 'console');
      expect((await h.api('GET', `/artifacts/${body.artifact.artifactId}`, other)).status).toBe(404);

      // A binary answer that carries the credential is withheld, never stored.
      const leaked = await h.call('binary_echo');
      expect(leaked.structuredContent).toMatchObject({ body: null, bodyOmitted: 'redacted' });
      expect(await fixture.count()).toBe(1);
      await h.expectNoCanary();
    });

    it('stores an oversized answer as an artifact when the result cap is passed', async () => {
      fixture = await fsFixture();
      const h = await setup({
        env: { ...ON, ARTIFACTS_ENABLED: 'true', UPSTREAM_MAX_RESULT_BYTES: '16384' },
        storage: fixture,
      });
      await h.create();
      const result = await h.call('large');
      expect(result.structuredContent).toMatchObject({ status: 200, body: null, bodyOmitted: 'too_large' });
      expect(result.structuredContent?.artifact).toMatchObject({ contentType: 'application/json' });
    });

    it('withholds a binary body with a notice where artifacts are off', async () => {
      const h = await setup();
      await h.create();
      const result = await h.call('report_pdf');
      expect(result.structuredContent).toMatchObject({ status: 200, body: null, bodyOmitted: 'binary' });
      expect(result.structuredContent?.notice).toContain('artifacts');
    });
  });
});
