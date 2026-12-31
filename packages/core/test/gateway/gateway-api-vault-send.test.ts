import { afterEach, describe, expect, it, vi } from 'vitest';
import { CANARY, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { auditRows, createGatewayHarness, type Payload } from './gateway-harness.js';

const OPERATIONS = [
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
  { name: 'echo_secret', method: 'GET', path: '/echo', risk: 'read' },
];

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const rest = createFakeRest();
  const h = await createGatewayHarness(
    { API_VAULT_ENABLED: 'true', CONSOLE_ENABLED: 'true', CONSOLE_OAUTH_CLIENT_ID: 'console' },
    { resolver: async () => ['93.184.216.34'] },
    { intercept: rest.handle },
  );
  const console_ = await h.token('mcp:manage', 'user-1', 'console');
  const other = await h.token('mcp:manage', 'user-1', 'script');
  const created = await h.api('POST', '/connections', console_, {
    kind: 'rest',
    name: 'billing',
    environment: { baseUrl: REST_BASE_URL },
    credential: { type: 'bearer', token: CANARY },
    operations: OPERATIONS,
  });
  expect(created.status).toBe(201);
  const id = created.json.connection.id as string;
  const items = (await h.api('GET', `/connections/${id}/tools?limit=100`, console_)).json.items as Payload[];
  for (const item of items.filter((entry) => entry.state === 'quarantined')) {
    const approved = await h.api('PATCH', `/connections/${id}/tools/${item.name}`, console_, {
      approve: true,
      fingerprint: item.fingerprint,
    });
    expect(approved.status).toBe(200);
  }
  const send = (name: string, args: Record<string, unknown> = {}, token = console_) =>
    h.api('POST', `/connections/${id}/operations/${name}/send`, token, { arguments: args });
  return { h, rest, id, console_, other, send };
}

describe('sending an operation from the console', () => {
  it('sends a read and answers with its status, headers and body', async () => {
    const { send, rest } = await setup();
    const answer = await send('get_user', { id: '7' });
    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({ ok: true, result: { status: 200 } });
    expect(Object.keys(answer.json.result.headers)).toContain('content-type');
    expect(rest.count()).toBe(1);
  });

  it('sends a write at once: the owner pressing Send is the approval, and it is audited', async () => {
    const { h, send, rest } = await setup();
    const answer = await send('create_item', { body: { label: 'one' } });
    expect(answer.json.ok).toBe(true);
    expect(rest.count()).toBe(1);
    const rows = await auditRows(h, 'gateway.tool.invoke');
    expect(JSON.stringify(rows)).toContain('person');
  });

  it('refuses any client but the console, sending nothing', async () => {
    const { send, rest, other } = await setup();
    const answer = await send('get_user', { id: '7' }, other);
    expect(answer.status).toBe(403);
    expect(answer.json.error).toBe('person_only');
    expect(rest.count()).toBe(0);
  });

  it('keeps the credential out of the answer and refuses an operation that is off', async () => {
    const { h, send, rest, id, console_ } = await setup();
    const echoed = await send('echo_secret');
    expect(JSON.stringify(echoed.json)).not.toContain(CANARY);
    await h.api('PATCH', `/connections/${id}/tools/get_user`, console_, { enabled: false });
    const sends = rest.count();
    const answer = await send('get_user', { id: '7' });
    expect(answer.json.ok).toBe(false);
    expect(rest.count()).toBe(sends);
  });

  it('refuses after a stop, sending nothing', async () => {
    const { h, send, rest, console_ } = await setup();
    const stopped = await h.api('POST', '/permissions/stop', console_, {});
    expect(stopped.status).toBeLessThan(300);
    const answer = await send('create_item', { body: { label: 'one' } });
    expect(answer.json.ok).toBe(false);
    expect(rest.count()).toBe(0);
  });
});
