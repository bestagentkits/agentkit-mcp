import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CREDENTIAL_REQUEST_TTL_SECONDS,
  cleanReason,
  MAX_PENDING_CREDENTIAL_REQUESTS_PER_CLIENT,
} from '../../src/apivault/credential-requests.js';
import { routeInputWithReference } from '../../src/modules/gateway/api-credential-requests.js';
import { RESOURCE, rpc } from '../helpers.js';
import { ALT_REST_HOST, REST_BASE_URL } from '../upstream/fake-rest.js';
import { type DeviceHarness, deviceEnv, setupDevice } from './device-harness.js';
import { auditRows, createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * Credential requests (ADR 0048): an agent asks for a collection environment's credential with
 * `api_credential_request`, the owner answers on the console page through the management API, and
 * the secret never passes through the agent, the request row, the audit or any answer.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:manage';
const ON = { API_VAULT_ENABLED: 'true', CONSOLE_ENABLED: 'true' };
const SECRET = 'sk-live-credential-request-canary-7f3a';

async function setup(env: Record<string, string> = ON) {
  const h = await createGatewayHarness(env, { resolver: async () => ['93.184.216.34'] });
  const console = await h.token(MANAGE, 'user-1', 'console');
  const agentToken = await h.token(AGENT, 'user-1', 'agent-7');
  const agent = await h.mcp(agentToken);
  const created = await h.api('POST', '/connections', console, {
    kind: 'rest',
    name: 'billing',
    environment: { name: 'prod', baseUrl: REST_BASE_URL },
    credential: { type: 'none' },
    operations: [{ name: 'list_items', method: 'GET', path: '/items', risk: 'read' }],
  });
  expect(created.status).toBe(201);
  const connectionId = created.json.connection.id as string;
  const results: string[] = [];
  const ask = async (args: Record<string, unknown>, as = agent) => {
    const result = await as.callTool({ name: 'api_credential_request', arguments: args });
    results.push(JSON.stringify(result));
    return { isError: result.isError === true, body: payload(result) };
  };
  return { h, console, agentToken, agent, connectionId, ask, results };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('api_credential_request', () => {
  it('is offered to management tokens only with API_VAULT_ENABLED, never to an invoke-only token', async () => {
    const { h, agent } = await setup();
    const names = async (client: typeof agent) => (await client.listTools()).tools.map((tool) => tool.name);
    expect(await names(agent)).toContain('api_credential_request');
    expect(await names(await h.mcp(await h.token(`${MANAGE} mcp:invoke`)))).toContain('api_credential_request');
    const invoker = await h.mcp(await h.token('mcp:discover mcp:invoke'));
    const described = await invoker.callTool({ name: 'mcp_get_tool', arguments: { tool: 'api_credential_request' } });
    expect(payload(described).error.code).toBe('tool_not_found');
    const off = await createGatewayHarness({});
    expect(await names(await off.mcp(await off.token(AGENT)))).not.toContain('api_credential_request');
    // Its link opens a console page, so it is not offered where the console is not served.
    const noConsole = await createGatewayHarness({ API_VAULT_ENABLED: 'true' });
    expect(await names(await noConsole.mcp(await noConsole.token(AGENT)))).not.toContain('api_credential_request');
  });

  it('records a request, answers the console page, and the owner seals the credential there', async () => {
    const { h, console, ask, connectionId, results } = await setup();
    const asked = await ask({
      action: 'request',
      collection: 'billing',
      credentialType: 'api_key',
      header: 'X-API-Key',
      reason: 'The list_items call answered 401.\nPlease add the key.',
    });
    expect(asked.isError).toBe(false);
    const request = asked.body.request as Payload;
    expect(request).toMatchObject({
      status: 'pending',
      collection: { id: connectionId, name: 'billing' },
      environment: { name: 'prod', baseUrl: REST_BASE_URL, hasCredential: false },
      runtime: 'cloud',
      credentialType: 'api_key',
      header: 'X-API-Key',
      reason: 'The list_items call answered 401. Please add the key.',
      requestedBy: 'agent-7',
    });
    expect(request.url).toBe(`https://gw.test/console/api-vault/credential-requests/${request.id}`);
    expect(asked.body.next).toContain(request.url);
    expect((await auditRows(h, 'gateway.api_vault.credential_request.create')).at(-1)).toMatchObject({
      outcome: 'success',
      target: connectionId,
    });

    const read = await h.api('GET', `/api-credential-requests/${request.id}`, console);
    expect(read.status).toBe(200);
    expect(read.json.request).toMatchObject({ id: request.id, status: 'pending' });

    const fulfilled = await h.api('POST', `/api-credential-requests/${request.id}/fulfill`, console, {
      credential: { type: 'api_key', headers: { 'X-API-Key': SECRET } },
    });
    expect(fulfilled.status).toBe(200);
    expect(fulfilled.json.request).toMatchObject({
      status: 'fulfilled',
      fulfillment: 'sealed',
      url: null,
      environment: { hasCredential: true },
    });
    expect((await auditRows(h, 'gateway.api_vault.environment.credential.set')).at(-1)?.outcome).toBe('success');
    expect((await auditRows(h, 'gateway.api_vault.credential_request.fulfill')).at(-1)?.outcome).toBe('success');

    const status = await ask({ action: 'status', requestId: request.id });
    expect(status.body.request).toMatchObject({ status: 'fulfilled', environment: { hasCredential: true } });
    expect(status.body.next).toContain('mcp_call_tool');

    // Single use: a second answer is refused, and nothing else changes.
    const again = await h.api('POST', `/api-credential-requests/${request.id}/decline`, console);
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('request_closed');

    // The secret is in no answer, no tool result, no audit row and no request row.
    const audit = JSON.stringify((await h.db.prepare('SELECT detail FROM audit_events').all()).results);
    const rows = JSON.stringify((await h.db.prepare('SELECT * FROM api_credential_requests').all()).results);
    for (const text of [...h.bodies, ...results, audit, rows]) expect(text).not.toContain(SECRET);
  });

  it('takes no secret through MCP: the tool has no credential argument and refuses unknown ones', async () => {
    const { agent, h } = await setup();
    const refused = await agent.callTool({
      name: 'api_credential_request',
      arguments: { action: 'request', collection: 'billing', credential: { token: SECRET } },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).not.toContain(SECRET);
    expect((await h.db.prepare('SELECT COUNT(*) AS n FROM api_credential_requests').first<{ n: number }>())?.n).toBe(0);
  });

  it('refuses the requesting client and any non-person, and lets the owner decline', async () => {
    const { h, ask, console } = await setup();
    const asked = await ask({ action: 'request', collection: 'billing', environment: 'prod' });
    const id = asked.body.request.id as string;
    // The agent's own client, even with a management token, cannot answer its own request.
    const ownClient = await h.token(MANAGE, 'user-1', 'agent-7');
    const self = await h.api('POST', `/api-credential-requests/${id}/fulfill`, ownClient, {
      credential: { type: 'bearer', token: SECRET },
    });
    expect(self.status).toBe(403);
    expect(self.json.error).toBe('separation_of_duties');
    // An agent acting for the person is not the person.
    const delegated = await h.issuer.sign({
      sub: 'user-1',
      client_id: 'other-agent',
      scope: MANAGE,
      act: { sub: 'bot' },
    });
    const acted = await h.api('POST', `/api-credential-requests/${id}/decline`, delegated);
    expect(acted.status).toBe(403);
    expect(acted.json.error).toBe('person_only');
    // Another owner never sees it.
    const stranger = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', `/api-credential-requests/${id}`, stranger)).status).toBe(404);
    // A token that can also invoke is refused every change by the management gate.
    const invoker = await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'console-2');
    expect((await h.api('POST', `/api-credential-requests/${id}/decline`, invoker)).json.error).toBe(
      'separation_of_duties',
    );

    const declined = await h.api('POST', `/api-credential-requests/${id}/decline`, console);
    expect(declined.status).toBe(200);
    expect(declined.json.request).toMatchObject({ status: 'declined', url: null });
    expect((await ask({ action: 'status', requestId: id })).body.request.status).toBe('declined');
  });

  it('leaves the request open when the credential route refuses, and needs exactly one answer', async () => {
    const { h, ask, console } = await setup();
    const id = (await ask({ action: 'request', collection: 'billing' })).body.request.id as string;
    const both = await h.api('POST', `/api-credential-requests/${id}/fulfill`, console, {
      credential: { type: 'bearer', token: SECRET },
      vaultReference: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } },
    });
    expect(both.status).toBe(400);
    const bad = await h.api('POST', `/api-credential-requests/${id}/fulfill`, console, {
      credential: { type: 'bearer' },
    });
    expect(bad.status).toBe(400);
    expect((await h.api('GET', `/api-credential-requests/${id}`, console)).json.request.status).toBe('pending');
    // A vault reference needs a device route.
    const cloud = await h.api('POST', `/api-credential-requests/${id}/fulfill`, console, {
      vaultReference: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } },
    });
    expect(cloud.status).toBe(409);
    expect(cloud.json.error).toBe('not_device_route');
  });

  it('claims the request while the credential is written, so a decline cannot close it under the write', async () => {
    const { h, ask, console } = await setup();
    const id = (await ask({ action: 'request', collection: 'billing' })).body.request.id as string;
    // Hold the request as an answer in flight would.
    await h.db.prepare("UPDATE api_credential_requests SET status = 'fulfilling' WHERE id = ?").bind(id).run();
    expect((await h.api('GET', `/api-credential-requests/${id}`, console)).json.request.status).toBe('pending');
    const declined = await h.api('POST', `/api-credential-requests/${id}/decline`, console);
    expect(declined.status).toBe(409);
    const second = await h.api('POST', `/api-credential-requests/${id}/fulfill`, console, {
      credential: { type: 'bearer', token: SECRET },
    });
    expect(second.status).toBe(409);
    expect(second.json.error).toBe('request_closed');
  });

  it('gives the request back when the credential route refuses', async () => {
    const { h, ask, console } = await setup();
    const id = (await ask({ action: 'request', collection: 'billing' })).body.request.id as string;
    const bad = await h.api('POST', `/api-credential-requests/${id}/fulfill`, console, {
      credential: { type: 'bearer', token: 'has space' },
    });
    expect(bad.status).toBe(400);
    const row = await h.db
      .prepare('SELECT status FROM api_credential_requests WHERE id = ?')
      .bind(id)
      .first<{ status: string }>();
    expect(row?.status).toBe('pending');
  });

  it('expires, and caps the open requests of one client', async () => {
    const { h, ask, console } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < MAX_PENDING_CREDENTIAL_REQUESTS_PER_CLIENT; i++) {
      const asked = await ask({ action: 'request', collection: 'billing' });
      expect(asked.isError).toBe(false);
      ids.push(asked.body.request.id as string);
    }
    const capped = await ask({ action: 'request', collection: 'billing' });
    expect(capped.isError).toBe(true);
    expect(capped.body.error.code).toBe('too_many_requests_open');

    // Age the first request past its lifetime.
    await h.db
      .prepare(
        'UPDATE api_credential_requests SET created_at = created_at - ?, expires_at = expires_at - ? WHERE id = ?',
      )
      .bind(CREDENTIAL_REQUEST_TTL_SECONDS * 1000 + 1000, CREDENTIAL_REQUEST_TTL_SECONDS * 1000 + 1000, ids[0] ?? '')
      .run();
    const expired = await h.api('POST', `/api-credential-requests/${ids[0]}/fulfill`, console, {
      credential: { type: 'bearer', token: SECRET },
    });
    expect(expired.status).toBe(409);
    expect(expired.json.error).toBe('request_expired');
    expect((await ask({ action: 'status', requestId: ids[0] })).body.request).toMatchObject({
      status: 'expired',
      url: null,
    });
    // Expired requests no longer count against the cap.
    expect((await ask({ action: 'request', collection: 'billing' })).isError).toBe(false);
  });

  it('refuses an unknown collection or environment and a header without api_key', async () => {
    const { ask } = await setup();
    expect((await ask({ action: 'request', collection: 'nope' })).body.error.code).toBe('not_found');
    expect((await ask({ action: 'request', collection: 'billing', environment: 'staging' })).body.error.code).toBe(
      'environment_not_found',
    );
    expect(
      (await ask({ action: 'request', collection: 'billing', credentialType: 'bearer', header: 'X-Key' })).body.error
        .code,
    ).toBe('invalid_request');
    expect((await ask({ action: 'status', requestId: 'cr_missing' })).body.error.code).toBe('not_found');
  });
});

