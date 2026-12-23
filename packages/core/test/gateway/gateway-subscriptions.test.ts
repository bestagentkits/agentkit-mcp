import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/principal.js';
import { parseConfig } from '../../src/config.js';
import type { GatewayContext } from '../../src/modules/gateway/context.js';
import { API_MUTATIONS_PER_MINUTE } from '../../src/modules/gateway/limits.js';
import {
  MAX_ACCOUNTS_PER_CALL,
  MAX_REFRESH_ACCOUNTS_PER_CALL,
  SUBSCRIPTION_TOOL_NAMES,
  subscriptionAccessFor,
} from '../../src/modules/gateway/subscription-surface.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import {
  REFRESH_MIN_INTERVAL_SECONDS,
  REFRESH_TTL_SECONDS,
  type RefreshRequest,
  refreshOutcome,
} from '../../src/subscriptions/refresh.js';
import type { SubscriptionRefreshOutcome, SubscriptionRefreshPort } from '../../src/subscriptions/refresh-port.js';
import { ACCOUNT_KEY_PREFIX, validateSnapshot } from '../../src/subscriptions/snapshot.js';
import {
  decideAccessRequest,
  requestAccess,
  type SubscriptionAccessContext,
} from '../../src/subscriptions/subscription-access.js';
import {
  createAccount,
  grantAccess,
  recordSnapshot,
  registerBinding,
} from '../../src/subscriptions/subscription-store.js';
import { ISSUER, RESOURCE, rpc } from '../helpers.js';
import {
  auditRows,
  CONSOLE_CLIENT_ID,
  countingDatabase,
  countRows,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  type Payload,
  payload,
  SUBSCRIPTIONS_ON,
} from './gateway-harness.js';

const OWNER = 'user-1';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const MINUTE = 60_000;
const QUOTA = 'subscriptions:read subscriptions:refresh subscriptions:diagnose';
const SESSION = { grant_id: 'agent-session-1' };
const PAGE = 'https://gw.test/console/subscriptions/intents';
const URL_ELICITATION = { elicitation: { url: {} } };

afterEach(() => vi.restoreAllMocks());

/** A synthetic keyed digest built at runtime, so no token-shaped literal lands in the repository. */
const digest = (seed: string) => `${ACCOUNT_KEY_PREFIX}${seed}${'A'.repeat(43 - seed.length)}`;

function snapshotOf(key: string, observedAt: number, groups: string[]) {
  return validateSnapshot({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: key,
    source: { kind: 'device', integration: 'codex_app_server' },
    observedAt: new Date(observedAt).toISOString(),
    status: 'ok',
    pools: groups.map((group) => ({
      workspace: null,
      group,
      windows: [
        {
          kind: 'weekly',
          durationSeconds: 604_800,
          usedPercent: 30,
          remainingPercent: 70,
          resetAt: '2026-12-15T00:00:00Z',
          status: 'ok',
        },
      ],
    })),
  });
}

/** An account of `owner` reported by one device at T0. */
async function reportedAccount(db: SqlDatabase, seed: string, owner = OWNER, groups = ['default']) {
  const key = digest(seed);
  const binding = await registerBinding(
    db,
    owner,
    {
      deviceId: `dev-${seed}`,
      provider: 'codex',
      integration: 'codex_app_server',
      sourceKind: 'device',
      identityKey: key,
    },
    T0,
  );
  const recorded = await recordSnapshot(db, owner, binding.id, binding.generation, snapshotOf(key, T0, groups), T0);
  expect(recorded.ok).toBe(true);
  return binding.accountId as string;
}

async function grant(db: SqlDatabase, accountId: string, access: 'read' | 'refresh' | 'diagnose', clientId = 'agent') {
  await grantAccess(db, OWNER, { accountId, clientId, access, sessionId: SESSION.grant_id }, T0);
}

/** The console's person, deciding on the trusted surface (#78 serves it over REST). */
const consolePerson: Principal = {
  subject: OWNER,
  clientId: 'console',
  scopes: ['subscriptions:manage'],
  expiresAt: 0,
  kind: 'user',
  grantId: 'console-session',
};

async function setup(
  env: Record<string, string> = { ...SUBSCRIPTIONS_ON },
  refresh?: SubscriptionRefreshPort,
  options: Parameters<typeof createGatewayHarness>[1] = {},
) {
  const clock = { now: T0 + 5 * MINUTE };
  const h = await createGatewayHarness(env, {
    ...options,
    now: () => clock.now,
    ...(refresh ? { subscriptionRefresh: () => refresh } : {}),
  });
  await ensureSchema(h.db);
  const access: SubscriptionAccessContext = {
    db: h.db,
    audit: sqlAuditSink(h.db),
    enabled: true,
    now: () => clock.now,
  };
  const agent = await h.token(QUOTA, OWNER, 'agent', SESSION);
  return { ...h, clock, access, agent };
}

