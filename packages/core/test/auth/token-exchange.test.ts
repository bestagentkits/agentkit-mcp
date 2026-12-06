import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createTokenExchanger,
  MAX_DELEGATED_TOKEN_CACHE_SECONDS,
  TokenExchangeError,
} from '../../src/auth/token-exchange.js';
import type { Principal } from '../../src/auth/verifier.js';
import {
  AUDIENCE,
  CLIENT_ID,
  CLIENT_SECRET,
  createFakeBuildWithAk,
  TOKEN_ENDPOINT,
} from '../build-with-ak/fake-build-with-ak.js';
import { ISSUER } from '../helpers.js';

const READ = 'build-with-ak:read';
const WRITE = 'build-with-ak:write';
const SUBJECT_TOKEN = 'header.eyJzdWIiOiJ1c2VyLTEifQ.signature-of-the-subject-token';

function principal(overrides: Partial<Principal> = {}): Principal {
  return {
    subject: 'user-1',
    clientId: 'client-1',
    kind: 'user',
    grantId: 'grant-1',
    scopes: [READ, WRITE],
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    ...overrides,
  };
}

function setup(options: Parameters<typeof createFakeBuildWithAk>[0] = {}) {
  const fake = createFakeBuildWithAk(options);
  const clock = { now: Date.now() };
  const config = { issuer: ISSUER, gatewayClient: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } };
  const exchanger = createTokenExchanger(config, { fetch: fake.fetch, now: () => clock.now });
  const exchange = (overrides: Partial<Principal> = {}, scopes = [READ], audience = AUDIENCE) =>
    exchanger.exchange({ subjectToken: SUBJECT_TOKEN, principal: principal(overrides), audience, scopes });
  return { fake, clock, exchanger, exchange };
}

async function refusal(promise: Promise<unknown>): Promise<TokenExchangeError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(TokenExchangeError);
  return error as TokenExchangeError;
}

afterEach(() => vi.restoreAllMocks());

