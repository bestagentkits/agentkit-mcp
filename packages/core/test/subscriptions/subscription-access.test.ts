import { describe, expect, it } from 'vitest';
import { AuditWriteError, sqlAuditSink } from '../../src/audit/audit.js';
import {
  ENTERPRISE_PRINCIPAL_SCOPES,
  effectiveScopes,
  PERSON_ONLY_SCOPES,
  type Principal,
  type PrincipalKind,
  SERVICE_PRINCIPAL_SCOPES,
} from '../../src/auth/principal.js';
import { SCOPES, SUBSCRIPTION_SCOPES } from '../../src/auth/scopes.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { SUBSCRIPTION_TOOL_NAMES } from '../../src/modules/gateway/subscription-surface.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { type ChangeCommit, ensureSchema, MIGRATIONS, plainCommit, type SqlDatabase } from '../../src/store/sql.js';
import { ACCOUNT_KEY_PREFIX, validateSnapshot } from '../../src/subscriptions/snapshot.js';
import {
  authorizeAccount,
  DECIDER_FORBIDDEN_SCOPES,
  DisconnectIncompleteError,
  decideAccessRequest,
  deleteSubscriptionAccount,
  diagnoseSubscription,
  getAccessRequest,
  linkSubscriptionBinding,
  listGrantedSubscriptions,
  readGrantedUsage,
  requestAccess,
  requestDisconnect,
  reviewAccessRequest,
  revokeSubscriptionClient,
  revokeSubscriptionGrant,
  type SubscriptionAccessContext,
  unlinkSubscriptionBinding,
} from '../../src/subscriptions/subscription-access.js';
import {
  createIntent,
  decideIntent,
  INTENT_TTL_SECONDS,
  MAX_PENDING_INTENTS,
  MAX_PENDING_INTENTS_PER_CLIENT,
  validRedirectUri,
} from '../../src/subscriptions/subscription-intents.js';
import {
  createAccount,
  deleteAccount,
  getBinding,
  listGrants,
  recordSnapshot,
  registerBinding,
  SubscriptionStoreInputError,
  unlinkBinding,
} from '../../src/subscriptions/subscription-store.js';
import { KEYRING, SUBSCRIPTIONS_ON } from '../gateway/gateway-harness.js';
import { connectClient, createTestApp } from '../helpers.js';
import { d1Shaped, unscopedReferences } from './sql-checks.js';

const OWNER = 'user-owner-1';
const OTHER = 'user-owner-2';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const MINUTE = 60_000;
const ALL = [...SUBSCRIPTION_SCOPES];
const AGENT_SCOPES = [SCOPES.subscriptionsRead, SCOPES.subscriptionsRefresh, SCOPES.subscriptionsDiagnose];

/** A synthetic keyed digest built at runtime, so no token-shaped literal lands in the repository. */
const digest = (seed: string) => `${ACCOUNT_KEY_PREFIX}${seed}${'A'.repeat(43 - seed.length)}`;

function person(
  clientId: string,
  scopes: readonly string[],
  overrides: Partial<Principal> & { kind?: PrincipalKind } = {},
): Principal {
  const kind = overrides.kind ?? 'user';
  return {
    subject: OWNER,
    clientId,
    expiresAt: 0,
    grantId: `grant-${clientId}`,
    ...overrides,
    kind,
    scopes: effectiveScopes(kind, scopes),
  };
}

/** The MCP client that asks for quota access. */
const agent = (overrides: Partial<Principal> = {}) => person('agent-client', AGENT_SCOPES, overrides);
/** The owner's trusted decision surface (dashboard or console). */
const consoleUser = (overrides: Partial<Principal> = {}) =>
  person('console-client', [SCOPES.subscriptionsManage, SCOPES.mcpManage], overrides);

/** The gateway's own origin, where its console and dashboard are served. */
const GATEWAY_ORIGIN = 'https://gw.test';

async function setup(enabled = true, extra: Partial<SubscriptionAccessContext> = {}) {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const clock = { now: T0 };
  const ctx: SubscriptionAccessContext = {
    db,
    audit: sqlAuditSink(db),
    enabled,
    now: () => clock.now,
    gatewayOrigins: [GATEWAY_ORIGIN],
    ...extra,
  };
  return { db, ctx, clock };
}

/** An owner's account reported by one device, with one weekly window. */
async function reportedAccount(db: SqlDatabase, owner = OWNER, deviceId = 'dev-a') {
  const key = digest(`acct${owner.slice(-1)}`);
  const binding = await registerBinding(
    db,
    owner,
    { deviceId, provider: 'codex', integration: 'codex_app_server', sourceKind: 'device', identityKey: key },
    T0,
  );
  const result = await recordSnapshot(db, owner, binding.id, binding.generation, snapshotOf(key, T0, 30), T0);
  expect(result.ok).toBe(true);
  return { accountId: binding.accountId ?? '', binding, key };
}

function snapshotOf(key: string, observedAt: number, used: number) {
  return validateSnapshot({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: key,
    source: { kind: 'device', integration: 'codex_app_server' },
    observedAt: new Date(observedAt).toISOString(),
    status: 'ok',
    pools: [
      {
        workspace: null,
        group: 'default',
        windows: [
          {
            kind: 'weekly',
            durationSeconds: 604_800,
            usedPercent: used,
            remainingPercent: 100 - used,
            resetAt: '2026-12-15T00:00:00Z',
            status: 'ok',
          },
        ],
      },
    ],
  });
}

/** Request read access for the agent and approve it from the console. */
async function grantRead(ctx: SubscriptionAccessContext, accountId: string, requester = agent()) {
  const intent = await requestAccess(ctx, requester, { kind: 'grant', provider: 'codex', accountId, access: ['read'] });
  if (!intent.ok) throw new Error(`request failed: ${intent.error}`);
  const decided = await decideAccessRequest(ctx, consoleUser(), intent.value.id, { approve: true });
  if (!decided.ok) throw new Error(`decision failed: ${decided.error}`);
  return { intent: intent.value, grants: decided.value.grants };
}

const auditRows = async (db: SqlDatabase) =>
  (
    await db
      .prepare('SELECT subject, client_id, action, outcome, target, detail FROM audit_events ORDER BY at, rowid')
      .all<{ subject: string; client_id: string; action: string; outcome: string; target: string; detail: string }>()
  ).results;