type Harness = Awaited<ReturnType<typeof setup>>;

async function tools(h: Harness, token: string): Promise<string[]> {
  const client = await h.mcp(token);
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  await client.close();
  return names.filter((name) => name.startsWith('subscription_')).sort();
}

async function call(h: Pick<Harness, 'mcp'>, token: string, name: string, args: Record<string, unknown> = {}) {
  const client = await h.mcp(token);
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  const text = (result.content as { type: string; text?: string }[] | undefined)?.[0]?.text ?? '';
  // The SDK answers an argument that fails the input schema with plain text.
  if (result.isError && !text.startsWith('{')) return { isError: true, body: { text } as Payload };
  return { isError: result.isError === true, body: payload(result) };
}

/** One `tools/call` on the 2026-07-28 wire, the client's capabilities in the request envelope. */
async function modernCall(
  h: Harness,
  token: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown> = URL_ELICITATION,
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

describe('subscription tools: discovery', () => {
  it('serves no tool and no route while SUBSCRIPTIONS_ENABLED is off', async () => {
    const h = await setup({});
    const all = await h.token(`${QUOTA} subscriptions:manage mcp:discover`, OWNER, 'agent', SESSION);
    expect(await tools(h, all)).toEqual([]);
    const listed = await h.api('GET', '/subscriptions', all);
    expect(listed.status).toBe(404);
    expect(listed.json.error).toBe('subscriptions_disabled');
    expect((await h.api('POST', '/subscriptions/refresh', undefined, { accountIds: ['a'] })).json.error).toBe(
      'subscriptions_disabled',
    );
  });

  it('registers each tool only for a caller holding its scope', async () => {
    const h = await setup();
    expect(await tools(h, h.agent)).toEqual(
      [...SUBSCRIPTION_TOOL_NAMES].filter((name) => name !== 'subscription_disconnect').sort(),
    );
    expect(await tools(h, await h.token('subscriptions:read', OWNER, 'agent'))).toEqual([
      'subscription_connect',
      'subscription_list',
      'subscription_usage',
    ]);
    expect(await tools(h, await h.token('subscriptions:manage', OWNER, 'cli'))).toEqual([
      'subscription_connect',
      'subscription_disconnect',
    ]);
    expect(await tools(h, await h.token('mcp:discover mcp:invoke', OWNER, 'agent'))).toEqual([]);
    // A delegated agent never holds subscriptions:manage, so it cannot ask for a disconnect.
    const delegated = await h.issuer.sign({
      sub: OWNER,
      client_id: 'agent',
      scope: 'subscriptions:read subscriptions:manage',
      act: { sub: 'bot' },
    });
    expect(await tools(h, delegated)).toEqual(['subscription_connect', 'subscription_list', 'subscription_usage']);
  });

  it('advertises the subscription scopes and lists the tools with their scopes in the capabilities', async () => {
    const h = await setup();
    const res = await h.fetchApp('https://gw.test/api/v1/capabilities');
    expect(res.status).toBe(200);
    const document = (await res.json()) as { tools: { name: string; scopes: string[] }[] };
    const usage = document.tools.find((tool) => tool.name === 'subscription_usage');
    expect(usage?.scopes).toEqual(['subscriptions:read']);
  });
});

const CONFIG_BASE = { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, AUTH_MODE: 'required', MODULES: 'gateway' };

/** The access context the gateway builds from its own configuration, over the harness's database. */
function gatewayAccess(h: Harness): SubscriptionAccessContext {
  const config = parseConfig({ ...CONFIG_BASE, ...SUBSCRIPTIONS_ON }, { version: '1' });
  return subscriptionAccessFor({
    db: h.db,
    audit: sqlAuditSink(h.db),
    now: () => h.clock.now,
    config,
  } as unknown as GatewayContext);
}

describe('subscription access wiring', () => {
  it('pins the configured console client as the only decider and the public origin as the gateway origin', () => {
    const config = parseConfig({ ...CONFIG_BASE, ...SUBSCRIPTIONS_ON }, { version: '1' });
    const base = { db: {}, audit: {}, now: () => T0 } as unknown as GatewayContext;
    expect(subscriptionAccessFor({ ...base, config } as GatewayContext)).toMatchObject({
      enabled: true,
      deciderClientIds: [CONSOLE_CLIENT_ID],
      gatewayOrigins: ['https://gw.test'],
    });
    // There is no unpinned configuration to fall back to: the flag needs the console's client.
    expect(() => parseConfig({ ...CONFIG_BASE, SUBSCRIPTIONS_ENABLED: 'true' }, { version: '1' })).toThrow(
      /CONSOLE_OAUTH_CLIENT_ID/,
    );
  });

  it('lets neither a device token nor a manage token of another client approve an intent subscription_connect made', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one');
    const asked = await call(h, h.agent, 'subscription_connect', { provider: 'codex', accountId: mine });
    const intentId = asked.body.intent.id as string;
    const access = gatewayAccess(h);
    const as = (clientId: string, scopes: string[]): Principal => ({
      subject: OWNER,
      clientId,
      scopes,
      expiresAt: 0,
      kind: 'user',
      grantId: `${clientId}-session`,
    });
    // The ak CLI's device token holds subscriptions:report alone, and a decider must not hold it.
    expect(
      await decideAccessRequest(access, as('ak-cli', ['subscriptions:report']), intentId, { approve: true }),
    ).toEqual({ ok: false, error: 'insufficient_scope', scopes: ['subscriptions:manage'] });
    expect(
      await decideAccessRequest(access, as('ak-cli', ['subscriptions:report', 'subscriptions:manage']), intentId, {
        approve: true,
      }),
    ).toEqual({ ok: false, error: 'separation_of_duties', scopes: ['subscriptions:report'] });
    // A person's manage-only token from any client but the pinned console is refused too.
    for (const clientId of ['ak-cli', 'second-agent-client']) {
      expect(
        await decideAccessRequest(access, as(clientId, ['subscriptions:manage']), intentId, { approve: true }),
      ).toEqual({ ok: false, error: 'separation_of_duties' });
    }
    expect((await call(h, h.agent, 'subscription_connect', { intentId })).body.intent.status).toBe('pending');
    expect(await decideAccessRequest(access, consolePerson, intentId, { approve: true })).toMatchObject({ ok: true });
    expect((await call(h, h.agent, 'subscription_connect', { intentId })).body.intent.status).toBe('approved');
  });
});

