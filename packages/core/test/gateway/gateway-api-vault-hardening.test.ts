import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RestEnvironment, validateOperation } from '../../src/apivault/model.js';
import { safeNextLink } from '../../src/apivault/pagination.js';
import { buildRestRequest, RequestRefusal } from '../../src/apivault/request-builder.js';
import { operationFingerprint } from '../../src/apivault/rest-catalog.js';
import { createApiVaultStore } from '../../src/apivault/store.js';
import type { SqlDatabase, SqlStatement } from '../../src/store/sql.js';
import { credentialSecrets, parseCredential } from '../../src/upstream/credential.js';
import { decodeEscapes, revealsSecret, stripSecrets } from '../../src/upstream/upstream-error.js';
import { fsFixture, type StorageFixture } from '../artifacts/artifact-fixtures.js';
import { RESOURCE, rpc } from '../helpers.js';
import { CANARY, CANARY_SPACED, canaryForms, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import {
  auditRows,
  countingDatabase,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  onlyAgentSends,
  type Payload,
  payload,
} from './gateway-harness.js';

/**
 * Hardening of REST connections (ADR 0033, 0034): an approved call is rebuilt from fresh state
 * before it is sent, edits and approvals come from different clients, the credential is scrubbed on
 * every decoded form of an answer (and never stored in an artifact or handed back in a next link),
 * and the definition binds where the credential travels.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { API_VAULT_ENABLED: 'true' };
const NEW_HOST = 'moved.rest.test';
const URL_ELICITATION = { elicitation: { url: {} } };

type CallResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Payload };

const OPERATIONS = [
  { name: 'get_user', method: 'GET', path: '/users/{id}', parameters: [{ name: 'id', in: 'path' }], risk: 'read' },
  {
    name: 'create_item',
    method: 'POST',
    path: '/items',
    body: { schema: { type: 'object' } },
    risk: 'write',
  },
  { name: 'deep_echo', method: 'GET', path: '/deep-echo', risk: 'read' },
  { name: 'bad_json_echo', method: 'GET', path: '/bad-json-echo', risk: 'read' },
  { name: 'text_echo', method: 'GET', path: '/text-echo', risk: 'read' },
  { name: 'variant_echo', method: 'GET', path: '/variant-echo', risk: 'read' },
  { name: 'large_echo', method: 'GET', path: '/large-echo', risk: 'read' },
  { name: 'binary_echo', method: 'GET', path: '/binary-echo', risk: 'read' },
  {
    name: 'list_echo_link',
    method: 'GET',
    path: '/paged/echo-link',
    pagination: { style: 'link', pathPrefix: '/v1/paged' },
    risk: 'read',
  },
];

/**
 * A database that runs `hook` once, just before the `nth` execution of a statement whose SQL
 * matches `pattern`: an edit "landing" at an exact point of a call.
 */
function hookedDatabase(inner: SqlDatabase) {
  let pending: { pattern: RegExp; nth: number; hook: () => Promise<void> } | null = null;
  let seen = 0;
  type Hooked = SqlStatement & { unwrapped: SqlStatement };
  const wrap = (sql: string, statement: SqlStatement): Hooked => {
    const fire = async () => {
      const armed = pending;
      if (!armed?.pattern.test(sql)) return;
      seen += 1;
      if (seen < armed.nth) return;
      pending = null;
      await armed.hook();
    };
    return {
      unwrapped: statement,
      bind: (...values) => wrap(sql, statement.bind(...values)),
      first: async () => {
        await fire();
        return statement.first();
      },
      all: async () => {
        await fire();
        return statement.all();
      },
      run: async () => {
        await fire();
        return statement.run();
      },
    } as Hooked;
  };
  return {
    db: {
      prepare: (sql: string) => wrap(sql, inner.prepare(sql)),
      batch: (statements: SqlStatement[]) =>
        inner.batch(statements.map((statement) => (statement as Hooked).unwrapped ?? statement)),
    } as SqlDatabase,
    arm(pattern: RegExp, hook: () => Promise<void>, nth = 1) {
      pending = { pattern, nth, hook };
      seen = 0;
    },
  };
}

interface SetupOptions {
  env?: Record<string, string>;
  credential?: unknown;
  environment?: Record<string, unknown>;
  storage?: StorageFixture;
}

async function setup({
  env = ON,
  credential = { type: 'bearer', token: CANARY },
  environment = {},
  storage,
}: SetupOptions = {}) {
  const rest = createFakeRest();
  const moved: string[] = [];
  const intercept = async (request: Request) => {
    if (new URL(request.url).hostname === NEW_HOST) {
      moved.push(request.url);
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    }
    return rest.handle(request);
  };
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  let hooked: ReturnType<typeof hookedDatabase> | undefined;
  let counter: { calls: number } | undefined;
  const wrapDb = (inner: SqlDatabase) => {
    const counting = countingDatabase(inner);
    counter = counting.counter;
    hooked = hookedDatabase(counting.db);
    return hooked.db;
  };
  const h = await createGatewayHarness(
    env,
    { resolver: async () => ['93.184.216.34'], approvalWaitMs: 0 },
    { intercept, wrapDb, ...(storage ? { artifactStorage: storage.storage } : {}) },
  );
  const manager = await h.token(MANAGE, 'user-1', 'console');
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
  const toolsOf = async (id: string, as = reviewer) =>
    (await h.api('GET', `/connections/${id}/tools?limit=100`, as)).json.items as Payload[];
  const approve = (id: string, item: Payload, as = reviewer) =>
    h.api('PATCH', `/connections/${id}/tools/${item.name}`, as, { approve: true, fingerprint: item.fingerprint });
  // Reads run without a review (ADR 0084); approving them too settles the creator's edit.
  const approveAll = async (id: string) => {
    for (const item of await toolsOf(id)) {
      expect((await approve(id, item)).status).toBe(200);
    }
  };
  const create = async (body: Record<string, unknown> = {}, review = true) => {
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: { baseUrl: REST_BASE_URL, ...environment },
      credential,
      operations: OPERATIONS,
      ...body,
    });
    expect(created.status).toBe(201);
    const id = created.json.connection.id as string;
    if (review) await approveAll(id);
    return { id, created };
  };
  const auditText = async () => {
    const events = await h.db.prepare('SELECT action, target, detail FROM audit_events').all();
    const payloads = await h.db.prepare('SELECT payload FROM audit_payloads').all();
    return JSON.stringify([events.results, payloads.results]);
  };
  /** No form of `secret` in any answer, audit row or log line, nor once their escapes are decoded. */
  const expectNoSecret = async (secret: string) => {
    const haystacks = [...h.bodies, ...results, await auditText(), ...logs];
    for (const text of haystacks) {
      expect(revealsSecret(text, [secret])).toBe(false);
      for (const form of canaryForms(secret)) expect(decodeEscapes(decodeEscapes(text))).not.toContain(form);
    }
  };
  return {
    ...h,
    rest,
    moved,
    manager,
    reviewer,
    agentToken,
    agent,
    call,
    toolsOf,
    approve,
    approveAll,
    create,
    expectNoSecret,
    hooked: () => hooked as ReturnType<typeof hookedDatabase>,
    queries: () => counter?.calls ?? 0,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault: an approved call is rebuilt from fresh state', () => {
  async function heldWrite(h: Awaited<ReturnType<typeof setup>>) {
    const held = payload(await h.call('create_item', { body: { label: 'x' } }));
    expect(held.status).toBe('approval_required');
    await onlyAgentSends(h);
    expect(
      (await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' })).status,
    ).toBe(200);
    return held.approvalId as string;
  }

  it.each([
    // Another host leaves the key behind; another binding of the same host gives other fingerprints.
    ['host', { baseUrl: `https://${NEW_HOST}/v1` }, 'auth_required'],
    ['variables', { variables: { tenant: 'other' } }, 'stale_definition'],
  ])(
    'refuses an approved call whose destination (%s) changed while its approval was being used, with zero sends',
    async (_what, patch, change) => {
      const h = await setup();
      const { id } = await h.create();
      const approvalId = await heldWrite(h);
      const env = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items[0];
      let edited = 0;
      // The manager's edit commits just as the approval is consumed: after the call was prepared. It
      // also ends the approval, so a later millisecond than the consume's keeps that from refusing first.
      h.hooked().arm(/SET status = 'consumed'/, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const patched = await h.api('PATCH', `/connections/${id}/environments/${env.id}`, h.manager, patch);
        edited = patched.status;
      });
      const result = payload(await h.call('create_item', { body: { label: 'x' } }, { approvalId }));
      expect(edited).toBe(200);
      expect(result.error.code).toBe('approval_invalid');
      expect(h.rest.count()).toBe(0);
      expect(h.moved).toEqual([]);
      const refused = (await auditRows(h, 'gateway.tool.invoke')).find(
        (row) => row.outcome === 'denied' && row.detail.reason === 'stale_reference',
      );
      expect(refused?.detail).toMatchObject({ change });
    },
  );

  it('never pairs a key entered for a new host with the old one read just before', async () => {
    const h = await setup();
    const { id } = await h.create();
    const added = await h.api('POST', `/connections/${id}/environments`, h.manager, {
      name: 'live',
      baseUrl: REST_BASE_URL,
      credential: { type: 'bearer', token: CANARY },
    });
    const path = `/connections/${id}/environments/${added.json.environment.id}`;
    const landed: number[] = [];
    // Both land between the read of the environment and the read of its sealed key.
    h.hooked().arm(/credential_ciphertext, credential_origin FROM api_environments/, async () => {
      landed.push((await h.api('PATCH', path, h.manager, { baseUrl: `https://${NEW_HOST}/v1` })).status);
      const entered = await h.api('PUT', `${path}/credential`, h.manager, {
        credential: { type: 'bearer', token: CANARY },
      });
      landed.push(entered.status);
    });
    const result = payload(await h.call('get_user', { id: '1' }, { environment: 'live' }));
    expect(landed).toEqual([200, 200]);
    expect(result.error.code).toBe('auth_required');
    expect(h.rest.count()).toBe(0);
    expect(h.moved).toEqual([]);
  });

  it('refuses an in-band retry whose operation was edited during the wait, with zero sends', async () => {
    const h = await setup();
    const { id } = await h.create();
    const modern = async (params: Record<string, unknown>) => {
      const request = rpc('tools/call', {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': URL_ELICITATION,
        },
      });
      const res = await h.fetchApp(RESOURCE, {
        ...request,
        headers: {
          ...request.headers,
          authorization: `Bearer ${h.agentToken}`,
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': String(params.name),
        },
      });
      const text = await res.text();
      const json = res.headers.get('content-type')?.includes('text/event-stream')
        ? text
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5))
            .at(-1)
        : text;
      return JSON.parse(json ?? '{}') as Payload;
    };
    const callParams = {
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'create_item', arguments: { body: {} } },
    };
    const first = await modern(callParams);
    expect(first.result.resultType).toBe('input_required');
    const approvalId = new URL(first.result.inputRequests.approval.params.url).pathname.split('/').at(-1) as string;
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${approvalId}/decision`, h.manager, { decision: 'approved' });
    // The operation is edited while the retry waits for (and then uses) the decision.
    h.hooked().arm(/SET status = 'consumed'/, async () => {
      const put = await h.api('PUT', `/connections/${id}/operations/create_item`, h.manager, {
        method: 'POST',
        path: '/items/everything',
        body: { schema: { type: 'object' } },
        risk: 'write',
      });
      expect(put.status).toBe(200);
    });
    const retried = await modern({
      ...callParams,
      requestState: first.result.requestState,
      inputResponses: { approval: { action: 'accept' } },
    });
    expect(payload(retried.result).error.code).toBe('approval_invalid');
    expect(h.rest.count()).toBe(0);
  });

  it('refuses an approved call whose credential was rotated after its approval was used, sending neither secret', async () => {
    const h = await setup();
    const { id } = await h.create();
    const approvalId = await heldWrite(h);
    // The rotation commits after the consume, as the call reads its definitions again (the second
    // read of the operation in this call): the approval is already used, so only the recheck sees it.
    h.hooked().arm(
      /FROM api_operations WHERE owner = \? AND connection_id = \? AND name = \?$/,
      async () => {
        const rotated = await h.api('PATCH', `/connections/${id}`, h.manager, {
          credential: { type: 'api_key', headers: { Authorization: 'Bearer rotated-token-value-1' } },
        });
        expect(rotated.status).toBe(200);
      },
      2,
    );
    const result = payload(await h.call('create_item', { body: { label: 'x' } }, { approvalId }));
    expect(result.error.code).toBe('approval_invalid');
    expect(h.rest.count()).toBe(0);
    const refused = (await auditRows(h, 'gateway.tool.invoke')).find((row) => row.detail.reason === 'stale_reference');
    expect(refused?.detail).toMatchObject({ change: 'credential_changed' });
  });

  it('sends an approved call built from the current rows when nothing changed', async () => {
    const h = await setup();
    await h.create();
    const approvalId = await heldWrite(h);
    const result = await h.call('create_item', { body: { label: 'x' } }, { approvalId });
    expect(result.structuredContent?.status).toBe(201);
    expect(h.rest.count()).toBe(1);
  });
});

describe('API Vault: edit and approve rights are separate', () => {
  it('quarantines every new write until a person approves it, and runs new reads at once', async () => {
    const h = await setup();
    const { id, created } = await h.create({}, false);
    const writes = OPERATIONS.filter((operation) => operation.risk !== 'read').length;
    expect(created.json.catalog).toMatchObject({ added: OPERATIONS.length, quarantined: writes });
    expect(payload(await h.call('create_item', { body: { label: 'x' } })).error.code).toBe('tool_quarantined');
    expect(h.rest.count()).toBe(0);
    expect((await h.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
    await h.approveAll(id);
    expect((await h.toolsOf(id)).map((tool) => tool.state)).not.toContain('quarantined');
  });

  it('keeps a new read waiting when it repeats an endpoint, overrides the method or something is held', async () => {
    const h = await setup();
    const { id } = await h.create();
    const add = async (operation: Record<string, unknown>) => {
      const added = await h.api('POST', `/connections/${id}/operations`, h.manager, {
        method: 'GET',
        risk: 'read',
        ...operation,
      });
      expect(added.status).toBe(201);
      return (await h.toolsOf(id)).find((tool) => tool.name === operation.name)?.state;
    };
    const param = [{ name: 'userId', in: 'path' }];
    expect(await add({ name: 'fresh', path: '/fresh' })).toBe('active');
    expect(await add({ name: 'get_user_again', path: '/users/{userId}', parameters: param })).toBe('quarantined');
    expect(await add({ name: 'sneaky', path: '/sneaky', query: { _method: 'DELETE' } })).toBe('quarantined');
    expect((await h.api('POST', `/connections/${id}/quarantine`, h.manager)).status).toBe(200);
    expect(await add({ name: 'after_hold', path: '/after-hold' })).toBe('quarantined');
  });

  it('refuses an approval from the client that made the edit, and accepts one from another client', async () => {
    const h = await setup();
    const { id } = await h.create({}, false);
    const [item] = (await h.toolsOf(id, h.manager)).filter((entry) => entry.name === 'get_user');
    const own = await h.approve(id, item as Payload, h.manager);
    expect(own.status).toBe(403);
    expect(own.json.error).toBe('separation_of_duties');
    const denied = (await auditRows(h, 'gateway.tool.update')).find((row) => row.outcome === 'denied');
    expect(denied?.detail).toMatchObject({ reason: 'separation_of_duties' });
    expect((await h.approve(id, item as Payload, h.reviewer)).status).toBe(200);

    // The reviewer now edits the operation: only another client (here the first one) may approve it.
    const put = await h.api('PUT', `/connections/${id}/operations/get_user`, h.reviewer, {
      ...OPERATIONS[0],
      description: 'changed',
    });
    expect(put.status).toBe(200);
    const [changed] = (await h.toolsOf(id)).filter((entry) => entry.name === 'get_user');
    expect(changed?.state).toBe('quarantined');
    expect((await h.approve(id, changed as Payload, h.reviewer)).json.error).toBe('separation_of_duties');
    expect((await h.approve(id, changed as Payload, h.manager)).status).toBe(200);
  });

  it("refuses an approval from an agent's management token that retargeted the operations", async () => {
    const h = await setup();
    const { id } = await h.create();
    const agentManage = await h.token(MANAGE, 'user-1', 'agent-7');
    const env = (await h.api('GET', `/connections/${id}/environments`, agentManage)).json.items[0];
    const moved = await h.api('PATCH', `/connections/${id}/environments/${env.id}`, agentManage, {
      baseUrl: `https://${NEW_HOST}/v1`,
    });
    expect(moved.status).toBe(200);
    const [item] = (await h.toolsOf(id, agentManage)).filter((entry) => entry.name === 'get_user');
    expect(item?.state).toBe('quarantined');
    expect((await h.approve(id, item as Payload, agentManage)).json.error).toBe('separation_of_duties');
    // Replacing the credential is an edit too.
    const rotated = await h.api('PATCH', `/connections/${id}`, agentManage, {
      credential: { type: 'bearer', token: CANARY },
    });
    expect(rotated.status).toBe(200);
    // It is the first one for the new host, so where it travels joined the definitions.
    const [rebound] = (await h.toolsOf(id, agentManage)).filter((entry) => entry.name === 'get_user');
    expect((await h.approve(id, rebound as Payload, agentManage)).json.error).toBe('separation_of_duties');
    expect((await h.approve(id, rebound as Payload, h.manager)).status).toBe(200);
    expect(h.moved).toEqual([]);
  });

  it('never lets a service principal approve the REST operations it created', async () => {
    const h = await setup();
    const service = await h.token(MANAGE, 'aksvc_rest', 'aksvc_rest');
    const created = await h.api('POST', '/connections', service, {
      kind: 'rest',
      name: 'billing',
      environment: { baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: [OPERATIONS[0]],
    });
    expect(created.status).toBe(201);
    expect(created.json.catalog).toMatchObject({ quarantined: 1 });
    const id = created.json.connection.id as string;
    const [item] = (await h.api('GET', `/connections/${id}/tools`, service)).json.items as Payload[];
    expect((await h.approve(id, item as Payload, service)).json.error).toBe('principal_not_allowed');
  });
});

