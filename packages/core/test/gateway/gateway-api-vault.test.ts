import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeBaseUrl, segmentProblem, validateOperation } from '../../src/apivault/model.js';
import { buildRestRequest, RequestRefusal } from '../../src/apivault/request-builder.js';
import { parseRestCredential } from '../../src/apivault/rest-credential.js';
import {
  ALT_REST_HOST,
  CANARY,
  canaryForms,
  createFakeRest,
  EVIL_HOST,
  REST_BASE_URL,
  REST_HOST,
} from '../upstream/fake-rest.js';
import { auditRows, createGatewayHarness, onlyAgentSends, type Payload, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { API_VAULT_ENABLED: 'true' };

type CallResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Payload };

/** The operations most tests use: reads, a write with a body, a destructive delete and leak probes. */
const OPERATIONS = [
  {
    name: 'get_user',
    title: 'Get a user',
    description: 'Read one user by id',
    tags: ['users'],
    method: 'GET',
    path: '/users/{id}',
    parameters: [
      { name: 'id', in: 'path', schema: { type: 'string' } },
      { name: 'X-Trace-Note', in: 'header', schema: { type: 'string' } },
      { name: 'fields', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
    ],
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
  {
    name: 'delete_item',
    method: 'DELETE',
    path: '/items/{id}',
    parameters: [{ name: 'id', in: 'path' }],
    risk: 'destructive',
  },
  { name: 'echo_secret', description: 'Echo the request credential', method: 'GET', path: '/echo', risk: 'read' },
  { name: 'error_echo', method: 'GET', path: '/error', risk: 'read' },
  { name: 'redirect', method: 'GET', path: '/redirect', risk: 'read' },
  { name: 'local_redirect', method: 'GET', path: '/local-redirect', risk: 'read' },
  { name: 'binary', method: 'GET', path: '/binary', risk: 'read' },
  { name: 'slow_write', method: 'POST', path: '/slow', risk: 'write', timeoutMs: 1000 },
];

async function setup(env: Record<string, string> = ON, credential: unknown = { type: 'bearer', token: CANARY }) {
  const rest = createFakeRest();
  // A resolver a test can repoint, to prove the destination is checked again at send time.
  const dns: Record<string, string[]> = {};
  const resolver = async (host: string) => dns[host] ?? ['93.184.216.34'];
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const h = await createGatewayHarness(env, { resolver }, { intercept: rest.handle });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  // The same person on another client: a REST operation is approved by a client that did not edit it.
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const agentToken = await h.token(AGENT, 'user-1', 'agent-7');
  const agent = await h.mcp(agentToken);
  const results: string[] = [];
  const call = async (tool: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    const result = (await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool, arguments: args, ...extra },
    })) as CallResult;
    results.push(JSON.stringify(result));
    return result;
  };
  /** A person approves every quarantined tool of the connection, from the reviewing client. */
  const approveAll = async (connectionId: string) => {
    const items = (await h.api('GET', `/connections/${connectionId}/tools?limit=100`, reviewer)).json
      .items as Payload[];
    for (const item of items.filter((entry) => entry.state === 'quarantined')) {
      const approved = await h.api('PATCH', `/connections/${connectionId}/tools/${item.name}`, reviewer, {
        approve: true,
        fingerprint: item.fingerprint,
      });
      expect(approved.status).toBe(200);
    }
  };
  /** Create the connection; its new operations start quarantined, and are then approved unless `review` is false. */
  const create = async (body: Record<string, unknown> = {}, { review = true } = {}) => {
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: { baseUrl: REST_BASE_URL },
      credential,
      operations: OPERATIONS,
      ...body,
    });
    if (created.status === 201 && review) await approveAll(created.json.connection.id);
    return created;
  };
  /** Every stored audit row and recorded payload, as text. */
  const auditText = async () => {
    const events = await h.db.prepare('SELECT action, target, detail FROM audit_events').all();
    const payloads = await h.db.prepare('SELECT payload FROM audit_payloads').all();
    return JSON.stringify([events.results, payloads.results]);
  };
  /**
   * Zero exposed canaries: no form of the secret in any management answer, tool result, audit row
   * or log line this test produced.
   */
  const expectNoCanary = async () => {
    const haystacks = [...h.bodies, ...results, await auditText(), ...logs];
    for (const form of canaryForms()) {
      for (const text of haystacks) expect(text).not.toContain(form);
    }
  };
  const tool = async (connectionId: string, name: string) =>
    (await h.api('GET', `/connections/${connectionId}/tools`, manager)).json.items.find(
      (item: Payload) => item.name === name,
    ) as Payload;
  const approveTool = async (connectionId: string, name: string) => {
    const current = await tool(connectionId, name);
    return h.api('PATCH', `/connections/${connectionId}/tools/${name}`, reviewer, {
      approve: true,
      fingerprint: current.fingerprint,
    });
  };
  return {
    ...h,
    rest,
    dns,
    logs,
    manager,
    reviewer,
    agent,
    call,
    create,
    approveAll,
    auditText,
    expectNoCanary,
    tool,
    approveTool,
    results,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault: flag', () => {
  it('refuses kind rest and mounts no route while API_VAULT_ENABLED is off', async () => {
    const h = await setup({});
    const created = await h.create();
    expect(created.status).toBe(400);
    expect(created.json.error).toBe('invalid_request');
    expect((await h.api('GET', '/connections/x/operations', h.manager)).status).toBe(404);
    expect((await h.api('GET', '/connections/x/environments', h.manager)).status).toBe(404);
    expect((await h.api('GET', '/connections', h.manager)).json.items).toEqual([]);
    expect(h.rest.count()).toBe(0);
  });

  it('refuses every call of a REST connection once the flag is turned off, sending nothing', async () => {
    const on = await setup();
    const created = await on.create();
    expect(created.status).toBe(201);
    // The same database served by a gateway with the flag off.
    const off = await createGatewayHarness({}, {}, { intercept: on.rest.handle, wrapDb: () => on.db });
    const agent = await off.mcp(await off.token(AGENT, 'user-1', 'agent'));
    const result = (await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'get_user', arguments: { id: '1' } },
    })) as CallResult;
    expect(result.isError).toBe(true);
    expect(payload(result).error.code).toBe('api_vault_disabled');
    // A refresh and a test of the connection send nothing either.
    const manager = await off.token(MANAGE, 'user-1', 'console');
    const id = created.json.connection.id;
    expect((await off.api('POST', `/connections/${id}/refresh`, manager)).json.error).toBe('api_vault_disabled');
    expect((await off.api('POST', `/connections/${id}/test`, manager)).json.error).toBe('api_vault_disabled');
    expect(on.rest.count()).toBe(0);
  });
});

