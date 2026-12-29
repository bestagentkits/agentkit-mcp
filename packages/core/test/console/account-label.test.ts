import { describe, expect, it } from 'vitest';
import { consoleCookieName, consoleLoginCookieName } from '../../src/console/session.js';
import {
  ACCOUNT_AUDIENCE,
  CLIENT_ID,
  CLIENT_SECRET,
  createFakeAccountApi,
  TOKEN_ENDPOINT,
} from '../first-party-api/fake-account-api.js';
import { createGatewayHarness } from '../gateway/gateway-harness.js';
import { ISSUER, RESOURCE } from '../helpers.js';

const SUBJECT = '00000000-0000-4000-8000-000000000001';
const EMAIL = 'owner@example.test';

function cookie(response: Response, name: string) {
  const line = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  expect(line).toBeDefined();
  return line?.split(';')[0] ?? '';
}

/** Run a full console sign-in with a signed user token and the shared first-party exchange fixture. */
async function login({
  name,
  id = SUBJECT,
  scope = 'mcp:manage account:read',
  refused = false,
}: {
  name?: string | null;
  id?: string;
  scope?: string;
  refused?: boolean;
} = {}) {
  const account = createFakeAccountApi();
  account.state.nextApiResponse = () => Response.json({ account: { id, name, email: EMAIL } });
  let token: string;
  const consoleFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === `${ISSUER}/.well-known/oauth-authorization-server`) {
      const metadata = await account.fetch(request);
      return Response.json({ ...(await metadata.json()), authorization_endpoint: `${ISSUER}/oauth/authorize` });
    }
    if (
      request.url === TOKEN_ENDPOINT &&
      (await request.clone().formData()).get('grant_type') === 'authorization_code'
    ) {
      return Response.json({ access_token: token, token_type: 'Bearer' });
    }
    return account.fetch(request);
  };
  const h = await createGatewayHarness(
    {
      CONSOLE_ENABLED: 'true',
      CONSOLE_OAUTH_CLIENT_ID: 'console-client',
      AGENTKIT_MCP_GATEWAY_CLIENT_ID: refused ? 'unregistered-client' : CLIENT_ID,
      AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: CLIENT_SECRET,
      ACCOUNT_API_AUDIENCE: ACCOUNT_AUDIENCE,
    },
    {},
    { consoleFetch },
  );
  token = await h.token(scope, SUBJECT, 'console-client');
  const get = (path: string, headers: Record<string, string> = {}) =>
    h.fetchApp(new URL(path, RESOURCE), { headers: { host: 'gw.test', 'sec-fetch-site': 'same-origin', ...headers } });
  const start = await get('/console/login');
  const query = new URL(start.headers.get('location') ?? '').searchParams;
  expect(query.get('scope')?.split(' ')).toContain('account:read');
  const callback = await get(`/console/callback?code=${crypto.randomUUID()}&state=${query.get('state')}`, {
    cookie: cookie(start, consoleLoginCookieName(RESOURCE)),
    'sec-fetch-site': 'cross-site',
  });
  expect(callback.headers.get('location')).toBe('/console');
  const response = await get('/console/session', { cookie: cookie(callback, consoleCookieName(RESOURCE)) });
  expect(response.status).toBe(200);
  const { session } = (await response.json()) as {
    session: { subject: string; accountLabel?: string; scopes: string[] };
  };
  expect(session.subject).toBe(SUBJECT);
  expect(JSON.stringify(session)).not.toContain(token);
  for (const delegated of account.grants.keys()) expect(JSON.stringify(session)).not.toContain(delegated);
  return { session, state: account.state };
}

describe('console OAuth account label', () => {
  it('displays the verified account name with only account:read delegated', async () => {
    const { session, state } = await login({ name: '  Nguyễn An  ' });
    expect(session.accountLabel).toBe('Nguyễn An');
    expect(session.scopes).toContain('account:read');
    expect(JSON.stringify(session)).not.toContain(EMAIL);
    expect(state.exchanges).toMatchObject([{ form: { resource: ACCOUNT_AUDIENCE, scope: 'account:read' } }]);
    expect(state.apiRequests).toMatchObject([{ method: 'GET', api: 'account', path: '' }]);
  });

  it.each([null, '  ', SUBJECT, 'unsafe\u202ename'])(
    'uses the email when the name is unavailable or unsafe (%s)',
    async (name) => {
      const { session } = await login({ name });
      expect(session.accountLabel).toBe(EMAIL);
    },
  );

  it('keeps both fields out of the session when another subject is returned', async () => {
    const { session, state } = await login({ id: crypto.randomUUID(), name: 'Someone Else' });
    expect(state.counts.api).toBe(1);
    expect(session).not.toHaveProperty('accountLabel');
    expect(JSON.stringify(session)).not.toContain(EMAIL);
  });

  it('allows sign-in without a label when the issuer refuses token exchange', async () => {
    const { session, state } = await login({ refused: true });
    expect(state.counts).toMatchObject({ token: 1, api: 0 });
    expect(session).not.toHaveProperty('accountLabel');
  });

  it('never exchanges a token without account:read', async () => {
    const { session, state } = await login({ scope: 'mcp:manage' });
    expect(state.counts).toMatchObject({ token: 0, api: 0 });
    expect(session).not.toHaveProperty('accountLabel');
  });
});