describe('API Vault: the credential is scrubbed on every decoded form of an answer', () => {
  it('withholds JSON nested too deep, JSON that does not parse and text that hide the secret behind escapes', async () => {
    const h = await setup();
    await h.create();
    for (const name of ['deep_echo', 'bad_json_echo', 'text_echo']) {
      const result = await h.call(name);
      expect(result.structuredContent).toMatchObject({ status: 200, body: null, bodyOmitted: 'redacted' });
    }
    await h.expectNoSecret(CANARY);
  });

  it('scrubs hex, partial and form-encoded echoes of a query-placed key with characters that encode differently', async () => {
    const h = await setup({
      credential: { type: 'api_key', headers: { 'X-Unused': CANARY_SPACED } },
      environment: { credentialQuery: 'api_key' },
    });
    await h.create();
    const result = await h.call('variant_echo');
    expect(result.structuredContent?.status).toBe(200);
    // The key travels form-encoded, the way the echo shows it back.
    expect(h.rest.requests[0]?.search).toBe(`?${new URLSearchParams({ api_key: CANARY_SPACED })}`);
    const body = result.structuredContent?.body as Payload;
    for (const field of ['hex', 'HEX', 'half']) expect(body[field]).toBe('[redacted]');
    expect(body.url).toContain('[redacted]');
    expect(result.structuredContent?.headers.link).toContain('[redacted]');
    await h.expectNoSecret(CANARY_SPACED);
  });

  it('never hands the credential query parameter, or a variant of it, back from a next link', async () => {
    const h = await setup({
      credential: { type: 'api_key', headers: { 'X-Unused': CANARY } },
      environment: { credentialQuery: 'api_key' },
    });
    await h.create();
    const result = await h.call('list_echo_link', {}, { page: { follow: 2 } });
    expect(result.structuredContent?.status).toBe(200);
    expect(result.structuredContent?.body).toHaveLength(5);
    expect(h.rest.count()).toBe(3);
    for (const request of h.rest.requests) {
      const params = new URLSearchParams(request.search);
      // The credential is set once, from the store; the echoed case variant is dropped.
      expect(params.getAll('api_key')).toEqual([CANARY]);
      expect(params.has('API_KEY')).toBe(false);
    }
    await h.expectNoSecret(CANARY);
  });

  describe('artifacts', () => {
    let fixture: StorageFixture;
    afterEach(() => fixture?.cleanup());

    it('never stores an oversized or binary answer that holds the secret', async () => {
      fixture = await fsFixture();
      const h = await setup({ env: { ...ON, ARTIFACTS_ENABLED: 'true' }, storage: fixture });
      await h.create();
      for (const name of ['large_echo', 'binary_echo']) {
        const result = await h.call(name);
        expect(result.structuredContent).toMatchObject({ status: 200, body: null, bodyOmitted: 'redacted' });
        expect(result.structuredContent?.artifact).toBeUndefined();
      }
      const stored = await h.db.prepare('SELECT COUNT(*) AS n FROM artifacts').first<{ n: number }>();
      expect(stored?.n).toBe(0);
      await h.expectNoSecret(CANARY);
    });
  });
});