describe('API Vault: REST connections', () => {
  it('creates a REST connection whose operations are catalog tools, and calls one through the governed path', async () => {
    const h = await setup();
    const created = await h.create();
    expect(created.status).toBe(201);
    expect(created.json.connection).toMatchObject({
      kind: 'rest',
      name: 'billing',
      url: REST_BASE_URL,
      status: 'connected',
    });
    // New writes wait for a person's approval (the `create` helper then approves them from the
    // reviewing client); reads run at once (ADR 0084).
    expect(created.json.catalog).toMatchObject({
      total: OPERATIONS.length,
      added: OPERATIONS.length,
      quarantined: OPERATIONS.filter((operation) => operation.risk !== 'read').length,
    });
    const id = created.json.connection.id as string;
    expect(h.rest.count()).toBe(0);

    // Discovery: search by tag and path finds it, and the schema hides the binding.
    const search = payload(await h.agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'users' } }));
    expect(search.results.map((r: Payload) => r.tool)).toContain('get_user');
    const detail = payload(
      await h.agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'billing', tool: 'get_user' } }),
    );
    expect(detail.inputSchema.required).toEqual(['id']);
    expect(JSON.stringify(detail)).not.toContain(REST_HOST);

    const result = await h.call('get_user', { id: 'u 1', fields: ['a', 'b'], 'X-Trace-Note': 'hello' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: 200,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-1' },
      body: { id: 'u 1', name: 'Ada' },
    });
    // Response headers outside the allowlist never come back.
    expect(result.structuredContent?.headers).not.toHaveProperty('set-cookie');
    expect(result.structuredContent?.headers).not.toHaveProperty('x-internal-host');
    expect(h.rest.count()).toBe(1);
    const sent = h.rest.requests[0];
    expect(sent).toMatchObject({
      host: REST_HOST,
      method: 'GET',
      path: '/v1/users/u%201',
      search: '?fields=a&fields=b',
    });
    expect(sent?.headers.authorization).toBe(`Bearer ${CANARY}`);
    expect(sent?.headers['x-trace-note']).toBe('hello');

    const [invoke] = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'success');
    expect(invoke?.detail).toMatchObject({
      connectionId: id,
      tool: 'get_user',
      runtime: 'cloud',
      agentId: 'agent-7',
      upstreamRequests: 1,
    });
    expect(invoke?.detail.traceId).toMatch(/^[0-9a-f]{32}$/);
    await h.expectNoCanary();
  });

  it('holds a write for approval with zero sends, then sends the approved call once', async () => {
    const h = await setup();
    await h.create();
    const held = payload(await h.call('create_item', { body: { label: 'x' } }));
    expect(held.status).toBe('approval_required');
    expect(h.rest.count()).toBe(0);
    await onlyAgentSends(h);
    const decided = await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(decided.status).toBe(200);
    const done = await h.call('create_item', { body: { label: 'x' } }, { approvalId: held.approvalId });
    expect(done.structuredContent).toMatchObject({ status: 201, body: { created: { label: 'x' } } });
    expect(h.rest.count()).toBe(1);
    expect(h.rest.requests[0]).toMatchObject({ method: 'POST', path: '/v1/items', body: '{"label":"x"}' });
    expect(h.rest.requests[0]?.headers['content-type']).toBe('application/json');
    // Single use: the same approval sends nothing more.
    const again = await h.call('create_item', { body: { label: 'x' } }, { approvalId: held.approvalId });
    expect(payload(again).error.code).toBe('approval_invalid');
    expect(h.rest.count()).toBe(1);
    await h.expectNoCanary();
  });

  it('voids an approval when its operation is edited: quarantined, then approval_invalid, zero sends', async () => {
    const h = await setup();
    const id = (await h.create()).json.connection.id as string;
    const held = payload(await h.call('create_item', { body: { label: 'x' } }));
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    const before = await h.tool(id, 'create_item');

    // The manager edits the operation after the approval: its fingerprint changes and it is quarantined.
    const edited = await h.api('PUT', `/connections/${id}/operations/create_item`, h.manager, {
      ...OPERATIONS[1],
      path: '/items/bulk',
    });
    expect(edited.status).toBe(200);
    expect(edited.json.catalog).toMatchObject({ changed: 1, quarantined: 1 });
    const after = await h.tool(id, 'create_item');
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.state).toBe('quarantined');

    const refused = await h.call('create_item', { body: { label: 'x' } }, { approvalId: held.approvalId });
    expect(refused.isError).toBe(true);
    expect(h.rest.count()).toBe(0);
    // Even once a person approves the new definition, the old approval stays bound to the old one.
    expect((await h.approveTool(id, 'create_item')).status).toBe(200);
    const stale = await h.call('create_item', { body: { label: 'x' } }, { approvalId: held.approvalId });
    expect(payload(stale).error.code).toBe('approval_invalid');
    expect(h.rest.count()).toBe(0);
  });

  it('quarantines every operation when the base URL changes, sending nothing until re-approved', async () => {
    const h = await setup();
    const id = (await h.create()).json.connection.id as string;
    const [environment] = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items;
    expect(environment).toMatchObject({ name: 'default', active: true, secretRef: `connection:${id}` });
    const moved = await h.api('PATCH', `/connections/${id}/environments/${environment.id}`, h.manager, {
      baseUrl: `https://${ALT_REST_HOST}/v1`,
    });
    expect(moved.status).toBe(200);
    expect(moved.json.catalog).toMatchObject({ changed: OPERATIONS.length, quarantined: OPERATIONS.length });
    expect(moved.json.connection.url).toBe(`https://${ALT_REST_HOST}/v1`);

    const refused = await h.call('get_user', { id: '1' });
    expect(refused.isError).toBe(true);
    expect(h.rest.count()).toBe(0);

    // The key stayed with the host it was entered for, so an approval alone sends nothing either.
    await h.approveTool(id, 'get_user');
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('auth_required');
    expect(h.rest.count()).toBe(0);
    const entered = await h.api('PUT', `/connections/${id}/environments/${environment.id}/credential`, h.manager, {
      credential: { type: 'bearer', token: CANARY },
    });
    expect(entered.status).toBe(200);
    await h.approveTool(id, 'get_user');
    const sent = await h.call('get_user', { id: '1' });
    expect(sent.structuredContent).toMatchObject({ status: 200, body: { host: ALT_REST_HOST } });
    expect(h.rest.count(ALT_REST_HOST)).toBe(1);
    expect(h.rest.count(REST_HOST)).toBe(0);
  });

  it.each([
    // Another host is refused for its key first: the stored one was entered for the old host.
    [`https://${EVIL_HOST}/v1`, 'auth_required'],
    [`https://${REST_HOST}/v2`, 'stale_definition'],
  ])('refuses a call whose base URL became %s after its catalog row, sending nothing', async (baseUrl, code) => {
    const h = await setup();
    const id = (await h.create()).json.connection.id as string;
    // A definition written behind the catalog's back (a failed rebuild, a racing edit).
    await h.db.prepare('UPDATE api_environments SET base_url = ? WHERE connection_id = ?').bind(baseUrl, id).run();
    const result = await h.call('get_user', { id: '1' });
    expect(payload(result).error.code).toBe(code);
    expect(h.rest.count()).toBe(0);
  });

  it('never follows a redirect: the credential and request stay on the stored origin', async () => {
    const h = await setup();
    await h.create();
    for (const name of ['redirect', 'local_redirect']) {
      const result = await h.call(name);
      expect(result.isError).toBe(true);
      expect(payload(result)).toMatchObject({
        error: { code: 'transport_error', outcome: 'unknown', retryable: true },
      });
    }
    expect(h.rest.count(EVIL_HOST)).toBe(0);
    // Each call reached the stored origin once and nothing followed.
    expect(h.rest.count(REST_HOST)).toBe(2);
    await h.expectNoCanary();
  });

  it('refuses private and metadata destinations at save time and at call time, sending nothing', async () => {
    const h = await setup();
    for (const baseUrl of [
      'https://169.254.169.254/latest',
      'https://localhost:8443/v1',
      'https://10.0.0.7/v1',
      `http://${REST_HOST}/v1`,
      'https://rebind.test/v1',
      'https://metadata.internal/v1',
    ]) {
      h.dns['rebind.test'] = ['169.254.169.254'];
      const refused = await h.create({ environment: { baseUrl } });
      expect(refused.status, baseUrl).toBe(400);
    }
    for (const baseUrl of [
      `${REST_BASE_URL}?x=1`,
      `${REST_BASE_URL}#x`,
      `https://u:p@${REST_HOST}/v1`,
      `${REST_BASE_URL}/../x`,
    ]) {
      const refused = await h.create({ environment: { baseUrl } });
      expect(refused.status, baseUrl).toBe(400);
      expect(refused.json.error).toBe('invalid_environment');
    }
    const id = (await h.create()).json.connection.id as string;
    // The name later resolves to a private address: refused at send time.
    h.dns[REST_HOST] = ['10.1.2.3'];
    const result = await h.call('get_user', { id: '1' });
    expect(payload(result).error.code).toBe('blocked_destination');
    expect(h.rest.count()).toBe(0);
    // And the health check reports it without a request.
    const test = await h.api('POST', `/connections/${id}/test`, h.manager);
    expect(test.json).toMatchObject({ ok: false, error: 'blocked_destination' });
    expect(h.rest.count()).toBe(0);
  });

  it('refuses path traversal, encoded slashes and header injection before anything is sent', async () => {
    const h = await setup();
    await h.create();
    for (const id of ['..', '../admin', 'a/b', 'a%2Fb', 'a%5cb', 'a\\b', '.']) {
      const result = await h.call('get_user', { id });
      expect(payload(result).error.code, id).toBe('invalid_arguments');
    }
    for (const note of ['x\r\nX-Injected: 1', 'x\ny']) {
      const result = await h.call('get_user', { id: '1', 'X-Trace-Note': note });
      expect(result.isError).toBe(true);
    }
    // Undeclared arguments (a URL, a header) are refused by the schema.
    const extra = await h.call('get_user', { id: '1', url: `https://${EVIL_HOST}/`, Authorization: 'x' });
    expect(payload(extra).error.code).toBe('invalid_arguments');
    // A destructive write with a traversal is refused before an approval is even requested.
    const held = await h.call('delete_item', { id: '..' });
    expect(payload(held).error.code).toBe('invalid_arguments');
    expect((await h.api('GET', '/approvals', h.manager)).json.items).toEqual([]);
    expect(h.rest.count()).toBe(0);
  });

  it('refuses unsafe definitions at save time', async () => {
    const h = await setup();
    const id = (await h.create({ operations: [] })).json.connection.id as string;
    const bad = [
      { name: 'abs', method: 'GET', path: `https://${EVIL_HOST}/x` },
      { name: 'dots', method: 'GET', path: '/a/../b' },
      { name: 'enc', method: 'GET', path: '/a%2fb' },
      { name: 'auth', method: 'GET', path: '/a', parameters: [{ name: 'Authorization', in: 'header' }] },
      { name: 'host', method: 'GET', path: '/a', parameters: [{ name: 'Host', in: 'header' }] },
      { name: 'fwd', method: 'GET', path: '/a', parameters: [{ name: 'X-Forwarded-For', in: 'header' }] },
      { name: 'getbody', method: 'GET', path: '/a', body: {} },
      { name: 'unused', method: 'GET', path: '/a', parameters: [{ name: 'x', in: 'path' }] },
      {
        name: 'objpath',
        method: 'GET',
        path: '/{x}',
        parameters: [{ name: 'x', in: 'path', schema: { type: 'object' } }],
      },
      { name: 'Upper', method: 'GET', path: '/a' },
      { name: 'trace', method: 'OPTIONS', path: '/a' },
    ];
    for (const operation of bad) {
      const refused = await h.api('POST', `/connections/${id}/operations`, h.manager, operation);
      expect(refused.status, operation.name).toBe(400);
    }
    expect((await h.api('GET', `/connections/${id}/operations`, h.manager)).json.total).toBe(0);
  });

  it('scrubs the credential, in every encoding, from a response that echoes it', async () => {
    const h = await setup();
    await h.create();
    const result = await h.call('echo_secret');
    expect(result.isError).toBeFalsy();
    const body = result.structuredContent?.body as Payload;
    expect(body.auth).toBe('[redacted]');
    expect(body.nested.k).toEqual(['[redacted]']);
    expect(body.esc.escaped).toBe('[redacted]');
    expect(result.structuredContent?.headers['x-request-id']).toBe('id-[redacted]');
    await h.expectNoCanary();
  });

  it('scrubs the credential from an error answer, and binary bodies are withheld', async () => {
    const h = await setup();
    await h.create();
    const result = await h.call('error_echo');
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.status).toBe(500);
    expect(result.structuredContent?.body).toContain('[redacted]');
    const binary = await h.call('binary');
    expect(binary.structuredContent).toMatchObject({ status: 200, body: null, bodyOmitted: 'binary' });
    await h.expectNoCanary();
  });

  it('sends nothing when a policy denies the operation', async () => {
    const h = await setup();
    const id = (await h.create()).json.connection.id as string;
    await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${id}/get_user`,
      action: 'invoke',
      effect: 'deny',
    });
    const result = await h.call('get_user', { id: '1' });
    expect(payload(result).error.code).toBe('policy_denied');
    expect(h.rest.count()).toBe(0);
  });

  it('keeps owners apart: another owner can neither see, edit nor call the operations', async () => {
    const h = await setup();
    const id = (await h.create()).json.connection.id as string;
    const other = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', `/connections/${id}/operations`, other)).status).toBe(404);
    expect((await h.api('GET', `/connections/${id}/environments`, other)).status).toBe(404);
    const put = await h.api('PUT', `/connections/${id}/operations/get_user`, other, OPERATIONS[0]);
    expect(put.status).toBe(404);
    const agent = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    const result = (await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'get_user', arguments: { id: '1' } },
    })) as CallResult;
    expect(result.isError).toBe(true);
    const search = payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'user' } }));
    // Only the gateway's own tools, which name no server, can match.
    expect(search.results.filter((hit: Payload) => hit.server !== undefined)).toEqual([]);
    expect(h.rest.count()).toBe(0);
  });

  it('keeps edit and invoke rights apart: a token that can invoke cannot change a definition', async () => {
    const h = await setup();
    const id = (await h.create()).json.connection.id as string;
    const both = await h.token(`${AGENT} ${MANAGE}`, 'user-1', 'agent');
    const put = await h.api('PUT', `/connections/${id}/operations/get_user`, both, OPERATIONS[0]);
    expect(put.json.error).toBe('separation_of_duties');
    const env = (await h.api('GET', `/connections/${id}/environments`, both)).json.items[0];
    const patch = await h.api('PATCH', `/connections/${id}/environments/${env.id}`, both, {
      baseUrl: `https://${EVIL_HOST}`,
    });
    expect(patch.json.error).toBe('separation_of_duties');
  });

  it('marks the connection auth_required on 401 and reports the outcome as known', async () => {
    const h = await setup(ON, { type: 'bearer', token: 'wrong-token-value' });
    const id = (await h.create()).json.connection.id as string;
    const result = await h.call('get_user', { id: '1' });
    expect(payload(result).error.code).toBe('auth_required');
    expect((await h.api('GET', `/connections/${id}`, h.manager)).json.connection.status).toBe('auth_required');
  });

  it('sends basic and query-placed credentials, and scrubs them too', async () => {
    const basic = await setup(ON, { type: 'basic', username: 'user', password: CANARY });
    await basic.create();
    expect((await basic.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
    expect((await basic.call('echo_secret')).isError).toBeFalsy();
    await basic.expectNoCanary();

    const query = await setup(ON, { type: 'api_key', headers: { 'X-Unused': CANARY } });
    const created = await query.create({ environment: { baseUrl: REST_BASE_URL, credentialQuery: 'api_key' } });
    expect(created.status).toBe(201);
    expect((await query.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
    expect(query.rest.requests[0]?.search).toBe(`?${new URLSearchParams({ api_key: CANARY })}`);
    expect(query.rest.requests[0]?.headers['x-unused']).toBeUndefined();
    expect((await query.call('echo_secret')).isError).toBeFalsy();
    await query.expectNoCanary();
  });

  it('never marks a timed-out write as safe to repeat', async () => {
    const h = await setup();
    const id = (await h.create()).json.connection.id as string;
    await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${id}/slow_write`,
      action: 'invoke',
      effect: 'allow',
    });
    const result = await h.call('slow_write');
    expect(payload(result)).toMatchObject({ error: { code: 'timeout', outcome: 'unknown', retryable: false } });
    expect(h.rest.count()).toBe(1);
  });

  it('deletes operations and environments with their connection', async () => {
    const h = await setup();
    const id = (await h.create()).json.connection.id as string;
    const extra = await h.api('POST', `/connections/${id}/environments`, h.manager, {
      name: 'staging',
      baseUrl: `https://${ALT_REST_HOST}/v1`,
    });
    expect(extra.status).toBe(201);
    expect(extra.json.environment.active).toBe(false);
    const active = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items.find(
      (item: Payload) => item.active,
    );
    expect((await h.api('DELETE', `/connections/${id}/environments/${active.id}`, h.manager)).json.error).toBe(
      'environment_active',
    );
    expect((await h.api('DELETE', `/connections/${id}/operations/get_user`, h.manager)).status).toBe(204);
    expect((await h.tool(id, 'get_user')).state).toBe('stale');
    expect((await h.api('DELETE', `/connections/${id}`, h.manager)).status).toBe(204);
    const left = await h.db
      .prepare('SELECT (SELECT COUNT(*) FROM api_operations) + (SELECT COUNT(*) FROM api_environments) AS n')
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    const actions = (
      await h.db
        .prepare("SELECT action FROM audit_events WHERE action LIKE 'gateway.api_vault.%' AND outcome = 'success'")
        .all<{ action: string }>()
    ).results.map((row) => row.action);
    expect(actions).toEqual(['gateway.api_vault.environment.add', 'gateway.api_vault.operation.remove']);
    expect(h.rest.count()).toBe(0);
  });

  it('refuses MCP-only operations on a REST connection without sending anything', async () => {
    const h = await setup();
    const id = (await h.create()).json.connection.id as string;
    const oauth = await h.api('POST', `/connections/${id}/oauth/start`, h.manager, {});
    expect(oauth.json.error).toBe('oauth_not_supported');
    const refreshed = await h.api('POST', `/connections/${id}/refresh`, h.manager);
    expect(refreshed.json.catalog).toMatchObject({ total: OPERATIONS.length, changed: 0 });
    expect(h.rest.count()).toBe(0);
  });
});