describe('subscription tools: reads', () => {
  it('lists granted accounts a page at a time and nothing else', async () => {
    const h = await setup();
    const first = await reportedAccount(h.db, 'one');
    const second = await reportedAccount(h.db, 'two');
    const hidden = await reportedAccount(h.db, 'three');
    const other = await reportedAccount(h.db, 'four', 'user-2');
    await grant(h.db, first, 'read');
    await grant(h.db, second, 'read');
    await grant(h.db, hidden, 'diagnose');
    const page = await call(h, h.agent, 'subscription_list', { limit: 1 });
    expect(page.isError).toBe(false);
    expect(page.body.accounts).toHaveLength(1);
    expect(page.body.nextOffset).toBe(1);
    const rest = await call(h, h.agent, 'subscription_list', { limit: 1, offset: 1 });
    expect(rest.body.nextOffset).toBeNull();
    const ids = [page.body.accounts[0].id, rest.body.accounts[0].id].sort();
    expect(ids).toEqual([first, second].sort());
    expect(ids).not.toContain(hidden);
    expect(ids).not.toContain(other);
    // Another session of the same client holds none of these grants.
    const otherSession = await h.token(QUOTA, OWNER, 'agent', { grant_id: 'agent-session-2' });
    expect((await call(h, otherSession, 'subscription_list')).body.accounts).toEqual([]);
  });

  it('reads stored usage with freshness, group filters and partial failures', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one', OWNER, ['default', 'gpt-5']);
    const ungranted = await reportedAccount(h.db, 'two');
    const foreign = await reportedAccount(h.db, 'three', 'user-2');
    await grant(h.db, mine, 'read');

    const usage = await call(h, h.agent, 'subscription_usage', { accountIds: [mine, ungranted, foreign, 'missing'] });
    expect(usage.isError).toBe(false);
    expect(usage.body.maxAgeSeconds).toBe(600);
    expect(usage.body.accounts).toHaveLength(1);
    const pools = usage.body.accounts[0].pools as Payload[];
    expect(pools.map((pool) => pool.group).sort()).toEqual(['default', 'gpt-5']);
    expect(pools[0]?.windows[0]).toMatchObject({
      remainingPercent: 70,
      freshness: 'fresh',
      provenance: { sourceKind: 'device' },
    });
    // Another owner's, an ungranted and a missing id are one indistinguishable not_found.
    expect(usage.body.errors).toEqual(
      [ungranted, foreign, 'missing'].map((accountId) => ({
        accountId,
        error: 'not_found',
        message: expect.any(String),
      })),
    );

    const stale = await call(h, h.agent, 'subscription_usage', { accountIds: [mine], maxAgeSeconds: 60 });
    expect(stale.body.accounts[0].pools[0].windows[0].freshness).toBe('stale');
    const filtered = await call(h, h.agent, 'subscription_usage', { accountIds: [mine], groups: ['gpt-5'] });
    expect(filtered.body.accounts[0].pools.map((pool: Payload) => pool.group)).toEqual(['gpt-5']);

    // Without ids: a page of every granted account.
    const all = await call(h, h.agent, 'subscription_usage', {});
    expect(all.body.accounts.map((entry: Payload) => entry.account.id)).toEqual([mine]);
    expect(all.body.nextOffset).toBeNull();

    // Out-of-range freshness and ids mixed with paging are refused for the whole call.
    const tooOld = await call(h, h.agent, 'subscription_usage', { maxAgeSeconds: 86_401 });
    expect(tooOld.isError).toBe(true);
    expect(tooOld.body.text).toContain('maxAgeSeconds');
    const mixed = await call(h, h.agent, 'subscription_usage', { accountIds: [mine], limit: 2 });
    expect(mixed.body.error).toMatchObject({ code: 'invalid_request', field: 'limit' });

    const reads = await auditRows(h, 'gateway.subscription.read');
    expect(reads.filter((row) => row.outcome === 'denied').length).toBeGreaterThan(0);
  });

  it('refuses a caller without the scope or of the wrong kind for the whole call', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one');
    await grant(h.db, mine, 'read');
    // A diagnose-only token sees no usage tool; the REST twin names the missing scope.
    const diagnoseOnly = await h.token('subscriptions:diagnose', OWNER, 'agent', SESSION);
    const refused = await h.api('GET', `/subscriptions/usage?accountIds=${mine}`, diagnoseOnly);
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('insufficient_scope');
    expect(refused.headers.get('www-authenticate')).toContain('scope="subscriptions:read"');
    // A service principal never reaches subscription data, whatever its token says.
    const service = await h.issuer.sign(
      {
        sub: 'svc-1',
        client_id: 'svc-1',
        principal_type: 'service',
        owner_type: 'user',
        owner_id: OWNER,
        scope: QUOTA,
      },
      { expiresIn: '60s' },
    );
    const asService = await h.api('GET', '/subscriptions', service);
    expect(asService.status).toBe(403);
    expect(asService.json.error).toBe('principal_not_allowed');
    expect(await tools(h, service)).toEqual([]);
  });

  it('diagnoses bindings only with a diagnose grant', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one');
    await grant(h.db, mine, 'read');
    const denied = await call(h, h.agent, 'subscription_diagnose', { accountId: mine });
    expect(denied.body.error.code).toBe('not_found');
    await grant(h.db, mine, 'diagnose');
    const diagnosis = await call(h, h.agent, 'subscription_diagnose', { accountId: mine });
    expect(diagnosis.isError).toBe(false);
    expect(diagnosis.body.bindings).toHaveLength(1);
    expect(diagnosis.body.bindings[0]).toMatchObject({ status: 'linked', lastStatus: 'ok', sourceKind: 'device' });
    expect(diagnosis.body.truncated).toBe(false);
    const rest = await h.api('GET', `/subscriptions/${mine}/diagnosis`, h.agent);
    expect(rest.status).toBe(200);
    expect(rest.json.bindings).toHaveLength(1);
  });
});