describe('token exchange', () => {
  it('refuses with exchange_not_configured, without a request, when the client is not configured', async () => {
    const fake = createFakeBuildWithAk();
    const exchanger = createTokenExchanger({ issuer: ISSUER }, { fetch: fake.fetch });
    expect(exchanger.configured).toBe(false);
    const error = await refusal(
      exchanger.exchange({ subjectToken: SUBJECT_TOKEN, principal: principal(), audience: AUDIENCE, scopes: [READ] }),
    );
    expect(error.code).toBe('exchange_not_configured');
    expect(error.remediation).toContain('AGENTKIT_MCP_GATEWAY_CLIENT_ID');
    expect(fake.state.counts).toEqual({ metadata: 0, token: 0, api: 0, storage: 0 });
  });

  it('discovers the token endpoint and sends an RFC 8693 request with client_secret_post', async () => {
    const { fake, exchange } = setup();
    const token = await exchange();
    expect(token.scopes).toEqual([READ]);
    expect(fake.state.counts.metadata).toBe(1);
    expect(fake.state.exchanges[0]?.form).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      subject_token: SUBJECT_TOKEN,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      resource: AUDIENCE,
      scope: READ,
    });
  });

  it('reuses a delegated token per subject, client, grant, audience and scopes while it is valid', async () => {
    const { fake, clock, exchange } = setup();
    const first = await exchange();
    expect(await exchange()).toBe(first);
    expect(fake.state.counts.token).toBe(1);
    // Every part of the key separates entries.
    await exchange({ subject: 'user-2' });
    await exchange({ clientId: 'client-2' });
    await exchange({ grantId: 'grant-2' });
    await exchange({}, [WRITE]);
    await exchange({}, [READ], 'https://as.test/api/other');
    expect(fake.state.counts.token).toBe(6);
    // Metadata is discovered once per isolate.
    expect(fake.state.counts.metadata).toBe(1);
    // Past expires_in minus the reuse margin, a new exchange happens.
    clock.now += 56_000;
    const renewed = await exchange();
    expect(renewed).not.toBe(first);
    expect(fake.state.counts.token).toBe(7);
  });

  it('never keeps a delegated token past the subject token or the cache bound', async () => {
    const { clock, exchange } = setup({ expiresIn: 3600 });
    const nowSeconds = Math.floor(clock.now / 1000);
    const shortLived = await exchange({ expiresAt: nowSeconds + 20 });
    expect(shortLived.expiresAt).toBe(nowSeconds + 20);
    const capped = await exchange({ grantId: 'grant-9' });
    expect(capped.expiresAt).toBe(nowSeconds + MAX_DELEGATED_TOKEN_CACHE_SECONDS);
  });

  it('shares one exchange between concurrent callers for the same key', async () => {
    const { fake, exchange } = setup();
    const [a, b, c] = await Promise.all([exchange(), exchange(), exchange()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(fake.state.counts.token).toBe(1);
  });

  it('reports how the cache answered, for tracing, without exposing a token', async () => {
    const { exchanger } = setup();
    const seen: string[] = [];
    const request = () =>
      exchanger.exchange({
        subjectToken: SUBJECT_TOKEN,
        principal: principal(),
        audience: AUDIENCE,
        scopes: [READ],
        onCache: (result) => seen.push(result),
      });
    await Promise.all([request(), request()]);
    await request();
    expect(seen).toEqual(['miss', 'shared', 'hit']);
  });

  it('refuses a scope the subject token does not hold before any request', async () => {
    const { fake, exchange } = setup();
    const error = await refusal(exchange({ scopes: [READ] }, [WRITE]));
    expect(error.code).toBe('insufficient_scope');
    expect(fake.state.counts.token).toBe(0);
  });

  it.each([
    ['invalid_grant', 'auth_required', false],
    ['invalid_token', 'auth_required', false],
    ['invalid_scope', 'insufficient_scope', false],
    ['access_denied', 'access_denied', false],
    ['invalid_client', 'exchange_unavailable', false],
    ['invalid_target', 'exchange_unavailable', false],
  ] as const)('maps the OAuth error %s to %s', async (oauthError, code, retryable) => {
    const { exchange } = setup({ exchangeError: { error: oauthError } });
    const error = await refusal(exchange());
    expect(error.code).toBe(code);
    expect(error.retryable).toBe(retryable);
  });

  it('treats a 5xx from the token endpoint as retryable and caches no failure', async () => {
    const { fake, exchange } = setup({ exchangeError: { error: 'server_error', status: 503 } });
    const error = await refusal(exchange());
    expect(error).toMatchObject({ code: 'exchange_unavailable', retryable: true });
    fake.state.options.exchangeError = undefined;
    await exchange();
    expect(fake.state.counts.token).toBe(2);
  });

  it.each([
    ['a widened scope', { scope: `${READ} ${WRITE}` }],
    ['a refresh token', { refresh_token: 'r' }],
    ['a non-bearer token type', { token_type: 'DPoP' }],
    ['a missing lifetime', { expires_in: undefined }],
    ['a zero lifetime', { expires_in: 0 }],
    ['the subject token echoed back', { access_token: SUBJECT_TOKEN }],
    ['another issued token type', { issued_token_type: 'urn:ietf:params:oauth:token-type:id_token' }],
  ])('refuses a success response with %s', async (_label, exchangeResponse) => {
    const { exchange } = setup({ exchangeResponse });
    expect((await refusal(exchange())).code).toBe('exchange_unavailable');
  });

  it.each([
    ['another issuer', { issuer: 'https://evil.test' }],
    ['a token endpoint on another origin', { token_endpoint: 'https://evil.test/oauth/token' }],
    ['an insecure token endpoint', { token_endpoint: 'http://as.test/oauth/token' }],
    ['no token-exchange grant', { grant_types_supported: ['authorization_code'] }],
  ])('refuses metadata naming %s and never sends the secret', async (_label, metadata) => {
    const { fake, exchange } = setup({ metadata });
    expect((await refusal(exchange())).code).toBe('exchange_unavailable');
    expect(fake.state.counts.token).toBe(0);
  });

  it('never follows a redirect from the token endpoint', async () => {
    const fetched: string[] = [];
    const fake = createFakeBuildWithAk();
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      if (url === TOKEN_ENDPOINT) {
        expect(init?.redirect).toBe('manual');
        return new Response(null, { status: 307, headers: { location: 'https://evil.test/steal' } });
      }
      return fake.fetch(input, init);
    }) as typeof fetch;
    const exchanger = createTokenExchanger(
      { issuer: ISSUER, gatewayClient: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } },
      { fetch: fetchImpl },
    );
    const error = await refusal(
      exchanger.exchange({ subjectToken: SUBJECT_TOKEN, principal: principal(), audience: AUDIENCE, scopes: [READ] }),
    );
    expect(error.code).toBe('exchange_unavailable');
    expect(fetched.some((url) => url.startsWith('https://evil.test'))).toBe(false);
  });

  it('logs no token or secret when an exchange fails', async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    const { exchange } = setup({ exchangeError: { error: 'invalid_grant' } });
    const error = await refusal(exchange());
    expect(logged.length).toBeGreaterThan(0);
    for (const text of [...logged, error.message, error.remediation]) {
      expect(text).not.toContain(SUBJECT_TOKEN);
      expect(text).not.toContain(CLIENT_SECRET);
    }
  });

  it('bounds the cache and evicts the oldest entry', async () => {
    const fake = createFakeBuildWithAk();
    const exchanger = createTokenExchanger(
      { issuer: ISSUER, gatewayClient: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } },
      { fetch: fake.fetch, maxEntries: 2 },
    );
    const run = (subject: string) =>
      exchanger.exchange({
        subjectToken: SUBJECT_TOKEN,
        principal: principal({ subject }),
        audience: AUDIENCE,
        scopes: [READ],
      });
    await run('a');
    await run('b');
    await run('c');
    await run('c');
    expect(fake.state.counts.token).toBe(3);
    await run('a');
    expect(fake.state.counts.token).toBe(4);
  });
});
