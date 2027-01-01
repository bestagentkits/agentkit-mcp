import { describe, expect, it, vi } from 'vitest';
import { sshModule } from '../../src/modules/ssh/index.js';
import { UPSTREAM_URL } from '../upstream/fake-upstream.js';
import { createGatewayHarness, KEYRING, type Payload, payload, stubResolver } from './gateway-harness.js';

const ON = { CONSOLE_ENABLED: 'true', CONSOLE_OAUTH_CLIENT_ID: 'console', DATA_ENCRYPTION_KEYS: KEYRING };
const AGENT = 'mcp:discover mcp:invoke';
/** Built at runtime, so no key-shaped literal is committed. */
const KEY = ['sk', 'live', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('_');

async function setup(
  env: Record<string, string> = ON,
  extraModules = [] as (typeof sshModule)[],
  resolver = stubResolver,
) {
  const h = await createGatewayHarness(env, { resolver }, { extraModules });
  const manager = await h.token('mcp:manage', 'user-1', 'console');
  expect((await h.addConnection(manager)).status).toBe(201);
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  const add = async (args: Record<string, unknown>) => {
    const result = await agent.callTool({ name: 'mcp_add_server', arguments: args });
    // A refusal of the input schema is plain text; the tool's own answers are structured.
    const isError = result.isError === true;
    const body = result.structuredContent || !isError ? payload(result) : {};
    return { ...body, isError, text: JSON.stringify(result) } as Payload;
  };
  return { ...h, manager, agent, add };
}

describe('mcp_add_server', () => {
  it('is listed only where the console is served', async () => {
    const on = await setup();
    expect((await on.agent.listTools()).tools.map((tool) => tool.name)).toContain('mcp_add_server');
    const off = await setup({});
    expect((await off.agent.listTools()).tools.map((tool) => tool.name)).not.toContain('mcp_add_server');
  });

  it('answers a console link for a new server and stores nothing', async () => {
    const h = await setup();
    const answer = await h.add({ url: 'https://mcp.linear.app/sse' });
    expect(answer).toMatchObject({
      status: 'confirm_in_console',
      type: 'server',
      name: 'linear',
      setupUrl: 'https://gw.test/console/connections/new?url=https%3A%2F%2Fmcp.linear.app%2Fsse&name=linear',
    });
    expect(answer.next).toContain('mcp_list_servers');
    expect((await h.add({ url: 'https://tools.example.com/mcp', name: 'Đội Bán Hàng' })).name).toBe('doi-ban-hang');
    expect((await h.add({ url: 'https://tools.example.com/mcp', name: 'upstream' })).name).toBe('upstream-2');
    const query = 'https://tools.example.com/mcp?features=database,docs&read_only=true';
    expect((await h.add({ url: query })).status).toBe('confirm_in_console');
    expect((await h.api('GET', '/connections', h.manager)).json.items).toHaveLength(1);
  });

  it('reports a server that is already connected', async () => {
    const h = await setup();
    const answer = await h.add({ url: `${UPSTREAM_URL}/` });
    expect(answer).toMatchObject({ status: 'already_connected', name: 'upstream', state: 'connected' });
    expect(answer.setupUrl).toBeUndefined();
  });

  it('refuses a URL that is unsafe or carries a secret, without repeating it', async () => {
    const h = await setup();
    const refused: [string, string][] = [
      [`https://user:${KEY}@tools.example.com/mcp`, 'invalid_url'],
      [`https://tools.example.com/mcp?api_key=${KEY}`, 'invalid_url'],
      [`https://tools.example.com/mcp?q=${KEY}`, 'invalid_url'],
      [`https://tools.example.com/${KEY}/sse`, 'invalid_url'],
      [`https://tools.example.com/mcp#${KEY}`, 'invalid_url'],
      ['not a url', 'invalid_url'],
      ['http://tools.example.com/mcp', 'insecure_scheme'],
      ['https://10.0.0.8/mcp', 'blocked_destination'],
    ];
    for (const [url, code] of refused) {
      const answer = await h.add({ url });
      expect(answer.isError, url).toBe(true);
      expect(answer.text, url).toContain(code);
      expect(answer.text, url).not.toContain(KEY);
    }
    expect((await h.add({})).isError).toBe(true);
    const named = await h.add({ url: 'https://tools.example.com/mcp', name: `token ${KEY}` });
    expect(named.text).toContain('invalid_name');
    expect(named.text).not.toContain(KEY);
  });

  it('refuses a credential-named query parameter even when its value does not look like a key', async () => {
    const h = await setup();
    const plain = ['open', 'sesame'].join('-');
    for (const param of ['password', 'api_key', 'token']) {
      const answer = await h.add({ url: `https://tools.example.com/mcp?${param}=${plain}` });
      expect(answer.isError, param).toBe(true);
      expect(answer.text, param).toContain('invalid_url');
      expect(answer.text, param).not.toContain(plain);
    }
  });

  it('does not report a connection the exposure profile hides', async () => {
    const h = await setup();
    // The first profile becomes the default, and this one shows no connection.
    expect((await h.api('POST', '/profiles', h.manager, { name: 'narrow', connections: [] })).status).toBe(201);
    const answer = await h.add({ url: UPSTREAM_URL });
    expect(answer).toMatchObject({ status: 'confirm_in_console', type: 'server' });
    expect(answer.state).toBeUndefined();
  });

  it('takes an address without a scheme as https, as the console form does', async () => {
    const h = await setup();
    expect(await h.add({ url: 'mcp.example.test/mcp' })).toMatchObject({
      status: 'confirm_in_console',
      setupUrl: 'https://gw.test/console/connections/new?url=https%3A%2F%2Fmcp.example.test%2Fmcp&name=example',
    });
    expect((await h.add({ url: '10.0.0.8:8443/mcp' })).text).toContain('blocked_destination');
  });

  it('never resolves a name the agent sends: the console add checks DNS', async () => {
    const resolver = vi.fn(stubResolver);
    const h = await setup(ON, [], resolver);
    resolver.mockClear();
    // `rebind.test` resolves to a private address in this harness; a lookup would refuse it here.
    expect((await h.add({ url: 'https://rebind.test/mcp' })).status).toBe('confirm_in_console');
    expect(resolver).not.toHaveBeenCalled();
    expect((await h.addConnection(h.manager, 'rebind', 'https://rebind.test/mcp')).status).toBe(400);
    expect(resolver).toHaveBeenCalledWith('rebind.test');
  });

  it('links a database by engine and name only', async () => {
    const h = await setup();
    expect(await h.add({ engine: 'postgres', name: 'shop' })).toMatchObject({
      status: 'confirm_in_console',
      type: 'database',
      setupUrl: 'https://gw.test/console/databases/new?engine=postgres&name=shop',
    });
    expect((await h.add({ type: 'database' })).setupUrl).toBe('https://gw.test/console/databases/new');
    const dsn = ['postgres://admin', `${KEY}@db.example.com/shop`].join(':');
    for (const args of [
      { engine: 'postgres', url: dsn },
      { engine: 'postgres', name: dsn },
    ]) {
      const answer = await h.add(args);
      expect(answer.isError).toBe(true);
      expect(answer.text).not.toContain(KEY);
    }
    // No argument chooses a trust setting, a write right or a pre-approval (ADR 0088).
    for (const extra of [{ password: KEY }, { trustAnnotations: true }, { write: true }, { preapprove: true }]) {
      expect((await h.add({ engine: 'postgres', ...extra })).isError).toBe(true);
    }
  });

  it('links the SSH page where the ssh module is on, and says so where it is not', async () => {
    const off = await setup();
    expect((await off.add({ type: 'ssh' })).text).toContain('unavailable');
    const on = await setup({ ...ON, MODULES: 'gateway,ssh' }, [sshModule]);
    const answer = await on.add({ type: 'ssh', name: 'web-1' });
    expect(answer).toMatchObject({ type: 'ssh', setupUrl: 'https://gw.test/console/ssh?name=web-1' });
    expect(answer.next).toContain('ssh_list_targets');
  });
});