/** One `tools/call` on the 2026-07-28 wire, declaring URL elicitation unless told otherwise. */
async function modernCall(
  h: Awaited<ReturnType<typeof createGatewayHarness>>,
  token: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown> = { elicitation: { url: {} } },
): Promise<Payload> {
  const request = rpc('tools/call', {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    },
  });
  const res = await h.fetchApp(RESOURCE, {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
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
}

describe('api_credential_request with URL elicitation', () => {
  it('sends the person to the page in-band and answers the retry once the request is answered', async () => {
    const { h, agentToken, console } = await setup();
    const params = { name: 'api_credential_request', arguments: { action: 'request', collection: 'billing' } };
    const first = await modernCall(h, agentToken, params);
    expect(first.result.resultType).toBe('input_required');
    const url = first.result.inputRequests.credential.params.url as string;
    expect(url).toMatch(/^https:\/\/gw\.test\/console\/api-vault\/credential-requests\/cr_/);
    const id = url.split('/').at(-1) as string;
    const requestState = first.result.requestState as string;

    const waiting = await modernCall(h, agentToken, {
      ...params,
      requestState,
      inputResponses: { credential: { action: 'accept' } },
    });
    expect(waiting.result.resultType).toBe('input_required');

    const fulfilled = await h.api('POST', `/api-credential-requests/${id}/fulfill`, console, {
      credential: { type: 'bearer', token: SECRET },
    });
    expect(fulfilled.status).toBe(200);
    const done = await modernCall(h, agentToken, {
      ...params,
      requestState,
      inputResponses: { credential: { action: 'accept' } },
    });
    expect(payload(done.result).request).toMatchObject({ id, status: 'fulfilled', url: null });
    expect(JSON.stringify(done)).not.toContain(SECRET);

    const tampered = await modernCall(h, agentToken, { ...params, requestState: btoa('{"not":"sealed"}') });
    expect(payload(tampered.result).error).toMatchObject({ code: 'invalid_request', field: 'requestState' });

    // Without URL elicitation the link comes back as data for a browser.
    const plain = await modernCall(h, agentToken, params, {});
    expect(payload(plain.result).request.url).toMatch(/\/console\/api-vault\/credential-requests\/cr_/);
  });
});

describe('credential requests on a device route', () => {
  let d: DeviceHarness | undefined;
  afterEach(() => {
    d?.restoreTiming();
    d = undefined;
  });

  it('sets an AK Vault reference through the route, keeping the rest of the route', async () => {
    d = await setupDevice({ vars: deviceEnv({ CONSOLE_ENABLED: 'true' }) });
    const device = await d.enrollDevice();
    expect((await d.personalRoute(device.id)).status).toBe(200);
    const manager = await d.mcp(await d.token(MANAGE, 'user-1', 'agent-8'));
    const asked = await manager.callTool({
      name: 'api_credential_request',
      arguments: { action: 'request', collection: 'billing', credentialType: 'bearer' },
    });
    const request = payload(asked).request as Payload;
    expect(request).toMatchObject({ runtime: 'device', environment: { hasCredential: true } });
    // A typed secret would be uploaded and never used on a device route.
    const typed = await d.api('POST', `/api-credential-requests/${request.id}/fulfill`, d.manager, {
      credential: { type: 'bearer', token: SECRET },
    });
    expect(typed.status).toBe(409);
    expect(typed.json.error).toBe('device_route');
    const fulfilled = await d.api('POST', `/api-credential-requests/${request.id}/fulfill`, d.manager, {
      vaultReference: { secretRef: 'akvault://billing/rotated', credential: { type: 'bearer' } },
    });
    expect(fulfilled.status).toBe(200);
    expect(fulfilled.json.request).toMatchObject({ status: 'fulfilled', fulfillment: 'vault_reference' });
    const route = (await d.api('GET', `/connections/${d.connectionId}/route`, d.manager)).json.route;
    expect(route).toMatchObject({ runtime: 'device', deviceId: device.id, secretScope: 'personal' });
    expect(Object.values(route.environments)).toEqual([
      {
        secretRef: 'akvault://billing/rotated',
        placement: { in: 'header', name: 'Authorization', scheme: 'bearer' },
        origin: new URL(REST_BASE_URL).origin,
      },
    ]);
  });

  it('refuses a reference for a host an environment of the route has left, also while it is being answered', async () => {
    d = await setupDevice({ vars: deviceEnv({ CONSOLE_ENABLED: 'true' }) });
    const h = d;
    const device = await h.enrollDevice();
    expect((await h.personalRoute(device.id)).status).toBe(200);
    const agent = await h.mcp(await h.token(MANAGE, 'user-1', 'agent-8'));
    const asked = await agent.callTool({
      name: 'api_credential_request',
      arguments: { action: 'request', collection: 'billing', credentialType: 'bearer' },
    });
    const request = payload(asked).request as Payload & { id: string };
    const answer = () =>
      h.api('POST', `/api-credential-requests/${request.id}/fulfill`, h.manager, {
        vaultReference: { secretRef: 'akvault://billing/rotated', credential: { type: 'bearer' } },
        baseUrl: REST_BASE_URL,
      });
    const move = (baseUrl: string) =>
      h.db.prepare('UPDATE api_environments SET base_url = ? WHERE connection_id = ?').bind(baseUrl, h.connectionId);
    const stale = { status: 409, json: { error: 'version_stale' } };
    await move(`https://${ALT_REST_HOST}/v1`).run();
    expect(await answer()).toMatchObject(stale);
    await move(REST_BASE_URL).run();
    // Moved between the check and the write: the route compares again on the environments it stores.
    const prepare = h.db.prepare.bind(h.db);
    let moved = false;
    const spy = vi.spyOn(h.db, 'prepare').mockImplementation((sql) => {
      if (!moved && sql.includes("SET status = 'fulfilling'")) {
        moved = true;
        void move(`https://${ALT_REST_HOST}/v1`).run();
      }
      return prepare(sql);
    });
    expect(await answer()).toMatchObject(stale);
    expect(moved).toBe(true);
    spy.mockRestore();
    const route = (await h.api('GET', `/connections/${h.connectionId}/route`, h.manager)).json.route;
    expect(JSON.stringify(route)).not.toContain('billing/rotated');
    // The request is open again: the person checks the host and answers.
    await move(REST_BASE_URL).run();
    expect((await answer()).status).toBe(200);
  });
});

describe('credential request helpers', () => {
  it('refuses to rebuild another environment whose stored placement no longer fits it', () => {
    const stale = routeInputWithReference(
      {
        runtime: 'device',
        deviceId: 'dev-1',
        secretScope: 'personal',
        workspaceId: null,
        vaultId: null,
        updatedAt: 0,
        environments: {
          e1: { secretRef: 'akvault://a', placement: { in: 'query', name: 'old_key' }, origin: 'https://a.example' },
        },
      },
      [
        { id: 'e1', name: 'prod', baseUrl: 'https://a.example/v1', credentialQuery: 'new_key' },
        { id: 'e2', name: 'dev', baseUrl: 'https://a.example/v1', credentialQuery: null },
      ],
      'e2',
      { secretRef: 'akvault://d', credential: { type: 'bearer' } },
    );
    expect(stale).toEqual({ stale: ['prod'] });
  });

  it('refuses to rebuild another environment that went to another host', () => {
    const stale = routeInputWithReference(
      {
        runtime: 'device',
        deviceId: 'dev-1',
        secretScope: 'personal',
        workspaceId: null,
        vaultId: null,
        updatedAt: 0,
        environments: {
          e1: {
            secretRef: 'akvault://a',
            placement: { in: 'header', name: 'X-Key', scheme: 'raw' },
            origin: 'https://a.example',
          },
        },
      },
      [
        { id: 'e1', name: 'prod', baseUrl: 'https://b.example/v1', credentialQuery: null },
        { id: 'e2', name: 'dev', baseUrl: 'https://a.example/v1', credentialQuery: null },
      ],
      'e2',
      { secretRef: 'akvault://d', credential: { type: 'bearer' } },
    );
    expect(stale).toEqual({ stale: ['prod'] });
  });

  it('cleans the reason the owner reads', () => {
    expect(cleanReason(undefined)).toBeNull();
    expect(cleanReason('  \n\t ')).toBeNull();
    expect(cleanReason('a\u202Eb\nc')).toBe('a b c');
    expect(cleanReason('x'.repeat(500))).toHaveLength(280);
  });

  it('rebuilds the route input with one environment replaced and the others as they were', () => {
    const input = routeInputWithReference(
      {
        runtime: 'device',
        deviceId: 'dev-1',
        secretScope: 'organization',
        workspaceId: 'ws-1',
        vaultId: 'vault-0123456789abcdef',
        updatedAt: 0,
        environments: {
          e1: {
            secretRef: 'akvault://a',
            placement: { in: 'header', name: 'X-Key', scheme: 'raw' },
            origin: 'https://a.example',
          },
          e2: { secretRef: 'akvault://b', placement: { in: 'query', name: 'key' }, origin: 'https://a.example' },
          e3: { secretRef: null, placement: { in: 'none' } },
          gone: {
            secretRef: 'akvault://c',
            placement: { in: 'header', name: 'Authorization', scheme: 'basic' },
            origin: 'https://a.example',
          },
        },
      },
      [
        { id: 'e1', name: 'prod', baseUrl: 'https://a.example/v1', credentialQuery: null },
        { id: 'e2', name: 'staging', baseUrl: 'https://a.example/v1', credentialQuery: 'key' },
        { id: 'e3', name: 'open', baseUrl: 'https://a.example/v1', credentialQuery: null },
        { id: 'e4', name: 'dev', baseUrl: 'https://a.example/v1', credentialQuery: null },
      ],
      'e4',
      { secretRef: 'akvault://d', credential: { type: 'basic' } },
      'https://shown.example/v1',
    );
    expect(input).toEqual({
      runtime: 'device',
      deviceId: 'dev-1',
      secretScope: 'organization',
      workspaceId: 'ws-1',
      vaultId: 'vault-0123456789abcdef',
      environments: {
        prod: {
          secretRef: 'akvault://a',
          credential: { type: 'api_key', header: 'X-Key' },
          baseUrl: 'https://a.example/v1',
        },
        staging: { secretRef: 'akvault://b', credential: { type: 'api_key' }, baseUrl: 'https://a.example/v1' },
        open: { credential: { type: 'none' }, baseUrl: 'https://a.example/v1' },
        dev: { secretRef: 'akvault://d', credential: { type: 'basic' }, baseUrl: 'https://shown.example/v1' },
      },
    });
  });
});