describe('subscription tools: refresh', () => {
  it('refreshes through the device refresh service by default, after authorizing', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one');
    const manual = (await createAccount(h.db, OWNER, { provider: 'codex' }, T0)).id;
    await grant(h.db, mine, 'read');
    await grant(h.db, manual, 'refresh');
    // A read grant never stands in for refresh: nothing authorized, so a partial-failure answer.
    const readOnly = await call(h, h.agent, 'subscription_refresh', { accountIds: [mine] });
    expect(readOnly.body).toEqual({ results: [], errors: [expect.objectContaining({ error: 'not_found' })] });
    await grant(h.db, mine, 'refresh');

    // No paired device polled recently: queued, answered offline; an account no device reports
    // for is unsupported and gets no request row.
    const first = await call(h, h.agent, 'subscription_refresh', { accountIds: [mine, manual] });
    expect(first.isError).toBe(false);
    expect(first.body).toEqual({
      results: [
        { accountId: mine, status: 'offline', retryAfterSeconds: expect.any(Number) },
        { accountId: manual, status: 'unsupported' },
      ],
      errors: [],
    });
    const rows = await h.db
      .prepare('SELECT account_id FROM subscription_refresh_requests WHERE owner = ?')
      .bind(OWNER)
      .all<{ account_id: string }>();
    expect(rows.results.map((row) => row.account_id)).toEqual([mine]);

    // Once the request closed unanswered the backoff runs: rate limited, with the wait.
    h.clock.now += (REFRESH_TTL_SECONDS + 1) * 1000;
    const rest = await h.api('POST', '/subscriptions/refresh', h.agent, { accountIds: [mine] });
    expect(rest.status).toBe(200);
    expect(rest.json.results).toEqual([
      { accountId: mine, status: 'rate_limited', retryAfterSeconds: REFRESH_MIN_INTERVAL_SECONDS - 1 },
    ]);
    // After the backoff a new request opens.
    h.clock.now += REFRESH_MIN_INTERVAL_SECONDS * 1000;
    const again = await call(h, h.agent, 'subscription_refresh', { accountIds: [mine] });
    expect(again.body.results[0]).toMatchObject({ accountId: mine, status: 'offline' });
  });

  it("asks nothing of the owner's devices while their agents are stopped, on either surface", async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one');
    await grant(h.db, mine, 'refresh');
    await h.db.prepare('INSERT INTO owner_stops (owner, stopped_at) VALUES (?, ?)').bind(OWNER, T0).run();
    const tool = await call(h, h.agent, 'subscription_refresh', { accountIds: [mine] });
    expect(tool.body.error.code).toBe('stopped_by_owner');
    const rest = await h.api('POST', '/subscriptions/refresh', h.agent, { accountIds: [mine] });
    expect(rest).toMatchObject({ status: 403, json: { error: 'stopped_by_owner' } });
    const asked = await h.db.prepare('SELECT COUNT(*) AS n FROM subscription_refresh_requests').first<{ n: number }>();
    expect(asked?.n).toBe(0);
  });

  it('maps every answer of the refresh core to the port status', () => {
    const base: RefreshRequest = {
      requestId: 'sr_1',
      accountId: 'sa_1',
      status: 'pending',
      coalesced: false,
      requestedAt: null,
      expiresAt: null,
      retryAfterSeconds: 60,
      devices: { linked: 1, online: 1, answered: 0 },
    };
    const cases: [Partial<RefreshRequest>, SubscriptionRefreshOutcome][] = [
      [
        {
          status: 'unsupported',
          requestId: null,
          retryAfterSeconds: null,
          devices: { linked: 0, online: 0, answered: 0 },
        },
        { status: 'unsupported' },
      ],
      [{ status: 'pending' }, { status: 'requested' }],
      [{ status: 'offline' }, { status: 'offline', retryAfterSeconds: 60 }],
      [
        { status: 'offline', coalesced: true },
        { status: 'offline', retryAfterSeconds: 60 },
      ],
      [
        { status: 'pending', coalesced: true },
        { status: 'coalesced', retryAfterSeconds: 60 },
      ],
      [
        { status: 'fulfilled', coalesced: true },
        { status: 'coalesced', retryAfterSeconds: 60 },
      ],
      [
        { status: 'expired', coalesced: true, retryAfterSeconds: 42 },
        { status: 'rate_limited', retryAfterSeconds: 42 },
      ],
    ];
    for (const [request, outcome] of cases) expect(refreshOutcome({ ...base, ...request })).toEqual(outcome);
  });

  it('calls the port once per authorized account and reports partial failures', async () => {
    const calls: string[] = [];
    const port: SubscriptionRefreshPort = {
      async refresh({ account, principal }) {
        calls.push(`${principal.subject}:${account.id}`);
        if (account.id === broken) throw new Error('boom');
        return { status: 'requested' };
      },
    };
    let broken = '';
    const h = await setup({ ...SUBSCRIPTIONS_ON }, port);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const mine = await reportedAccount(h.db, 'one');
    broken = await reportedAccount(h.db, 'two');
    const ungranted = await reportedAccount(h.db, 'three');
    await grant(h.db, mine, 'refresh');
    await grant(h.db, broken, 'refresh');
    const result = await call(h, h.agent, 'subscription_refresh', { accountIds: [mine, broken, ungranted] });
    expect(result.isError).toBe(false);
    expect(result.body.results).toEqual([{ accountId: mine, status: 'requested' }]);
    expect(result.body.errors.map((entry: Payload) => [entry.accountId, entry.error])).toEqual([
      [ungranted, 'not_found'],
      [broken, 'internal_error'],
    ]);
    expect(calls).toEqual([`${OWNER}:${mine}`, `${OWNER}:${broken}`]);
  });
});