describe('subscription scopes', () => {
  it('registers five scopes, narrows manage and report to a person and denies service and enterprise principals', () => {
    expect(ALL).toEqual([
      'subscriptions:read',
      'subscriptions:refresh',
      'subscriptions:diagnose',
      'subscriptions:manage',
      'subscriptions:report',
    ]);
    expect(PERSON_ONLY_SCOPES).toContain('subscriptions:manage');
    expect(PERSON_ONLY_SCOPES).toContain('subscriptions:report');
    expect(DECIDER_FORBIDDEN_SCOPES).toContain('subscriptions:report');
    for (const scope of ALL) {
      expect(SERVICE_PRINCIPAL_SCOPES).not.toContain(scope);
      expect(ENTERPRISE_PRINCIPAL_SCOPES).not.toContain(scope);
    }
    expect(effectiveScopes('user', ALL)).toEqual(ALL);
    expect(effectiveScopes('delegated', ALL)).toEqual(AGENT_SCOPES);
    expect(effectiveScopes('service', ALL)).toEqual([]);
    expect(effectiveScopes('enterprise', ALL)).toEqual([]);
  });

  it('advertises the scopes only with SUBSCRIPTIONS_ENABLED', () => {
    const module = createGatewayModule();
    const base = { MCP_RESOURCE_URL: 'https://gw.test/mcp', OAUTH_ISSUER: 'https://as.test', MODULES: 'gateway' };
    const off = module.scopesFor?.(parseConfig(base, { version: '1' })) ?? [];
    const on = module.scopesFor?.(parseConfig({ ...base, ...SUBSCRIPTIONS_ON }, { version: '1' })) ?? [];
    for (const scope of ALL) {
      expect(off).not.toContain(scope);
      expect(on).toContain(scope);
    }
  });

  it('grants no tool, inference or shell privilege over MCP, and is advertised in metadata when on', async () => {
    for (const enabled of [true, false]) {
      const built = await createTestApp(
        {
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
          ...(enabled ? SUBSCRIPTIONS_ON : {}),
        },
        { db: openNodeSqlite(), modules: [createGatewayModule()] },
      );
      const metadata = await (await built.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
      for (const scope of ALL) expect(metadata.scopes_supported.includes(scope)).toBe(enabled);
      const toolsFor = async (scope: string) => {
        const client = await connectClient(built.fetchApp, await built.issuer.sign({ scope }));
        const tools = (await client.listTools()).tools.map((tool) => tool.name);
        await client.close();
        return tools;
      };
      // The subscription scopes add only the subscription tools (#77), and only with the flag on, to
      // what a token with no scope at all sees: never mcp_call_tool or any other tool.
      const baseline = await toolsFor('');
      expect(baseline).not.toContain('mcp_call_tool');
      const added = (await toolsFor(ALL.join(' '))).filter((name) => !baseline.includes(name));
      expect(added.sort()).toEqual(enabled ? [...SUBSCRIPTION_TOOL_NAMES].sort() : []);
    }
  });
});

describe('subscription access', () => {
  it('serves nothing and records nothing while the feature is off', async () => {
    const { db, ctx } = await setup(false);
    const { accountId } = await reportedAccount(db);
    expect(await listGrantedSubscriptions(ctx, agent())).toEqual({ ok: false, error: 'disabled' });
    expect(await readGrantedUsage(ctx, agent(), accountId)).toEqual({ ok: false, error: 'disabled' });
    // The gate answers before the input is validated, as for every other operation.
    expect(await readGrantedUsage(ctx, agent(), accountId, { maxAgeSeconds: 0 })).toEqual({
      ok: false,
      error: 'disabled',
    });
    expect(
      await requestAccess(ctx, agent(), { kind: 'grant', provider: 'codex', accountId, access: ['read'] }),
    ).toEqual({ ok: false, error: 'disabled' });
    expect(await auditRows(db)).toEqual([]);
  });

  it('denies by default: without a grant an account reads exactly like another owner’s or a missing id', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    const theirs = await reportedAccount(db, OTHER);
    expect(await listGrantedSubscriptions(ctx, agent())).toEqual({ ok: true, value: { items: [], nextOffset: null } });
    const ungranted = await readGrantedUsage(ctx, agent(), accountId);
    expect(ungranted).toEqual({ ok: false, error: 'not_found' });
    expect(await readGrantedUsage(ctx, agent(), theirs.accountId)).toEqual(ungranted);
    expect(await readGrantedUsage(ctx, agent(), 'sa_missing')).toEqual(ungranted);
    for (const access of ['read', 'refresh', 'diagnose'] as const) {
      expect(await authorizeAccount(ctx, person('agent-client', ALL), accountId, access)).toEqual(ungranted);
    }
  });

  it('refuses service and enterprise principals and callers without the scope', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    await grantRead(ctx, accountId);
    // A custom verifier or leaked token cannot get a machine principal past the gate, even with the scope.
    for (const kind of ['service', 'enterprise'] as const) {
      const machine: Principal = { ...agent(), kind, scopes: ALL };
      expect(await readGrantedUsage(ctx, machine, accountId)).toEqual({ ok: false, error: 'principal_not_allowed' });
      expect(await listGrantedSubscriptions(ctx, machine)).toEqual({ ok: false, error: 'principal_not_allowed' });
      expect(await readGrantedUsage(ctx, machine, accountId, { maxAgeSeconds: 0 })).toEqual({
        ok: false,
        error: 'principal_not_allowed',
      });
    }
    expect(await readGrantedUsage(ctx, undefined, accountId)).toEqual({ ok: false, error: 'principal_not_allowed' });
    expect(await readGrantedUsage(ctx, person('agent-client', [SCOPES.mcpManage]), accountId)).toEqual({
      ok: false,
      error: 'insufficient_scope',
      scopes: ['subscriptions:read'],
    });
    // A read grant does not stand in for refresh or diagnosis.
    expect(await authorizeAccount(ctx, person('agent-client', ALL), accountId, 'refresh')).toMatchObject({
      ok: false,
      error: 'not_found',
    });
  });

  it('grants exactly what the owner approved to exactly the requesting client', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    const { intent, grants } = await grantRead(ctx, accountId);
    expect(grants).toMatchObject([{ accountId, clientId: 'agent-client', access: 'read' }]);

    const usage = await readGrantedUsage(ctx, agent(), accountId);
    expect(usage).toMatchObject({ ok: true, value: { account: { id: accountId }, truncated: false } });
    if (usage.ok) expect(usage.value.pools[0]?.windows[0]?.usedPercent).toBe(30);
    expect(await listGrantedSubscriptions(ctx, agent())).toMatchObject({
      ok: true,
      value: { items: [{ id: accountId }] },
    });
    // The requester sees the decision and the account it was given.
    expect(await getAccessRequest(ctx, agent(), intent.id)).toMatchObject({
      ok: true,
      value: { status: 'approved', accountId },
    });

    // Another client of the same owner, and another owner, see nothing.
    expect(await readGrantedUsage(ctx, person('other-client', AGENT_SCOPES), accountId)).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(await readGrantedUsage(ctx, agent({ subject: OTHER }), accountId)).toEqual({
      ok: false,
      error: 'not_found',
    });
    // A delegated agent of the same client is served under the same grant; refresh needs its own.
    expect(await readGrantedUsage(ctx, agent({ kind: 'delegated', actors: ['agent-1'] }), accountId)).toMatchObject({
      ok: true,
    });
    expect(await authorizeAccount(ctx, agent(), accountId, 'refresh')).toMatchObject({ ok: false, error: 'not_found' });
    expect(await readGrantedUsage(ctx, agent(), accountId, { maxAgeSeconds: 0 })).toEqual({
      ok: false,
      error: 'invalid_request',
      field: 'maxAgeSeconds',
    });
  });

  it('never lets a client approve its own request or an agent token decide consent', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    const requested = await requestAccess(ctx, agent(), {
      kind: 'grant',
      provider: 'codex',
      accountId,
      access: ['read', 'diagnose'],
    });
    if (!requested.ok) throw new Error(requested.error);
    const id = requested.value.id;
    // The requester holds quota scopes: separation of duties.
    expect(await decideAccessRequest(ctx, person('agent-client', ALL), id, { approve: true })).toMatchObject({
      ok: false,
      error: 'separation_of_duties',
    });
    // A manage-only token of the requesting client itself.
    expect(
      await decideAccessRequest(ctx, person('agent-client', [SCOPES.subscriptionsManage]), id, { approve: true }),
    ).toEqual({ ok: false, error: 'self_approval' });
    // A token that invokes tools is an agent's, whatever else it holds.
    expect(
      await decideAccessRequest(ctx, person('console-client', [SCOPES.subscriptionsManage, SCOPES.mcpInvoke]), id, {
        approve: true,
      }),
    ).toMatchObject({ ok: false, error: 'separation_of_duties', scopes: ['mcp:invoke'] });
    // An agent acting for the person never holds manage.
    expect(
      await decideAccessRequest(ctx, consoleUser({ kind: 'delegated', actors: ['a'] }), id, { approve: true }),
    ).toMatchObject({ ok: false, error: 'principal_not_allowed' });
    // Another owner's console cannot see or decide it.
    expect(await reviewAccessRequest(ctx, consoleUser({ subject: OTHER }), id)).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(await decideAccessRequest(ctx, consoleUser({ subject: OTHER }), id, { approve: true })).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect((await listGrants(db, OWNER)).items).toEqual([]);
    // The owner's console reviews what was asked, without the session it is bound to.
    const review = await reviewAccessRequest(ctx, consoleUser(), id);
    expect(review).toMatchObject({ ok: true, value: { clientId: 'agent-client', access: ['read', 'diagnose'] } });
    expect(review.ok && 'sessionId' in review.value).toBe(false);
  });

  it('asks only for access the token could use; connecting needs manage, which an agent never holds', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    expect(
      await requestAccess(ctx, person('agent-client', [SCOPES.subscriptionsRead]), {
        kind: 'grant',
        provider: 'codex',
        accountId,
        access: ['read', 'refresh'],
      }),
    ).toEqual({ ok: false, error: 'insufficient_scope', scopes: ['subscriptions:refresh'] });
    expect(
      await requestAccess(ctx, agent({ kind: 'delegated', actors: ['a'] }), {
        kind: 'connect',
        provider: 'codex',
        access: ['read'],
      }),
    ).toEqual({ ok: false, error: 'insufficient_scope', scopes: ['subscriptions:manage'] });
    expect(
      await requestAccess(ctx, person('agent-client', ALL), { kind: 'connect', provider: 'codex', access: ['read'] }),
    ).toMatchObject({ ok: true, value: { kind: 'connect', status: 'pending', accountId: null } });
    // Another owner's account, a provider mismatch and malformed input grant nothing.
    const theirs = await reportedAccount(db, OTHER);
    const ask = (extra: Record<string, unknown>) =>
      requestAccess(ctx, agent(), { kind: 'grant', provider: 'codex', access: ['read'], ...extra });
    expect(await ask({ accountId: theirs.accountId })).toEqual({ ok: false, error: 'not_found' });
    expect(await ask({ accountId, provider: 'agy' })).toEqual({ ok: false, error: 'provider_mismatch' });
    expect(await ask({ access: [] })).toEqual({ ok: false, error: 'invalid_request', field: 'access' });
    expect(await ask({ access: ['manage'] })).toEqual({ ok: false, error: 'invalid_request', field: 'access' });
    expect(await ask({ access: ['constructor'] })).toEqual({ ok: false, error: 'invalid_request', field: 'access' });
    // Only a loopback listener or the gateway's own origin: the gateway cannot see the redirect URIs
    // a client registered, so any other host would make the decision page an open redirect.
    for (const redirectUri of [
      'javascript:alert(1)',
      'http://example.com/cb',
      'https://example.com/cb',
      'https://gw.test.example.com/cb',
      'http://gw.test/console',
      'https://user:pw@127.0.0.1/cb',
      'http://127.0.0.1:8765/cb#frag',
      `http://127.0.0.1/${'a'.repeat(2048)}`,
      'ftp://127.0.0.1/cb',
    ]) {
      expect(await ask({ redirectUri })).toEqual({ ok: false, error: 'invalid_request', field: 'redirectUri' });
    }
    for (const redirectUri of [
      'http://127.0.0.1:8765/cb',
      'http://localhost:3000/done',
      'https://[::1]:8443/cb',
      'https://gw.test/console/subscriptions?from=intent',
    ]) {
      expect(await ask({ redirectUri })).toMatchObject({ ok: true });
    }
  });

  it('compares a configured gateway origin by its normalized origin', () => {
    // A trailing slash, a path or an upper-case host in the configured value still names the origin.
    for (const configured of ['https://gw.test/', 'https://GW.test', 'https://gw.test:443/console/']) {
      expect(validRedirectUri('https://gw.test/console/subscriptions', [configured])).toBe(true);
    }
    expect(validRedirectUri('https://gw.test/console', ['https://gw.test.example.com/'])).toBe(false);
    expect(validRedirectUri('https://gw.test/console', ['http://gw.test/'])).toBe(false);
    expect(validRedirectUri('https://gw.test/console', ['not a url'])).toBe(false);
  });

  it('binds an intent to the owner, client and session, uses it once and lets it expire', async () => {
    const { db, ctx, clock } = await setup();
    const { accountId } = await reportedAccount(db);
    const requested = await requestAccess(ctx, agent(), {
      kind: 'grant',
      provider: 'codex',
      accountId,
      access: ['read'],
    });
    if (!requested.ok) throw new Error(requested.error);
    const id = requested.value.id;
    expect(requested.value.expiresAt).toBe(new Date(T0 + INTENT_TTL_SECONDS * 1000).toISOString());
    // Only the same client and session may follow it.
    for (const stranger of [
      agent({ grantId: 'grant-other-session' }),
      agent({ grantId: undefined }),
      person('other-client', AGENT_SCOPES),
      agent({ subject: OTHER }),
    ]) {
      expect(await getAccessRequest(ctx, stranger, id)).toEqual({ ok: false, error: 'not_found' });
    }

    expect(await decideAccessRequest(ctx, consoleUser(), id, { approve: true })).toMatchObject({ ok: true });
    // A replay, or a later denial, changes nothing.
    expect(await decideAccessRequest(ctx, consoleUser(), id, { approve: true })).toEqual({
      ok: false,
      error: 'already_decided',
    });
    expect(await decideAccessRequest(ctx, consoleUser(), id, { approve: false })).toEqual({
      ok: false,
      error: 'already_decided',
    });
    expect((await listGrants(db, OWNER)).items).toHaveLength(1);

    // An intent decided after it expired grants nothing.
    const late = await requestAccess(ctx, person('late-client', AGENT_SCOPES), {
      kind: 'grant',
      provider: 'codex',
      accountId,
      access: ['diagnose'],
    });
    if (!late.ok) throw new Error(late.error);
    clock.now = T0 + INTENT_TTL_SECONDS * 1000;
    expect(await decideAccessRequest(ctx, consoleUser(), late.value.id, { approve: true })).toEqual({
      ok: false,
      error: 'expired',
    });
    expect(await getAccessRequest(ctx, person('late-client', AGENT_SCOPES), late.value.id)).toMatchObject({
      ok: true,
      value: { status: 'expired' },
    });
    expect((await listGrants(db, OWNER)).items.map((grant) => grant.clientId)).toEqual(['agent-client']);

    // A denial grants nothing either.
    const denied = await requestAccess(ctx, agent(), {
      kind: 'grant',
      provider: 'codex',
      accountId,
      access: ['refresh'],
    });
    if (!denied.ok) throw new Error(denied.error);
    expect(await decideAccessRequest(ctx, consoleUser(), denied.value.id, { approve: false })).toMatchObject({
      ok: true,
      value: { intent: { status: 'denied' }, grants: [] },
    });
    expect(await authorizeAccount(ctx, agent(), accountId, 'refresh')).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('caps undecided intents per client within the cap per owner', async () => {
    const { db, ctx, clock } = await setup();
    const { accountId } = await reportedAccount(db);
    const ask = (clientId: string) =>
      requestAccess(ctx, person(clientId, AGENT_SCOPES), {
        kind: 'grant',
        provider: 'codex',
        accountId,
        access: ['read'],
      });
    // One client fills its own slots only; the others, and the owner's connect, still get theirs.
    for (let index = 0; index < MAX_PENDING_INTENTS_PER_CLIENT; index++)
      expect((await ask('agent-client')).ok).toBe(true);
    expect(await ask('agent-client')).toEqual({ ok: false, error: 'too_many_intents' });
    const clients = MAX_PENDING_INTENTS / MAX_PENDING_INTENTS_PER_CLIENT;
    for (let client = 1; client < clients; client++) {
      for (let index = 0; index < MAX_PENDING_INTENTS_PER_CLIENT; index++) {
        expect((await ask(`client-${client}`)).ok).toBe(true);
      }
    }
    // The owner's cap still holds across clients.
    expect(await ask('late-client')).toEqual({ ok: false, error: 'too_many_intents' });
    // Expired intents stop counting.
    clock.now = T0 + INTENT_TTL_SECONDS * 1000;
    expect((await ask('agent-client')).ok).toBe(true);
  });

  it('lets the owner choose the account for an open request, and checks the device the intent names', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db, OWNER, 'dev-a');
    const manual = await createAccount(db, OWNER, { provider: 'codex' }, T0);
    const requested = await requestAccess(ctx, person('agent-client', ALL), {
      kind: 'connect',
      provider: 'codex',
      access: ['read'],
      deviceId: 'dev-a',
    });
    if (!requested.ok) throw new Error(requested.error);
    const id = requested.value.id;
    expect(await decideAccessRequest(ctx, consoleUser(), id, { approve: true })).toEqual({
      ok: false,
      error: 'account_required',
    });
    // The named device reports for the other account, not this one.
    expect(await decideAccessRequest(ctx, consoleUser(), id, { approve: true, accountId: manual.id })).toEqual({
      ok: false,
      error: 'device_not_linked',
    });
    expect(await decideAccessRequest(ctx, consoleUser(), id, { approve: true, accountId })).toMatchObject({
      ok: true,
      value: { intent: { accountId, status: 'approved' }, grants: [{ accountId, access: 'read' }] },
    });

    const named = await requestAccess(ctx, agent(), {
      kind: 'grant',
      provider: 'codex',
      accountId,
      access: ['diagnose'],
    });
    if (!named.ok) throw new Error(named.error);
    expect(
      await decideAccessRequest(ctx, consoleUser(), named.value.id, { approve: true, accountId: manual.id }),
    ).toEqual({ ok: false, error: 'account_mismatch' });
  });

  it('revokes immediately: one grant, or every grant of one client, leaving other clients alone', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    const { grants } = await grantRead(ctx, accountId);
    const other = person('other-client', AGENT_SCOPES);
    await grantRead(ctx, accountId, other);
    const grantId = grants[0]?.id ?? '';

    // Another client cannot revoke (or learn about) the agent's grant.
    expect(await revokeSubscriptionGrant(ctx, other, grantId)).toEqual({ ok: false, error: 'not_found' });
    expect(await revokeSubscriptionClient(ctx, other, 'agent-client')).toEqual({
      ok: false,
      error: 'insufficient_scope',
      scopes: ['subscriptions:manage'],
    });
    // A client gives up its own grant; the next read is refused.
    expect(await revokeSubscriptionGrant(ctx, agent(), grantId)).toEqual({ ok: true, value: { revoked: true } });
    expect(await readGrantedUsage(ctx, agent(), accountId)).toEqual({ ok: false, error: 'not_found' });
    expect(await revokeSubscriptionGrant(ctx, agent(), grantId)).toEqual({ ok: false, error: 'not_found' });
    expect(await readGrantedUsage(ctx, other, accountId)).toMatchObject({ ok: true });

    // The owner revokes every grant of the other client at once.
    expect(await revokeSubscriptionClient(ctx, consoleUser(), 'other-client')).toEqual({
      ok: true,
      value: { revoked: 1 },
    });
    expect(await readGrantedUsage(ctx, other, accountId)).toEqual({ ok: false, error: 'not_found' });
    expect(await listGrantedSubscriptions(ctx, other)).toMatchObject({ ok: true, value: { items: [] } });
    // Another owner's console revokes nothing of this owner's.
    await grantRead(ctx, accountId);
    expect(await revokeSubscriptionClient(ctx, consoleUser({ subject: OTHER }), 'agent-client')).toEqual({
      ok: true,
      value: { revoked: 0 },
    });
    expect(await readGrantedUsage(ctx, agent(), accountId)).toMatchObject({ ok: true });
  });

  it('lets only the decision surface revoke another client’s grants, and leaks no grant count to anyone else', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    const other = person('other-client', AGENT_SCOPES);
    const { grants } = await grantRead(ctx, accountId, other);
    const otherGrant = grants[0]?.id ?? '';
    // An agent's token holding every subscription scope and tool invocation: `connect` makes this shape ordinary.
    const loaded = person('agent-client', [...ALL, SCOPES.mcpInvoke]);
    const forbidden = {
      ok: false,
      error: 'separation_of_duties',
      scopes: [...AGENT_SCOPES, SCOPES.subscriptionsReport, SCOPES.mcpInvoke],
    };
    // A foreign grant and a missing id answer alike, so the grant id says nothing about who holds it.
    expect(await revokeSubscriptionGrant(ctx, loaded, otherGrant)).toEqual({ ok: false, error: 'not_found' });
    expect(await revokeSubscriptionGrant(ctx, loaded, 'sg_missing')).toEqual({ ok: false, error: 'not_found' });
    // Naming a client with grants and one without answers the same refusal, never a count.
    expect(await revokeSubscriptionClient(ctx, loaded, 'other-client')).toEqual(forbidden);
    expect(await revokeSubscriptionClient(ctx, loaded, 'nobody-client')).toEqual(forbidden);
    // A person's manage-only token passes the token-shape rule; pinning the decider clients is what
    // narrows it further (next test, and the residual risk ADR 0005 records).
    expect(await revokeSubscriptionClient(ctx, consoleUser(), 'other-client')).toEqual({
      ok: true,
      value: { revoked: 1 },
    });
    await grantRead(ctx, accountId, other);
    expect(await readGrantedUsage(ctx, other, accountId)).toMatchObject({ ok: true });
    // The agent still gives up its own grants, with any subscription scope.
    await grantRead(ctx, accountId);
    expect(await revokeSubscriptionClient(ctx, loaded, 'agent-client')).toEqual({ ok: true, value: { revoked: 1 } });
    expect(await readGrantedUsage(ctx, other, accountId)).toMatchObject({ ok: true });
    const audit = (await auditRows(db)).filter((row) => row.action === 'gateway.subscription.client.revoke');
    expect(audit.filter((row) => row.outcome === 'denied')).toHaveLength(2);
  });

  it('pins the decision surface to the configured decider clients', async () => {
    const { db, ctx } = await setup(true, { deciderClientIds: ['console-client'] });
    const { accountId } = await reportedAccount(db);
    const { grants } = await grantRead(ctx, accountId);
    // A second client the agent controls, holding only `subscriptions:manage`, is refused once pinned.
    const second = person('second-agent-client', [SCOPES.subscriptionsManage]);
    const requested = await requestAccess(ctx, agent(), {
      kind: 'grant',
      provider: 'codex',
      accountId,
      access: ['diagnose'],
    });
    if (!requested.ok) throw new Error(requested.error);
    for (const result of [
      await reviewAccessRequest(ctx, second, requested.value.id),
      await decideAccessRequest(ctx, second, requested.value.id, { approve: true }),
      await revokeSubscriptionClient(ctx, second, 'agent-client'),
      await deleteSubscriptionAccount(ctx, second, accountId),
    ]) {
      expect(result).toEqual({ ok: false, error: 'separation_of_duties' });
    }
    expect(await revokeSubscriptionGrant(ctx, second, grants[0]?.id ?? '')).toEqual({ ok: false, error: 'not_found' });
    expect(await authorizeAccount(ctx, agent(), accountId, 'diagnose')).toMatchObject({ ok: false });
    expect(await decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: true })).toMatchObject({
      ok: true,
    });
    expect(await authorizeAccount(ctx, agent(), accountId, 'diagnose')).toMatchObject({ ok: true });
  });

  it('binds grants to the approved session: a revoked session regains nothing by signing in again', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    await grantRead(ctx, accountId);
    expect(await readGrantedUsage(ctx, agent(), accountId)).toMatchObject({ ok: true });
    // The person revokes the session at the authorization server; the client signs in again and its
    // tokens name a new grant. Tokens of the old session stop at their expiry (offline verification).
    const signedInAgain = agent({ grantId: 'grant-agent-client-2' });
    for (const caller of [signedInAgain, agent({ grantId: undefined })]) {
      expect(await readGrantedUsage(ctx, caller, accountId)).toEqual({ ok: false, error: 'not_found' });
      expect(await listGrantedSubscriptions(ctx, caller)).toMatchObject({ ok: true, value: { items: [] } });
      expect(await authorizeAccount(ctx, caller, accountId, 'read')).toEqual({ ok: false, error: 'not_found' });
    }
    // The new session gets access only through a new decision, without disturbing the other session's.
    await grantRead(ctx, accountId, signedInAgain);
    expect(await readGrantedUsage(ctx, signedInAgain, accountId)).toMatchObject({ ok: true });
    expect(await readGrantedUsage(ctx, agent(), accountId)).toMatchObject({ ok: true });
    expect((await listGrants(db, OWNER)).items).toHaveLength(2);
    // Client revocation ends every session of that client at once.
    expect(await revokeSubscriptionClient(ctx, consoleUser(), 'agent-client')).toEqual({
      ok: true,
      value: { revoked: 2 },
    });
    expect(await readGrantedUsage(ctx, signedInAgain, accountId)).toEqual({ ok: false, error: 'not_found' });
  });

  it('refuses late device writes after an unlink, and deletes an account with everything on it', async () => {
    const { db, ctx } = await setup();
    const { accountId, binding, key } = await reportedAccount(db);
    await grantRead(ctx, accountId);
    // Unlinking (device removal) needs the trusted surface.
    expect(await unlinkSubscriptionBinding(ctx, agent(), binding.id)).toMatchObject({
      ok: false,
      error: 'insufficient_scope',
    });
    const unlinked = await unlinkSubscriptionBinding(ctx, consoleUser(), binding.id);
    expect(unlinked).toMatchObject({ ok: true, value: { status: 'unlinked', generation: 2 } });
    // The device's write prepared at the old generation is refused, and its figures are gone.
    expect(await recordSnapshot(db, OWNER, binding.id, 1, snapshotOf(key, T0 + MINUTE, 90), T0 + MINUTE)).toEqual({
      ok: false,
      error: 'not_linked',
    });
    const read = await readGrantedUsage(ctx, agent(), accountId);
    expect(read.ok && read.value.pools).toEqual([]);
    expect(await linkSubscriptionBinding(ctx, consoleUser(), binding.id, accountId)).toMatchObject({
      ok: true,
      value: { status: 'linked', generation: 3 },
    });
    expect(await recordSnapshot(db, OWNER, binding.id, 2, snapshotOf(key, T0 + MINUTE, 90), T0 + MINUTE)).toEqual({
      ok: false,
      error: 'generation_mismatch',
    });

    const pending = await requestAccess(ctx, person('third-client', AGENT_SCOPES), {
      kind: 'grant',
      provider: 'codex',
      accountId,
      access: ['read'],
    });
    if (!pending.ok) throw new Error(pending.error);
    expect(await deleteSubscriptionAccount(ctx, agent(), accountId)).toMatchObject({ ok: false });
    expect(await deleteSubscriptionAccount(ctx, consoleUser({ subject: OTHER }), accountId)).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(await deleteSubscriptionAccount(ctx, consoleUser(), accountId)).toEqual({
      ok: true,
      value: { deleted: true },
    });
    expect(await readGrantedUsage(ctx, agent(), accountId)).toEqual({ ok: false, error: 'not_found' });
    expect((await listGrants(db, OWNER)).items).toEqual([]);
    expect(await getBinding(db, OWNER, binding.id)).toMatchObject({ status: 'unlinked', accountId: null });
    expect(await recordSnapshot(db, OWNER, binding.id, 3, snapshotOf(key, T0 + 2 * MINUTE, 95), T0)).toEqual({
      ok: false,
      error: 'not_linked',
    });
    expect(await decideAccessRequest(ctx, consoleUser(), pending.value.id, { approve: true })).toEqual({
      ok: false,
      error: 'already_decided',
    });
    expect(await deleteSubscriptionAccount(ctx, consoleUser(), accountId)).toEqual({ ok: false, error: 'not_found' });
    const remaining = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM subscription_pools WHERE owner = ?) AS pools,
           (SELECT COUNT(*) FROM subscription_window_samples WHERE owner = ?) AS samples`,
      )
      .bind(OWNER, OWNER)
      .first<{ pools: number; samples: number }>();
    expect(remaining).toEqual({ pools: 0, samples: 0 });
  });

  it('audits grants, revocations, links, unlinks, deletions and read decisions without secrets', async () => {
    const { db, ctx } = await setup();
    const { accountId, binding } = await reportedAccount(db);
    // An alias and a redirect target that would leak if they were recorded; built at runtime.
    const marker = ['state', 'value', 'kept', 'out'].join('-');
    await db
      .prepare('UPDATE subscription_accounts SET alias = ? WHERE owner = ? AND id = ?')
      .bind(`me@${marker}.example`, OWNER, accountId)
      .run();
    const requested = await requestAccess(ctx, agent(), {
      kind: 'grant',
      provider: 'codex',
      accountId,
      access: ['read'],
      redirectUri: `http://127.0.0.1:8765/cb?state=${marker}`,
    });
    if (!requested.ok) throw new Error(requested.error);
    const decided = await decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: true });
    if (!decided.ok) throw new Error(decided.error);
    await readGrantedUsage(ctx, agent(), accountId);
    await readGrantedUsage(ctx, person('other-client', AGENT_SCOPES), accountId);
    await unlinkSubscriptionBinding(ctx, consoleUser(), binding.id);
    await linkSubscriptionBinding(ctx, consoleUser(), binding.id, accountId);
    await revokeSubscriptionGrant(ctx, consoleUser(), decided.value.grants[0]?.id ?? '');
    await deleteSubscriptionAccount(ctx, consoleUser(), accountId);

    const rows = await auditRows(db);
    expect(rows.map((row) => [row.action, row.outcome, row.client_id])).toEqual([
      ['gateway.subscription.intent.create', 'success', 'agent-client'],
      ['gateway.subscription.consent.approve', 'success', 'console-client'],
      ['gateway.subscription.read', 'allowed', 'agent-client'],
      ['gateway.subscription.read', 'denied', 'other-client'],
      ['gateway.subscription.binding.unlink', 'success', 'console-client'],
      ['gateway.subscription.binding.link', 'success', 'console-client'],
      ['gateway.subscription.grant.revoke', 'success', 'console-client'],
      ['gateway.subscription.account.delete', 'success', 'console-client'],
    ]);
    expect(rows.every((row) => row.subject === OWNER)).toBe(true);
    expect(JSON.parse(rows[1]?.detail ?? '{}')).toMatchObject({
      intentId: requested.value.id,
      decision: 'approved',
      accountId,
      clientId: 'agent-client',
      access: 'read',
    });
    expect(JSON.parse(rows[0]?.detail ?? '{}')).toMatchObject({ redirect: true, device: false });
    const recorded = JSON.stringify(rows);
    expect(recorded).not.toContain(marker);
    expect(recorded).not.toContain('grant-agent-client');
    expect(recorded).not.toContain(ACCOUNT_KEY_PREFIX);
  });

  it('applies no change whose audit evidence cannot be stored', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    const requested = await requestAccess(ctx, agent(), {
      kind: 'grant',
      provider: 'codex',
      accountId,
      access: ['read'],
    });
    if (!requested.ok) throw new Error(requested.error);
    await db
      .prepare(
        `CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
         BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    await expect(decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: true })).rejects.toBeInstanceOf(
      AuditWriteError,
    );
    expect((await listGrants(db, OWNER)).items).toEqual([]);
    await db.prepare('DROP TRIGGER fail_audit').run();
    // The intent is still pending: the failed decision consumed nothing.
    expect(await decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: true })).toMatchObject({
      ok: true,
    });
  });

  it('disconnects an account only when the owner approves a disconnect intent, and never grants with one', async () => {
    const { db, ctx, clock } = await setup();
    const { accountId } = await reportedAccount(db);
    const manager = person('cli-client', [SCOPES.subscriptionsManage, SCOPES.subscriptionsRead]);
    // Only a person asks: a delegated agent is refused whatever its token holds.
    expect(
      await requestDisconnect(
        ctx,
        person('cli-client', [SCOPES.subscriptionsManage], { kind: 'delegated', actors: ['a'] }),
        accountId,
      ),
    ).toEqual({ ok: false, error: 'principal_not_allowed' });
    expect(await requestDisconnect(ctx, person('cli-client', [SCOPES.subscriptionsRead]), accountId)).toMatchObject({
      ok: false,
      error: 'insufficient_scope',
      scopes: [SCOPES.subscriptionsManage],
    });
    // Without a grant of its own on the account, the client learns nothing: the same not_found as a
    // missing id or another owner's, and no intent naming the provider.
    const foreign = (await reportedAccount(db, OTHER)).accountId;
    for (const id of [accountId, 'sa_missing', foreign]) {
      expect(await requestDisconnect(ctx, manager, id)).toEqual({ ok: false, error: 'not_found' });
    }
    expect((await listGrants(db, OWNER)).items).toEqual([]);
    await grantRead(ctx, accountId, manager);
    // The intent store refuses a disconnect that asks for access, names no account or names a device.
    for (const input of [
      { access: ['read'] as const, accountId, deviceId: null },
      { access: [] as const, accountId: null, deviceId: null },
      { access: [] as const, accountId, deviceId: 'dev-a' },
    ]) {
      await expect(
        createIntent(
          db,
          OWNER,
          {
            kind: 'disconnect',
            clientId: 'c',
            sessionId: null,
            provider: 'codex',
            redirectUri: null,
            ...input,
            access: [...input.access],
          },
          T0,
        ),
      ).rejects.toThrow();
    }

    // Denied or expired: the account stays.
    const denied = await requestDisconnect(ctx, manager, accountId);
    if (!denied.ok) throw new Error(denied.error);
    expect(denied.value).toMatchObject({ kind: 'disconnect', access: [], accountId, status: 'pending' });
    await decideAccessRequest(ctx, consoleUser(), denied.value.id, { approve: false });
    const late = await requestDisconnect(ctx, manager, accountId);
    if (!late.ok) throw new Error(late.error);
    clock.now += (INTENT_TTL_SECONDS + 1) * 1000;
    expect(await decideAccessRequest(ctx, consoleUser(), late.value.id, { approve: true })).toMatchObject({
      ok: false,
      error: 'expired',
    });
    expect((await listGrants(db, OWNER)).items.map((grant) => grant.clientId)).toEqual(['cli-client']);

    // Approved: the account and everything on it go, and no grant is written.
    const approved = await requestDisconnect(ctx, manager, accountId);
    if (!approved.ok) throw new Error(approved.error);
    expect(await decideAccessRequest(ctx, consoleUser(), approved.value.id, { approve: true })).toMatchObject({
      ok: true,
      value: { grants: [], deleted: true, intent: { status: 'approved' } },
    });
    expect(await requestDisconnect(ctx, manager, accountId)).toMatchObject({ ok: false, error: 'not_found' });
    expect(await getAccessRequest(ctx, manager, approved.value.id)).toMatchObject({
      ok: true,
      value: { status: 'approved' },
    });
  });

  it('finishes an approved disconnect whose deletion failed when the decision is repeated', async () => {
    const { db, ctx } = await setup();
    const { accountId } = await reportedAccount(db);
    const manager = person('cli-client', [SCOPES.subscriptionsManage, SCOPES.subscriptionsRead]);
    await grantRead(ctx, accountId, manager);
    const requested = await requestDisconnect(ctx, manager, accountId);
    if (!requested.ok) throw new Error(requested.error);
    // The approval commits; the deletion's batch fails with its audit record.
    await db
      .prepare(
        `CREATE TRIGGER fail_delete BEFORE INSERT ON audit_events
         WHEN NEW.action = 'gateway.subscription.account.delete' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    const failed = decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: true });
    await expect(failed).rejects.toBeInstanceOf(DisconnectIncompleteError);
    await expect(failed).rejects.toMatchObject({ applied: true, intentId: requested.value.id });
    expect(await getAccessRequest(ctx, manager, requested.value.id)).toMatchObject({
      ok: true,
      value: { status: 'approved' },
    });
    expect(await listGrantedSubscriptions(ctx, manager)).toMatchObject({
      ok: true,
      value: { items: [{ id: accountId }] },
    });
    // Repeating it while storage still fails changes nothing more and says so again.
    await expect(decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: true })).rejects.toBeInstanceOf(
      AuditWriteError,
    );
    await db.prepare('DROP TRIGGER fail_delete').run();
    // Denying an approved intent is a replay; only the same approval finishes it, and only once.
    expect(await decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: false })).toEqual({
      ok: false,
      error: 'already_decided',
    });
    expect(await decideAccessRequest(ctx, manager, requested.value.id, { approve: true })).toMatchObject({
      ok: false,
      error: 'separation_of_duties',
    });
    expect(await decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: true })).toMatchObject({
      ok: true,
      value: { deleted: true, grants: [], intent: { status: 'approved' } },
    });
    expect(await listGrantedSubscriptions(ctx, manager)).toMatchObject({ ok: true, value: { items: [] } });
    expect(await decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: true })).toEqual({
      ok: false,
      error: 'already_decided',
    });
    const actions = (await auditRows(db))
      .filter((row) => row.outcome === 'success')
      .map((row) => [row.action, JSON.parse(row.detail ?? '{}').intentId]);
    expect(actions.filter(([action]) => action === 'gateway.subscription.consent.approve').length).toBe(2);
    expect(actions.filter(([action]) => action === 'gateway.subscription.account.delete')).toEqual([
      ['gateway.subscription.account.delete', requested.value.id],
    ]);
  });

  it('binds every statement to the owner and stays within D1’s bound-value limit', async () => {
    const seen = { maxBound: 0 };
    const inner = openNodeSqlite();
    await ensureSchema(inner);
    const statements: string[] = [];
    const shaped = d1Shaped(inner, seen);
    const db: SqlDatabase = {
      prepare: (sql) => {
        statements.push(sql);
        return shaped.prepare(sql);
      },
      batch: (list) => shaped.batch(list),
    };
    const ctx: SubscriptionAccessContext = {
      db,
      audit: sqlAuditSink(db),
      enabled: true,
      now: () => T0,
      gatewayOrigins: [GATEWAY_ORIGIN],
      deciderClientIds: ['console-client'],
    };
    const { accountId, binding } = await reportedAccount(db);
    const requested = await requestAccess(ctx, person('agent-client', ALL), {
      kind: 'connect',
      provider: 'codex',
      access: ['read', 'refresh', 'diagnose'],
      deviceId: 'dev-a',
      redirectUri: `${GATEWAY_ORIGIN}/console/subscriptions`,
    });
    if (!requested.ok) throw new Error(requested.error);
    await reviewAccessRequest(ctx, consoleUser(), requested.value.id);
    const decided = await decideAccessRequest(ctx, consoleUser(), requested.value.id, { approve: true, accountId });
    expect(decided).toMatchObject({ ok: true });
    await getAccessRequest(ctx, person('agent-client', ALL), requested.value.id);
    await listGrantedSubscriptions(ctx, agent());
    await readGrantedUsage(ctx, agent(), accountId);
    await authorizeAccount(ctx, agent(), accountId, 'diagnose');
    await unlinkSubscriptionBinding(ctx, consoleUser(), binding.id);
    await linkSubscriptionBinding(ctx, consoleUser(), binding.id, accountId);
    if (decided.ok) await revokeSubscriptionGrant(ctx, agent(), decided.value.grants[0]?.id ?? '');
    await revokeSubscriptionClient(ctx, consoleUser(), 'agent-client');
    await diagnoseSubscription(ctx, agent(), accountId);
    const manager = person('cli-client', [SCOPES.subscriptionsManage, SCOPES.subscriptionsRead]);
    await grantRead(ctx, accountId, manager);
    const disconnect = await requestDisconnect(ctx, manager, accountId);
    if (!disconnect.ok) throw new Error(disconnect.error);
    expect(await decideAccessRequest(ctx, consoleUser(), disconnect.value.id, { approve: true })).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
    await deleteSubscriptionAccount(ctx, consoleUser(), accountId);
    const own = [...new Set(statements)].filter((sql) => /subscription_/.test(sql));
    expect(own.length).toBeGreaterThan(15);
    for (const sql of own) {
      expect(unscopedReferences(sql), sql).toEqual([]);
      expect(sql, sql).not.toMatch(/IN \(\?/);
    }
    expect(seen.maxBound).toBeLessThanOrEqual(100);
  });
});