describe('API Vault: definitions and their binding', () => {
  const environment = (over: Partial<RestEnvironment> = {}): RestEnvironment => ({
    id: 'e1',
    connectionId: 'c1',
    name: 'default',
    baseUrl: 'https://api.rest.test/v1',
    variables: {},
    credentialQuery: 'api_key',
    secretRef: 'connection:c1',
    hasCredential: false,
    invoke: 'inherit',
    active: true,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  });

  it('accepts risk "read" only on GET and HEAD', () => {
    for (const method of ['DELETE', 'POST', 'PUT', 'PATCH'] as const) {
      expect(() => validateOperation({ name: 'x', method, path: '/x', risk: 'read' })).toThrow(/allowed only on GET/);
    }
    expect(validateOperation({ name: 'x', method: 'HEAD', path: '/x', risk: 'read' }).risk).toBe('read');
  });

  it('refuses a query parameter an upstream may read as the credential parameter', () => {
    const credential = parseCredential({ type: 'api_key', headers: { 'X-K': 'secret-value-1' } });
    for (const name of ['API_KEY', 'api.key', 'Api_Key']) {
      const operation = validateOperation({
        name: 'x',
        method: 'GET',
        path: '/x',
        parameters: [{ name, in: 'query' }],
      });
      expect(() => buildRestRequest(operation, environment(), { [name]: 'attacker' }, credential)).toThrow(
        RequestRefusal,
      );
      // A fixed query value under a credential name is refused when it is saved.
      expect(() => validateOperation({ name: 'x', method: 'GET', path: '/x', query: { [name]: 'attacker' } })).toThrow(
        /names a credential/,
      );
    }
  });

  it('binds the credential type and header names and the timeout, never the credential value', async () => {
    const operation = validateOperation({ name: 'x', method: 'GET', path: '/x', risk: 'read' });
    const env = environment({ credentialQuery: null });
    const base = await operationFingerprint(operation, env, { type: 'api_key', headers: ['authorization'] });
    expect(await operationFingerprint(operation, env, { type: 'api_key', headers: ['authorization'] })).toBe(base);
    expect(await operationFingerprint(operation, env, { type: 'api_key', headers: ['x-other'] })).not.toBe(base);
    expect(await operationFingerprint(operation, env, { type: 'headers', headers: ['authorization'] })).not.toBe(base);
    expect(await operationFingerprint(operation, env, null)).not.toBe(base);
    const slower = validateOperation({ name: 'x', method: 'GET', path: '/x', risk: 'read', timeoutMs: 5000 });
    expect(await operationFingerprint(slower, env, { type: 'api_key', headers: ['authorization'] })).not.toBe(base);
  });

  it('quarantines the operations when the credential moves to another header, but not when only its value changes', async () => {
    const h = await setup();
    const { id } = await h.create();
    const same = await h.api('PATCH', `/connections/${id}`, h.manager, {
      credential: { type: 'bearer', token: 'another-token-value-2' },
    });
    expect(same.status).toBe(200);
    expect((await h.toolsOf(id)).every((item) => item.state === 'active')).toBe(true);
    const moved = await h.api('PATCH', `/connections/${id}`, h.manager, {
      credential: { type: 'api_key', headers: { 'X-Other': 'another-token-value-2' } },
    });
    expect(moved.status).toBe(200);
    expect((await h.toolsOf(id)).every((item) => item.state === 'quarantined')).toBe(true);
  });

  it('drops the credential parameter, its variants and secret values from a next link, and refuses encoded traversal', () => {
    expect(safeNextLink('/v1/items/..%2F..%2Fadmin?x=1', 'https://a.test/v1/items')).toBeNull();
    expect(safeNextLink('/v1/items/..%5cadmin', 'https://a.test/v1/items')).toBeNull();
    const next = safeNextLink(
      `/v1/items/x?api_key=SECRET&API_KEY=a&api.key=b&cursor=${encodeURIComponent(CANARY)}&page=2`,
      'https://a.test/v1/items',
      undefined,
      { credentialParam: 'api_key', secrets: [CANARY] },
    );
    expect(next?.params).toEqual({ page: '2' });
  });

  it('keeps the active environment when adding an active one writes nothing', async () => {
    const h = await setup();
    const { id } = await h.create();
    const store = createApiVaultStore(h.db);
    // Same name as the existing environment: the insert is a no-op, and so must the activation be.
    await h.db.batch(
      store.insertEnvironment(
        'user-1',
        id,
        {
          id: 'raced',
          name: 'default',
          baseUrl: 'https://api.rest.test/v2',
          variables: {},
          credentialQuery: null,
          active: true,
        },
        { subject: 'user-1', clientId: 'console' },
      ),
    );
    expect((await store.activeEnvironment('user-1', id))?.baseUrl).toBe(REST_BASE_URL);
  });
});