describe('API Vault: building blocks', () => {
  const environment = {
    id: 'e1',
    connectionId: 'c1',
    name: 'default',
    baseUrl: 'https://api.example.com/v1',
    variables: { version: '2' },
    credentialQuery: null,
    secretRef: 'connection:c1',
    hasCredential: false,
    invoke: 'inherit' as const,
    active: true,
    createdAt: 0,
    updatedAt: 0,
  };
  const credential = { type: 'api_key' as const, headers: { Authorization: `Bearer ${CANARY}` } };

  it('fills path segments only under the stored prefix', () => {
    const operation = validateOperation({
      name: 'x',
      method: 'GET',
      path: '/v{version}/users/{id}',
      parameters: [{ name: 'id', in: 'path' }],
    });
    const built = buildRestRequest(operation, environment, { id: 'a b?c#d' }, credential);
    expect(built.url.href).toBe('https://api.example.com/v1/v2/users/a%20b%3Fc%23d');
    expect(built.headers.get('authorization')).toBe(`Bearer ${CANARY}`);
    for (const id of ['..', 'a/b', '%2f', 'x\u0000']) {
      expect(() => buildRestRequest(operation, environment, { id }, credential)).toThrow(RequestRefusal);
    }
    expect(segmentProblem('ok')).toBeNull();
  });

  it('normalizes base URLs and refuses ambiguous ones', () => {
    expect(normalizeBaseUrl('https://API.example.com/v1/')).toBe('https://api.example.com/v1');
    expect(normalizeBaseUrl('https://api.example.com')).toBe('https://api.example.com');
    for (const raw of [
      'https://api.example.com/a/./b',
      'https://api.example.com/a%2fb',
      'ftp://x.test',
      'https://x.test/a//b',
    ]) {
      expect(() => normalizeBaseUrl(raw), raw).toThrow();
    }
  });

  it('maps bearer and basic conveniences to an api_key credential', () => {
    expect(parseRestCredential({ type: 'bearer', token: 't0k3n-value' })).toEqual({
      type: 'api_key',
      headers: { Authorization: 'Bearer t0k3n-value' },
    });
    expect(parseRestCredential({ type: 'basic', username: 'u', password: 'p4ss' }).headers?.Authorization).toBe(
      `Basic ${btoa('u:p4ss')}`,
    );
    expect(() => parseRestCredential({ type: 'basic', username: 'a:b', password: 'x' })).toThrow();
    expect(() => parseRestCredential({ type: 'oauth' })).toThrow();
  });
});