describe('consent decision races', () => {
  /** A commit that lets `race` change the database between the decision's reads and its batch. */
  const racing =
    (db: SqlDatabase, race: () => Promise<unknown>): ChangeCommit =>
    async (statements, facts) => {
      await race();
      return plainCommit(db)(statements, facts);
    };

  async function pendingIntent(db: SqlDatabase, accountId: string, deviceId: string | null = null) {
    const created = await createIntent(
      db,
      OWNER,
      {
        kind: 'grant',
        clientId: 'agent-client',
        sessionId: 'grant-agent-client',
        provider: 'codex',
        accountId,
        access: ['read', 'diagnose'],
        deviceId,
        redirectUri: null,
      },
      T0,
    );
    if (!created.ok) throw new Error(created.error);
    return created.intent.id;
  }

  it('refuses an access request that names a reserved gateway device id', async () => {
    const { db } = await setup();
    const accountId = (await reportedAccount(db, OWNER)).accountId;
    await expect(pendingIntent(db, accountId, 'gw-sc_reserved')).rejects.toThrow(SubscriptionStoreInputError);
    expect(await pendingIntent(db, accountId, 'dev-a')).toMatch(/\S/);
  });

  it('grants nothing when the account is deleted between the checks and the batch', async () => {
    const { db } = await setup();
    const { accountId } = await reportedAccount(db);
    const id = await pendingIntent(db, accountId);
    const removeRow = () =>
      db.prepare('DELETE FROM subscription_accounts WHERE owner = ? AND id = ?').bind(OWNER, accountId).run();
    expect(await decideIntent(db, OWNER, id, { approve: true }, T0, racing(db, removeRow))).toEqual({
      ok: false,
      error: 'conflict',
    });
    expect((await listGrants(db, OWNER)).items).toEqual([]);
  });

  it('grants nothing when the account deletion denies the intent in between', async () => {
    const { db } = await setup();
    const { accountId } = await reportedAccount(db);
    const id = await pendingIntent(db, accountId);
    const remove = () => deleteAccount(db, OWNER, accountId, T0);
    expect(await decideIntent(db, OWNER, id, { approve: true }, T0, racing(db, remove))).toEqual({
      ok: false,
      error: 'already_decided',
    });
    expect((await listGrants(db, OWNER)).items).toEqual([]);
  });

  it('grants nothing when the named device is unlinked in between', async () => {
    const { db } = await setup();
    const { accountId, binding } = await reportedAccount(db);
    const id = await pendingIntent(db, accountId, 'dev-a');
    const unlink = () => unlinkBinding(db, OWNER, binding.id, T0);
    expect(await decideIntent(db, OWNER, id, { approve: true }, T0, racing(db, unlink))).toEqual({
      ok: false,
      error: 'conflict',
    });
    expect((await listGrants(db, OWNER)).items).toEqual([]);
  });

  it('grants nothing when another decision lands in between', async () => {
    const { db } = await setup();
    const { accountId } = await reportedAccount(db);
    const id = await pendingIntent(db, accountId);
    const deny = () => decideIntent(db, OWNER, id, { approve: false }, T0);
    expect(await decideIntent(db, OWNER, id, { approve: true }, T0, racing(db, deny))).toEqual({
      ok: false,
      error: 'already_decided',
    });
    expect((await listGrants(db, OWNER)).items).toEqual([]);
    // The concurrent denial is the decision that stands.
    const stored = await db
      .prepare('SELECT status FROM subscription_intents WHERE owner = ? AND id = ?')
      .bind(OWNER, id)
      .first<{ status: string }>();
    expect(stored).toEqual({ status: 'denied' });
  });

  it('grants nothing when a concurrent approval wins, and writes its grants once', async () => {
    const { db } = await setup();
    const { accountId } = await reportedAccount(db);
    const id = await pendingIntent(db, accountId);
    const approve = () => decideIntent(db, OWNER, id, { approve: true }, T0);
    expect(await decideIntent(db, OWNER, id, { approve: true }, T0, racing(db, approve))).toEqual({
      ok: false,
      error: 'already_decided',
    });
    expect((await listGrants(db, OWNER)).items.map((grant) => grant.access).sort()).toEqual(['diagnose', 'read']);
  });
});