describe('scrubbing forms', () => {
  it('redacts form-encoded, hex and partial echoes of a secret', () => {
    const secrets = credentialSecrets(parseCredential({ type: 'api_key', headers: { 'X-K': CANARY_SPACED } }));
    const formEncoded = new URLSearchParams([['k', CANARY_SPACED]]).toString();
    expect(stripSecrets(`href=?${formEncoded}`, secrets)).toBe('href=?k=[redacted]');
    const hex = Array.from(new TextEncoder().encode(CANARY_SPACED), (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    );
    expect(stripSecrets(hex, secrets)).toBe('[redacted]');
    expect(stripSecrets(hex.toUpperCase(), secrets)).toBe('[redacted]');
    expect(stripSecrets(`a ${CANARY_SPACED.slice(0, 17)} b`, secrets)).toBe('a [redacted] b');
    expect(stripSecrets(`a ${CANARY_SPACED.slice(-17)} b`, secrets)).toBe('a [redacted] b');
    // A short run of the secret is ordinary text.
    expect(stripSecrets('canary key', secrets)).toBe('canary key');
  });

  it('finds a secret behind JSON, HTML and percent escapes, also escaped twice', () => {
    const secrets = [CANARY];
    const unicode = CANARY.replace('c', '\\u0063').replaceAll('/', '\\/');
    expect(revealsSecret(unicode, secrets)).toBe(true);
    expect(revealsSecret(JSON.stringify(unicode), secrets)).toBe(true);
    expect(
      revealsSecret(Array.from(CANARY, (char) => `&#x${char.charCodeAt(0).toString(16)};`).join(''), secrets),
    ).toBe(true);
    expect(revealsSecret(CANARY.replace('c', '%63'), secrets)).toBe(true);
    expect(revealsSecret('{"ok":true,"path":"\\/v1\\/items"}', secrets)).toBe(false);
  });
});

describe('API Vault: D1 queries per call', () => {
  it('keeps a read, a held write and an approved write within the Workers Free query limit', async () => {
    const h = await setup();
    await h.create();
    await h.call('get_user', { id: '1' });
    let before = h.queries();
    await h.call('get_user', { id: '1' });
    const read = h.queries() - before;
    before = h.queries();
    const held = payload(await h.call('create_item', { body: {} }));
    const hold = h.queries() - before;
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    before = h.queries();
    const approved = await h.call('create_item', { body: {} }, { approvalId: held.approvalId });
    const write = h.queries() - before;
    expect(approved.structuredContent?.status).toBe(201);
    for (const used of [read, hold, write]) {
      expect(used).toBeGreaterThan(0);
      expect(used).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
    }
    // Pinned so a change that adds queries to the REST path is seen (the recheck costs the write a
    // few; every outcome writes a history row, and a sent call reads the payload opt-in).
    expect({ read, hold, write }).toMatchInlineSnapshot(`
      {
        "hold": 15,
        "read": 14,
        "write": 19,
      }
    `);
  });
});