describe('subscription tools: connect and disconnect', () => {
  it('hands a 2025-11-25 client the confirmation URL and the decision through intentId', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one');
    const asked = await call(h, h.agent, 'subscription_connect', { provider: 'codex', accountId: mine });
    expect(asked.isError).toBe(false);
    const intentId = asked.body.intent.id as string;
    expect(asked.body).toMatchObject({
      intent: { kind: 'grant', status: 'pending', accountId: mine, access: ['read'], clientId: 'agent' },
      confirmationUrl: `${PAGE}/${intentId}`,
    });
    // Nothing is granted yet.
    expect((await call(h, h.agent, 'subscription_list')).body.accounts).toEqual([]);

    const decided = await decideAccessRequest(h.access, consolePerson, intentId, { approve: true });
    expect(decided.ok).toBe(true);
    const followed = await call(h, h.agent, 'subscription_connect', { intentId });
    expect(followed.body).toMatchObject({ intent: { status: 'approved', accountId: mine }, confirmationUrl: null });
    expect((await call(h, h.agent, 'subscription_list')).body.accounts.map((a: Payload) => a.id)).toEqual([mine]);

    // Another client, or another session of this one, cannot follow the intent.
    const stranger = await h.token(QUOTA, OWNER, 'other-agent', SESSION);
    expect((await call(h, stranger, 'subscription_connect', { intentId })).body.error.code).toBe('not_found');
    // A grant intent for refresh needs the refresh scope.
    const readOnly = await h.token('subscriptions:read', OWNER, 'agent', SESSION);
    const over = await call(h, readOnly, 'subscription_connect', { provider: 'codex', access: ['refresh'] });
    expect(over.body.error).toMatchObject({ code: 'insufficient_scope', scopes: 'subscriptions:refresh' });
    // A redirect target off this gateway and loopback is refused.
    const redirect = await call(h, h.agent, 'subscription_connect', {
      provider: 'codex',
      redirectUri: 'https://evil.example/cb',
    });
    expect(redirect.body.error).toMatchObject({ code: 'invalid_request', field: 'redirectUri' });
    const ok = await call(h, h.agent, 'subscription_connect', {
      provider: 'codex',
      redirectUri: 'https://gw.test/console/done',
    });
    expect(ok.isError).toBe(false);
  });

  it('sends a 2026-07-28 client with URL elicitation to the page in-band and answers its retry', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one');
    const args = { provider: 'codex', accountId: mine };
    const first = await modernCall(h, h.agent, { name: 'subscription_connect', arguments: args });
    expect(first.result.resultType).toBe('input_required');
    const url = first.result.inputRequests.confirmation.params.url as string;
    expect(url.startsWith(`${PAGE}/`)).toBe(true);
    const intentId = url.split('/').at(-1) as string;
    const requestState = first.result.requestState as string;

    // Still pending: asked again, with the same page.
    const waiting = await modernCall(h, h.agent, {
      name: 'subscription_connect',
      arguments: args,
      requestState,
      inputResponses: { confirmation: { action: 'accept' } },
    });
    expect(waiting.result.resultType).toBe('input_required');
    expect(waiting.result.inputRequests.confirmation.params.url).toBe(url);

    // Declined in the client: the pending intent, without asking again.
    const declined = await modernCall(h, h.agent, {
      name: 'subscription_connect',
      arguments: args,
      requestState,
      inputResponses: { confirmation: { action: 'decline' } },
    });
    expect(payload(declined.result)).toMatchObject({ intent: { id: intentId, status: 'pending' } });

    await decideAccessRequest(h.access, consolePerson, intentId, { approve: true });
    const done = await modernCall(h, h.agent, {
      name: 'subscription_connect',
      arguments: args,
      requestState,
      inputResponses: { confirmation: { action: 'accept' } },
    });
    expect(payload(done.result)).toMatchObject({ intent: { id: intentId, status: 'approved' }, confirmationUrl: null });

    // The state is bound to the caller's owner and to the tool.
    const tampered = await modernCall(h, h.agent, {
      name: 'subscription_connect',
      arguments: args,
      requestState: btoa('{"not":"sealed"}'),
    });
    expect(payload(tampered.result).error).toMatchObject({ code: 'invalid_request', field: 'requestState' });

    // A 2026-07-28 client without URL elicitation gets the browser fallback.
    const plain = await modernCall(h, h.agent, { name: 'subscription_connect', arguments: args }, {});
    expect(payload(plain.result).confirmationUrl).toMatch(new RegExp(`^${PAGE}/`));
  });

  it('asks the owner to disconnect an account and deletes it only once approved', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one');
    const ungranted = await reportedAccount(h.db, 'two');
    await grant(h.db, mine, 'read');
    await grant(h.db, mine, 'read', 'cli');
    const manager = await h.token('subscriptions:manage', OWNER, 'cli', SESSION);
    // An account this client holds no grant on reads exactly like a missing one: no provider, no intent.
    for (const accountId of [ungranted, 'missing']) {
      const refused = await call(h, manager, 'subscription_disconnect', { accountId });
      expect(refused.body.error).toMatchObject({ code: 'not_found' });
      expect(JSON.stringify(refused.body)).not.toContain('codex');
    }
    const asked = await call(h, manager, 'subscription_disconnect', { accountId: mine });
    expect(asked.body).toMatchObject({
      intent: { kind: 'disconnect', accountId: mine, access: [], status: 'pending' },
    });
    const intentId = asked.body.intent.id as string;
    // Still readable until the owner decides.
    expect((await call(h, h.agent, 'subscription_list')).body.accounts).toHaveLength(1);

    const decided = await decideAccessRequest(h.access, consolePerson, intentId, { approve: true });
    expect(decided).toMatchObject({ ok: true, value: { grants: [], deleted: true } });
    expect((await call(h, h.agent, 'subscription_list')).body.accounts).toEqual([]);
    const followed = await call(h, manager, 'subscription_disconnect', { intentId });
    expect(followed.body.intent.status).toBe('approved');
    expect((await auditRows(h, 'gateway.subscription.account.delete')).map((row) => row.detail.intentId)).toEqual([
      intentId,
    ]);

    // Another owner's or a missing account is not_found; requestAccess never makes a disconnect.
    expect((await call(h, manager, 'subscription_disconnect', { accountId: 'missing' })).body.error.code).toBe(
      'not_found',
    );
    const viaAccess = await requestAccess(h.access, consolePerson, {
      kind: 'disconnect',
      provider: 'codex',
      accountId: mine,
      access: [],
    });
    expect(viaAccess).toMatchObject({ ok: false, error: 'invalid_request', field: 'kind' });
  });

  it('answers the REST twins of connect, follow and disconnect', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one');
    const created = await h.api('POST', '/subscriptions/intents', h.agent, { provider: 'codex', accountId: mine });
    expect(created.status).toBe(201);
    expect(created.json.confirmationUrl).toBe(`${PAGE}/${created.json.intent.id}`);
    const followed = await h.api('GET', `/subscriptions/intents/${created.json.intent.id}`, h.agent);
    expect(followed.status).toBe(200);
    expect(followed.json.intent.status).toBe('pending');
    expect((await h.api('POST', '/subscriptions/intents', h.agent, { provider: 'codex', bogus: 1 })).status).toBe(400);
    await grant(h.db, mine, 'read', 'cli');
    const manager = await h.token('subscriptions:manage', OWNER, 'cli', SESSION);
    const disconnect = await h.api('POST', `/subscriptions/${mine}/disconnect`, manager, {});
    expect(disconnect.status).toBe(201);
    expect(disconnect.json.intent.kind).toBe('disconnect');
    expect((await h.api('POST', `/subscriptions/${mine}/disconnect`, h.agent, {})).status).toBe(403);
  });

  it('answers 503 audit_unavailable when the intent cannot be committed with its audit record', async () => {
    const h = await setup();
    await h.db
      .prepare(
        `CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
         WHEN NEW.action = 'gateway.subscription.intent.create' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rest = await h.api('POST', '/subscriptions/intents', h.agent, { provider: 'codex' });
    expect(rest.status).toBe(503);
    expect(rest.json.error).toBe('audit_unavailable');
    const tool = await call(h, h.agent, 'subscription_connect', { provider: 'codex' });
    expect(tool.body.error.code).toBe('audit_unavailable');
    const { n } = (await h.db.prepare('SELECT COUNT(*) AS n FROM subscription_intents').first<{ n: number }>()) ?? {
      n: -1,
    };
    expect(n).toBe(0);
  });
});

describe('subscription REST API', () => {
  it('lists and reads usage with the same filters as the tools', async () => {
    const h = await setup();
    const mine = await reportedAccount(h.db, 'one', OWNER, ['default', 'gpt-5']);
    await grant(h.db, mine, 'read');
    const listed = await h.api('GET', '/subscriptions?limit=10', h.agent);
    expect(listed.status).toBe(200);
    expect(listed.headers.get('cache-control')).toBe('no-store');
    expect(listed.json.accounts.map((a: Payload) => a.id)).toEqual([mine]);
    const usage = await h.api(
      'GET',
      `/subscriptions/usage?accountIds=${mine},missing&groups=gpt-5&maxAgeSeconds=60`,
      h.agent,
    );
    expect(usage.status).toBe(200);
    expect(usage.json.accounts[0].pools.map((pool: Payload) => pool.group)).toEqual(['gpt-5']);
    expect(usage.json.accounts[0].pools[0].windows[0].freshness).toBe('stale');
    expect(usage.json.errors).toEqual([expect.objectContaining({ accountId: 'missing', error: 'not_found' })]);
    expect((await h.api('GET', '/subscriptions?limit=0', h.agent)).status).toBe(400);
    expect((await h.api('GET', '/subscriptions?limit=1&limit=2', h.agent)).status).toBe(400);
    expect((await h.api('GET', '/subscriptions', undefined)).status).toBe(401);
    expect((await h.api('GET', '/subscriptions/nope/diagnosis', h.agent)).status).toBe(404);
  });
});

describe('subscription API limits', () => {
  it("charges the POST routes to the owner's api_mutation limit", async () => {
    const h = await setup();
    for (let i = 0; i < API_MUTATIONS_PER_MINUTE; i += 1) {
      expect((await h.api('POST', '/subscriptions/refresh', h.agent, { accountIds: ['missing'] })).status).toBe(200);
    }
    const mine = await reportedAccount(h.db, 'one');
    for (const [path, body] of [
      ['/subscriptions/refresh', { accountIds: ['missing'] }],
      ['/subscriptions/intents', { provider: 'codex' }],
      [`/subscriptions/${mine}/disconnect`, {}],
    ] as const) {
      const limited = await h.api('POST', path, h.agent, body);
      expect(limited.status, path).toBe(429);
      expect(limited.json.error).toBe('rate_limited');
      expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    }
    // Reads are not charged.
    expect((await h.api('GET', '/subscriptions', h.agent)).status).toBe(200);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM subscription_intents')).toBe(0);
  });

  it("charges every subscription tool call to the owner's tool_call limit", async () => {
    const h = await setup(undefined, undefined, { rateLimits: { tool_call: [{ windowMs: 60_000, limit: 1 }] } });
    const token = await h.token(`${QUOTA} subscriptions:manage`, OWNER, 'agent', SESSION);
    const mine = await reportedAccount(h.db, 'one');
    await grant(h.db, mine, 'diagnose');
    expect((await call(h, token, 'subscription_list')).isError).toBe(false);
    const calls: [string, Record<string, unknown>][] = [
      ['subscription_list', {}],
      ['subscription_usage', { accountIds: [mine] }],
      ['subscription_refresh', { accountIds: [mine] }],
      ['subscription_diagnose', { accountId: mine }],
      ['subscription_connect', { provider: 'codex' }],
      ['subscription_disconnect', { accountId: mine }],
    ];
    for (const [name, args] of calls) {
      const refused = await call(h, token, name, args);
      expect(refused.isError, name).toBe(true);
      expect(refused.body.error, name).toMatchObject({ code: 'rate_limited', retryAfter: expect.any(Number) });
    }
    // Nothing behind a refused call ran; the first refusal of the window is audited.
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM subscription_intents')).toBe(0);
    const denied = (await auditRows(h, 'gateway.subscription.list')).filter((row) => row.outcome === 'denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ outcome: 'denied', detail: { reason: 'rate_limited', bucket: 'tool_call' } });
  });

  it('keeps a full usage or refresh call within the D1 queries of one Workers Free invocation', async () => {
    let counter: ReturnType<typeof countingDatabase>['counter'] | undefined;
    const clock = { now: T0 + 5 * MINUTE };
    const h = await createGatewayHarness(
      { ...SUBSCRIPTIONS_ON },
      { now: () => clock.now },
      {
        wrapDb: (db) => {
          const counted = countingDatabase(db);
          counter = counted.counter;
          return counted.db;
        },
      },
    );
    await ensureSchema(h.db);
    const agent = await h.token(QUOTA, OWNER, 'agent', SESSION);
    const ids: string[] = [];
    for (let i = 0; i < MAX_ACCOUNTS_PER_CALL; i += 1) {
      const id = await reportedAccount(h.db, `acct${i}`);
      await grant(h.db, id, 'read');
      await grant(h.db, id, 'refresh');
      ids.push(id);
    }
    // Measured cold: the token check and the gateway load count too.
    const measure = async (method: string, path: string, body?: unknown) => {
      if (!counter) throw new Error('no counter');
      const before = counter.executed;
      const res = await h.api(method, path, agent, body);
      expect(res.status, path).toBe(200);
      return { res, queries: counter.executed - before };
    };
    const usage = await measure('GET', `/subscriptions/usage?accountIds=${ids.join(',')}`);
    expect(usage.res.json.accounts).toHaveLength(MAX_ACCOUNTS_PER_CALL);
    const page = await measure('GET', '/subscriptions/usage');
    expect(page.res.json.accounts).toHaveLength(MAX_ACCOUNTS_PER_CALL);
    // Every account opens a new request: the refresh core's most expensive path.
    const refresh = await measure('POST', '/subscriptions/refresh', {
      accountIds: ids.slice(0, MAX_REFRESH_ACCOUNTS_PER_CALL),
    });
    expect(refresh.res.json.results).toHaveLength(MAX_REFRESH_ACCOUNTS_PER_CALL);
    // The MCP tools add the tool_call charge and their own audit on top of the same service calls.
    const measureTool = async (name: string, args: Record<string, unknown>) => {
      if (!counter) throw new Error('no counter');
      const before = counter.executed;
      const result = await call(h, agent, name, args);
      expect(result.isError, name).toBe(false);
      return { queries: counter.executed - before };
    };
    clock.now += 10 * MINUTE;
    const toolUsage = await measureTool('subscription_usage', { accountIds: ids });
    const toolRefresh = await measureTool('subscription_refresh', {
      accountIds: ids.slice(0, MAX_REFRESH_ACCOUNTS_PER_CALL),
    });
    for (const { queries } of [usage, page, refresh, toolUsage, toolRefresh]) {
      expect(queries).toBeLessThan(FREE_D1_QUERIES_PER_INVOCATION);
    }
    const tooMany = await h.api('POST', '/subscriptions/refresh', agent, {
      accountIds: ids.slice(0, MAX_REFRESH_ACCOUNTS_PER_CALL + 1),
    });
    expect(tooMany.status).toBe(400);
  });
});