describe('migration 0031_subscription_intents', () => {
  it('only adds a table, a defaulted column and indexes, so a rollback to an older build keeps working', () => {
    const migration = MIGRATIONS.find((candidate) => candidate.id === '0031_subscription_intents');
    expect(migration).toBeDefined();
    expect(migration?.statements.join('\n')).not.toMatch(/\b(ALTER|DROP|DELETE|UPDATE)\b/i);
    expect(migration?.columns).toEqual([
      { table: 'subscription_grants', column: 'session_id', definition: "TEXT NOT NULL DEFAULT ''" },
    ]);
    // The only removal is the grants' old uniqueness index, replaced by one that adds the session.
    const after = migration?.after ?? [];
    expect(after.filter((sql) => /\b(ALTER|DROP|DELETE|UPDATE)\b/i.test(sql))).toEqual([
      'DROP INDEX IF EXISTS subscription_grants_active',
    ]);
  });

  it('deduplicates a grant written without a session, as an older build writes it, exactly as before', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const account = await createAccount(db, OWNER, { provider: 'codex' }, T0);
    const insert = (id: string) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO subscription_grants (owner, id, account_id, client_id, access, created_at, revoked_at)
           VALUES (?, ?, ?, 'client-a', 'read', ?, NULL)`,
        )
        .bind(OWNER, id, account.id, T0)
        .run();
    await insert('sg_first');
    await insert('sg_second');
    expect((await listGrants(db, OWNER)).items.map((grant) => grant.id)).toEqual(['sg_first']);
  });
});
