import { describe, expect, it } from 'vitest';
import type { GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import type { SubscriptionRefreshPort } from '../../src/subscriptions/refresh-port.js';
import { ACCOUNT_KEY_PREFIX, validateSnapshot } from '../../src/subscriptions/snapshot.js';
import {
  createAccount,
  grantAccess,
  recordSnapshot,
  registerBinding,
} from '../../src/subscriptions/subscription-store.js';
import {
  auditRows,
  CONSOLE_CLIENT_ID,
  countingDatabase,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  SUBSCRIPTIONS_ON,
} from './gateway-harness.js';

/**
 * The owner's decision surface under /api/v1/subscriptions/owner: the console reads the owner's
 * own accounts, devices, grants and intents and decides, links, unlinks, revokes and deletes, all
 * behind the decider gate (subscriptions:manage without quota, report or invoke scopes, through the
 * pinned console client).
 */

const OWNER = 'user-1';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const MINUTE = 60_000;
const CONSOLE_SCOPES = 'subscriptions:manage mcp:manage observability:read';
const AGENT_SESSION = { grant_id: 'agent-session-1' };

/** A synthetic keyed digest built at runtime, so no token-shaped literal lands in the repository. */
const digest = (seed: string) => `${ACCOUNT_KEY_PREFIX}${seed}${'A'.repeat(43 - seed.length)}`;

async function reportedAccount(db: SqlDatabase, seed: string, groups = ['default']) {
  const key = digest(seed);
  const binding = await registerBinding(
    db,
    OWNER,
    {
      deviceId: `dev-${seed}`,
      provider: 'codex',
      integration: 'codex_app_server',
      sourceKind: 'device',
      identityKey: key,
    },
    T0,
  );
  const snapshot = validateSnapshot({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: key,
    source: { kind: 'device', integration: 'codex_app_server' },
    observedAt: new Date(T0).toISOString(),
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
  const recorded = await recordSnapshot(db, OWNER, binding.id, binding.generation, snapshot, T0);
  expect(recorded.ok).toBe(true);
  return { accountId: binding.accountId as string, bindingId: binding.id };
}

async function setup(app: Parameters<typeof createGatewayHarness>[2] = {}, options: GatewayModuleOptions = {}) {
  const clock = { now: T0 + 5 * MINUTE };
  const h = await createGatewayHarness({ ...SUBSCRIPTIONS_ON }, { now: () => clock.now, ...options }, app);
  await ensureSchema(h.db);
  const decider = await h.token(CONSOLE_SCOPES, OWNER, CONSOLE_CLIENT_ID, { grant_id: 'console-session' });
  const agent = await h.token('subscriptions:read subscriptions:manage', OWNER, 'agent', AGENT_SESSION);
  return { ...h, clock, decider, agent };
}

describe('subscription owner surface: the decider gate', () => {
  it('refuses a quota, report or invoke scope, another client, a delegated token and the flag off', async () => {
    const h = await setup();
    await reportedAccount(h.db, 'acct1');
    expect((await h.api('GET', '/subscriptions/owner/usage', h.decider)).status).toBe(200);
    for (const extra of [
      'subscriptions:read',
      'subscriptions:refresh',
      'subscriptions:diagnose',
      'subscriptions:report',
      'mcp:invoke',
    ]) {
      const token = await h.token(`${CONSOLE_SCOPES} ${extra}`, OWNER, CONSOLE_CLIENT_ID);
      const res = await h.api('GET', '/subscriptions/owner/usage', token);
      expect(res.status, extra).toBe(403);
      expect(res.json.error, extra).toBe('separation_of_duties');
    }
    const other = await h.token(CONSOLE_SCOPES, OWNER, 'some-other-app');
    expect((await h.api('GET', '/subscriptions/owner/grants', other)).json.error).toBe('separation_of_duties');
    // An agent acting for the owner (a delegated token) is never a decider, even through the console client.
    const delegated = await h.issuer.sign({
      sub: OWNER,
      client_id: CONSOLE_CLIENT_ID,
      scope: CONSOLE_SCOPES,
      act: { sub: 'bot' },
    });
    const byAgent = await h.api('GET', '/subscriptions/owner/usage', delegated);
    expect(byAgent.status).toBe(403);
    expect(byAgent.json.error).toBe('principal_not_allowed');
    const noManage = await h.token('mcp:manage', OWNER, CONSOLE_CLIENT_ID);
    expect((await h.api('GET', '/subscriptions/owner/intents', noManage)).json.error).toBe('insufficient_scope');
    const off = await createGatewayHarness({});
    const offToken = await off.token(CONSOLE_SCOPES, OWNER, CONSOLE_CLIENT_ID);
    expect((await off.api('GET', '/subscriptions/owner/usage', offToken)).json.error).toBe('subscriptions_disabled');
  });

  it("shows another owner's account as not found, identical to a missing id", async () => {
    const h = await setup();
    const { accountId } = await reportedAccount(h.db, 'acct1');
    const stranger = await h.token(CONSOLE_SCOPES, 'user-2', CONSOLE_CLIENT_ID);
    const theirs = await h.api('GET', `/subscriptions/owner/accounts/${accountId}`, stranger);
    const missing = await h.api('GET', '/subscriptions/owner/accounts/sa_missing', h.decider);
    expect(theirs.status).toBe(404);
    expect(theirs.json).toEqual(missing.json);
    // A malformed id never reaches the service.
    expect((await h.api('GET', '/subscriptions/owner/accounts/%2E%2E', h.decider)).status).toBe(404);
  });
});

describe('subscription owner surface: reads', () => {
  it("lists the owner's accounts with stored quota, devices and grants, no grant needed", async () => {
    const h = await setup();
    const { accountId, bindingId } = await reportedAccount(h.db, 'acct1', ['default', 'gpt-5']);
    await grantAccess(h.db, OWNER, { accountId, clientId: 'agent', access: 'read', sessionId: 's1' }, T0);
    const usage = await h.api('GET', '/subscriptions/owner/usage?maxAgeSeconds=3600', h.decider);
    expect(usage.status).toBe(200);
    expect(usage.json.maxAgeSeconds).toBe(3600);
    expect(usage.json.accounts).toHaveLength(1);
    const pools = usage.json.accounts[0].pools as { group: string; windows: { remainingPercent: number }[] }[];
    expect(pools.map((pool) => pool.group).sort()).toEqual(['default', 'gpt-5']);
    expect(pools[0]?.windows[0]?.remainingPercent).toBe(70);

    const account = await h.api('GET', `/subscriptions/owner/accounts/${accountId}`, h.decider);
    expect(account.status).toBe(200);
    expect(account.json.usage.account).toMatchObject({ id: accountId, provider: 'codex', plan: 'pro' });
    expect(account.json.bindings).toMatchObject([{ id: bindingId, deviceId: 'dev-acct1', status: 'linked' }]);
    expect(account.json.grants).toMatchObject([{ accountId, clientId: 'agent', access: 'read' }]);
    expect(account.json.truncated).toBe(false);

    expect((await h.api('GET', '/subscriptions/owner/bindings', h.decider)).json.bindings).toHaveLength(1);
    expect((await h.api('GET', '/subscriptions/owner/grants', h.decider)).json.grants).toHaveLength(1);
    // Unknown query fields are refused, naming the field only.
    const bad = await h.api('GET', '/subscriptions/owner/usage?limit=11', h.decider);
    expect(bad.status).toBe(400);
    expect(bad.json.message).toContain('limit');
    // The provider filter narrows the page to one provider's accounts.
    const codex = await h.api('GET', '/subscriptions/owner/usage?provider=codex', h.decider);
    expect(codex.json.accounts).toHaveLength(1);
    const other = await h.api('GET', '/subscriptions/owner/usage?provider=claude', h.decider);
    expect(other.json.accounts).toEqual([]);
    expect((await h.api('GET', '/subscriptions/owner/usage?provider=Bad!', h.decider)).status).toBe(400);
    // Reads are recorded with counts only.
    const reads = await auditRows(h, 'gateway.subscription.owner.read');
    expect(reads.length).toBeGreaterThan(0);
    expect(JSON.stringify(reads)).not.toContain('pro');
  });

  it('keeps a full usage page inside the D1 query budget of one invocation', async () => {
    let counter: ReturnType<typeof countingDatabase>['counter'] | undefined;
    const h = await setup({
      wrapDb: (db) => {
        const counted = countingDatabase(db);
        counter = counted.counter;
        return counted.db;
      },
    });
    for (let i = 0; i < 10; i++) await reportedAccount(h.db, `acct${i}`);
    if (!counter) throw new Error('no counter');
    // Measured cold: the token check and the gateway load count too.
    const before = counter.executed;
    const usage = await h.api('GET', '/subscriptions/owner/usage', h.decider);
    expect(usage.json.accounts).toHaveLength(10);
    expect(counter.executed - before).toBeLessThan(FREE_D1_QUERIES_PER_INVOCATION);
  });
});

describe('subscription owner surface: consent decisions', () => {
  async function ask(h: Awaited<ReturnType<typeof setup>>, body: Record<string, unknown>) {
    const asked = await h.api('POST', '/subscriptions/intents', h.agent, body);
    expect(asked.status).toBe(201);
    return asked.json.intent.id as string;
  }

  it('lists, reviews and approves a grant intent, and continues only to the stored loopback target', async () => {
    const h = await setup();
    const { accountId } = await reportedAccount(h.db, 'acct1');
    const id = await ask(h, { provider: 'codex', redirectUri: 'http://127.0.0.1:8765/done' });
    const listed = await h.api('GET', '/subscriptions/owner/intents', h.decider);
    expect(listed.json.intents).toMatchObject([{ id, kind: 'grant', clientId: 'agent', status: 'pending' }]);
    const review = await h.api('GET', `/subscriptions/owner/intents/${id}`, h.decider);
    expect(review.status).toBe(200);
    expect(review.json.account).toBeNull();
    expect(review.json.candidates).toMatchObject([{ id: accountId }]);
    // Approving needs the account when the intent names none.
    const missing = await h.api('POST', `/subscriptions/owner/intents/${id}/decision`, h.decider, { approve: true });
    expect(missing.json.error).toBe('account_required');
    const approved = await h.api('POST', `/subscriptions/owner/intents/${id}/decision`, h.decider, {
      approve: true,
      accountId,
    });
    expect(approved.status).toBe(200);
    expect(approved.json).toMatchObject({
      intent: { status: 'approved', accountId },
      grants: [{ clientId: 'agent', access: 'read' }],
      deleted: false,
      continueUrl: 'http://127.0.0.1:8765/done',
    });
    // The agent's session now reads the account; a replay grants nothing more.
    expect((await h.api('GET', '/subscriptions', h.agent)).json.accounts).toMatchObject([{ id: accountId }]);
    const replay = await h.api('POST', `/subscriptions/owner/intents/${id}/decision`, h.decider, { approve: false });
    expect(replay.json.error).toBe('already_decided');
    expect((await h.api('GET', '/subscriptions/owner/intents', h.decider)).json.intents).toEqual([]);
  });

  it('answers an expired intent as expired, and a denied one grants nothing', async () => {
    const h = await setup();
    await reportedAccount(h.db, 'acct1');
    const id = await ask(h, { provider: 'codex' });
    const denied = await ask(h, { provider: 'codex' });
    const no = await h.api('POST', `/subscriptions/owner/intents/${denied}/decision`, h.decider, { approve: false });
    expect(no.json).toMatchObject({ intent: { status: 'denied' }, grants: [], continueUrl: null });
    h.clock.now += 11 * MINUTE;
    const review = await h.api('GET', `/subscriptions/owner/intents/${id}`, h.decider);
    expect(review.json.intent.status).toBe('expired');
    expect(review.json.candidates).toEqual([]);
    const late = await h.api('POST', `/subscriptions/owner/intents/${id}/decision`, h.decider, { approve: true });
    expect(late.status).toBe(409);
    expect(late.json.error).toBe('expired');
  });

  it('refuses the asking client its own intent', async () => {
    const h = await setup();
    await reportedAccount(h.db, 'acct1');
    // A token of the pinned console client that holds a quota scope asks; the console cannot decide it.
    const asker = await h.token('subscriptions:read', OWNER, CONSOLE_CLIENT_ID, { grant_id: 'other-session' });
    const asked = await h.api('POST', '/subscriptions/intents', asker, { provider: 'codex' });
    expect(asked.status).toBe(201);
    const review = await h.api('GET', `/subscriptions/owner/intents/${asked.json.intent.id}`, h.decider);
    expect(review.json.error).toBe('self_approval');
  });

  it('deletes the account on an approved disconnect, and reports a deletion that did not commit', async () => {
    const h = await setup();
    const { accountId } = await reportedAccount(h.db, 'acct1');
    await grantAccess(
      h.db,
      OWNER,
      { accountId, clientId: 'agent', access: 'read', sessionId: AGENT_SESSION.grant_id },
      T0,
    );
    const asked = await h.api('POST', `/subscriptions/${accountId}/disconnect`, h.agent, {});
    expect(asked.status).toBe(201);
    const id = asked.json.intent.id as string;
    const review = await h.api('GET', `/subscriptions/owner/intents/${id}`, h.decider);
    expect(review.json).toMatchObject({ intent: { kind: 'disconnect' }, account: { id: accountId } });
    await h.db
      .prepare(
        `CREATE TRIGGER fail_delete BEFORE INSERT ON audit_events
         WHEN NEW.action = 'gateway.subscription.account.delete' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    expect(review.json.unfinishedDisconnect).toBe(false);
    const failed = await h.api('POST', `/subscriptions/owner/intents/${id}/decision`, h.decider, { approve: true });
    expect(failed.status).toBe(503);
    expect(failed.json.error).toBe('disconnect_incomplete');
    await h.db.prepare('DROP TRIGGER fail_delete').run();
    // After a reload the page reads the intent again: approved, its account still there, so it can be
    // finished; the overview lists it too, even once it would have expired.
    h.clock.now += 11 * MINUTE;
    const again = await h.api('GET', `/subscriptions/owner/intents/${id}`, h.decider);
    expect(again.json).toMatchObject({
      intent: { kind: 'disconnect', status: 'approved' },
      account: { id: accountId },
      unfinishedDisconnect: true,
    });
    const open = await h.api('GET', '/subscriptions/owner/intents', h.decider);
    expect(open.json.intents).toMatchObject([{ id, kind: 'disconnect', status: 'approved' }]);
    // Creating another intent days later prunes old intents but keeps this unfinished one.
    h.clock.now += 2 * 24 * 60 * MINUTE;
    expect((await h.api('POST', '/subscriptions/intents', h.agent, { provider: 'codex' })).status).toBe(201);
    const kept = await h.api('GET', `/subscriptions/owner/intents/${id}`, h.decider);
    expect(kept.json).toMatchObject({ intent: { status: 'approved' }, unfinishedDisconnect: true });
    const finished = await h.api('POST', `/subscriptions/owner/intents/${id}/decision`, h.decider, { approve: true });
    expect(finished.status).toBe(200);
    expect(finished.json.deleted).toBe(true);
    expect((await h.api('GET', `/subscriptions/owner/accounts/${accountId}`, h.decider)).status).toBe(404);
    // The intent's own deletion record is written, and the finished intent leaves the list.
    expect(await auditRows(h, 'gateway.subscription.account.delete')).toHaveLength(1);
    const done = await h.api('GET', `/subscriptions/owner/intents/${id}`, h.decider);
    expect(done.json).toMatchObject({ account: null, unfinishedDisconnect: false });
    expect(
      (await h.api('GET', '/subscriptions/owner/intents', h.decider)).json.intents.filter(
        (intent: { id: string }) => intent.id === id,
      ),
    ).toEqual([]);
  });
});

describe('subscription owner surface: changes', () => {
  it('unlinks and links a device again, revokes a grant and a client, refreshes and deletes', async () => {
    const h = await setup();
    const { accountId, bindingId } = await reportedAccount(h.db, 'acct1');
    await grantAccess(h.db, OWNER, { accountId, clientId: 'agent', access: 'read', sessionId: 's1' }, T0);
    await grantAccess(h.db, OWNER, { accountId, clientId: 'agent', access: 'refresh', sessionId: 's1' }, T0);
    await grantAccess(h.db, OWNER, { accountId, clientId: 'other', access: 'read', sessionId: 's2' }, T0);

    const unlinked = await h.api('POST', `/subscriptions/owner/bindings/${bindingId}/unlink`, h.decider, {
      expectedGeneration: 1,
    });
    expect(unlinked.status).toBe(200);
    expect(unlinked.json.binding).toMatchObject({ status: 'unlinked', accountId: null });
    // A stale generation is a conflict and changes nothing.
    const stale = await h.api('POST', `/subscriptions/owner/bindings/${bindingId}/link`, h.decider, {
      accountId,
      expectedGeneration: 1,
    });
    expect(stale.json.error).toBe('conflict');
    const linked = await h.api('POST', `/subscriptions/owner/bindings/${bindingId}/link`, h.decider, {
      accountId,
      expectedGeneration: unlinked.json.binding.generation,
    });
    expect(linked.json.binding).toMatchObject({ status: 'linked', accountId });

    const grants = (await h.api('GET', '/subscriptions/owner/grants', h.decider)).json.grants as {
      id: string;
      clientId: string;
    }[];
    const otherGrant = grants.find((grant) => grant.clientId === 'other');
    const revoked = await h.api('POST', `/subscriptions/owner/grants/${otherGrant?.id}/revoke`, h.decider, {});
    expect(revoked.json).toEqual({ revoked: true });
    const client = await h.api('POST', '/subscriptions/owner/clients/revoke', h.decider, { clientId: 'agent' });
    expect(client.json).toEqual({ revoked: 2 });
    expect((await h.api('GET', '/subscriptions/owner/grants', h.decider)).json.grants).toEqual([]);

    const refreshed = await h.api('POST', `/subscriptions/owner/accounts/${accountId}/refresh`, h.decider, {});
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.accountId).toBe(accountId);
    expect(['requested', 'offline', 'coalesced']).toContain(refreshed.json.status);

    // Every change names only its own fields.
    const extra = await h.api('POST', `/subscriptions/owner/accounts/${accountId}/delete`, h.decider, { force: true });
    expect(extra.status).toBe(400);
    const deleted = await h.api('POST', `/subscriptions/owner/accounts/${accountId}/delete`, h.decider, {});
    expect(deleted.json).toEqual({ deleted: true });
    expect((await h.api('GET', '/subscriptions/owner/usage', h.decider)).json.accounts).toEqual([]);
    expect(await auditRows(h, 'gateway.subscription.account.delete')).toHaveLength(1);
  });
});

describe('subscription owner surface: account list', () => {
  it("pages through every one of the owner's accounts of a provider, without quota reads", async () => {
    const h = await setup();
    for (let i = 0; i < 12; i++) await createAccount(h.db, OWNER, { provider: 'codex', alias: `a${i}` }, T0 + i);
    await createAccount(h.db, OWNER, { provider: 'claude' }, T0);
    await createAccount(h.db, 'user-2', { provider: 'codex' }, T0);
    const first = await h.api('GET', '/subscriptions/owner/accounts?provider=codex&limit=10', h.decider);
    expect(first.status).toBe(200);
    expect(first.json.accounts).toHaveLength(10);
    expect(first.json.nextOffset).toBe(10);
    const second = await h.api('GET', '/subscriptions/owner/accounts?provider=codex&limit=10&offset=10', h.decider);
    expect(second.json.accounts).toHaveLength(2);
    expect(second.json.nextOffset).toBeNull();
    const all = [...first.json.accounts, ...second.json.accounts] as { provider: string; alias: string }[];
    expect(all.every((account) => account.provider === 'codex')).toBe(true);
    expect(new Set(all.map((account) => account.alias)).size).toBe(12);
    // Without a provider every account of the owner is listed, and only the owner's.
    expect((await h.api('GET', '/subscriptions/owner/accounts', h.decider)).json.accounts).toHaveLength(13);
    expect((await h.api('GET', '/subscriptions/owner/accounts?limit=101', h.decider)).status).toBe(400);
    const agent = await h.api('GET', '/subscriptions/owner/accounts', h.agent);
    expect(agent.status).toBe(403);
  });
});

describe('subscription owner surface: change routes', () => {
  /** Every change the console sends, with a well-formed id and body, for the given fixtures. */
  function changes(ids: {
    accountId: string;
    bindingId: string;
    grantId: string;
    intentId: string;
    pairingId: string;
  }) {
    return [
      ['POST', `/subscriptions/owner/intents/${ids.intentId}/decision`, { approve: false }],
      ['POST', `/subscriptions/owner/accounts/${ids.accountId}/refresh`, {}],
      ['POST', `/subscriptions/owner/accounts/${ids.accountId}/delete`, {}],
      ['POST', `/subscriptions/owner/bindings/${ids.bindingId}/link`, { accountId: ids.accountId }],
      ['POST', `/subscriptions/owner/bindings/${ids.bindingId}/unlink`, {}],
      ['POST', `/subscriptions/owner/grants/${ids.grantId}/revoke`, {}],
      ['POST', '/subscriptions/owner/clients/revoke', { clientId: 'agent' }],
      ['POST', `/subscriptions/devices/pairings/${ids.pairingId}/decision`, { approve: false }],
      ['DELETE', `/subscriptions/devices/pairings/${ids.pairingId}`, undefined],
    ] as const;
  }

  async function fixtures(h: Awaited<ReturnType<typeof setup>>) {
    const { accountId, bindingId } = await reportedAccount(h.db, 'acct1');
    await grantAccess(h.db, OWNER, { accountId, clientId: 'agent', access: 'read', sessionId: 's1' }, T0);
    const grants = (await h.api('GET', '/subscriptions/owner/grants', h.decider)).json.grants as { id: string }[];
    const intent = await h.api('POST', '/subscriptions/intents', h.agent, { provider: 'codex' });
    return {
      accountId,
      bindingId,
      grantId: grants[0]?.id as string,
      intentId: intent.json.intent.id as string,
      pairingId: `sd_${'A'.repeat(22)}`,
    };
  }

  it('refuses every change to a quota-scoped, other-client or delegated token, and changes nothing', async () => {
    // Every attempt is charged to the owner's limit first; raise it so the gate answers each one.
    const h = await setup({}, { rateLimits: { api_mutation: [{ windowMs: MINUTE, limit: 1000 }] } });
    const ids = await fixtures(h);
    const refused = [
      [await h.token(`${CONSOLE_SCOPES} subscriptions:diagnose`, OWNER, CONSOLE_CLIENT_ID), 'separation_of_duties'],
      [await h.token(`${CONSOLE_SCOPES} subscriptions:read`, OWNER, CONSOLE_CLIENT_ID), 'separation_of_duties'],
      [await h.token(CONSOLE_SCOPES, OWNER, 'some-other-app'), 'separation_of_duties'],
      [
        await h.issuer.sign({ sub: OWNER, client_id: CONSOLE_CLIENT_ID, scope: CONSOLE_SCOPES, act: { sub: 'bot' } }),
        'principal_not_allowed',
      ],
    ] as const;
    const grantRevoke = `/subscriptions/owner/grants/${ids.grantId}/revoke`;
    for (const [token, error] of refused) {
      for (const [method, path, body] of changes(ids)) {
        const res = await h.api(method, path, token, body);
        // A client may give up only its own grant; another client's grant is not found to it, so a
        // grant id says nothing about which client holds it (subscription-access.ts).
        const expected = path === grantRevoke ? [404, 'not_found'] : [403, error];
        expect([res.status, res.json.error], `${method} ${path}`).toEqual(expected);
      }
    }
    // Nothing changed: the account, its binding, the grant and the intent are all as they were.
    const account = await h.api('GET', `/subscriptions/owner/accounts/${ids.accountId}`, h.decider);
    expect(account.json.bindings).toMatchObject([{ id: ids.bindingId, status: 'linked' }]);
    expect(account.json.grants).toMatchObject([{ id: ids.grantId }]);
    const intent = await h.api('GET', `/subscriptions/owner/intents/${ids.intentId}`, h.decider);
    expect(intent.json.intent.status).toBe('pending');
  });

  it("answers another owner's id, a missing id and a malformed id with the same 404", async () => {
    const h = await setup();
    const ids = await fixtures(h);
    const stranger = await h.token(CONSOLE_SCOPES, 'user-2', CONSOLE_CLIENT_ID, { grant_id: 'stranger-session' });
    type Route = readonly [name: string, path: (id: string) => string, body: object, owned: string];
    const routes: Route[] = [
      ['refresh', (id) => `/subscriptions/owner/accounts/${id}/refresh`, {}, ids.accountId],
      ['delete', (id) => `/subscriptions/owner/accounts/${id}/delete`, {}, ids.accountId],
      ['link', (id) => `/subscriptions/owner/bindings/${id}/link`, { accountId: ids.accountId }, ids.bindingId],
      ['unlink', (id) => `/subscriptions/owner/bindings/${id}/unlink`, {}, ids.bindingId],
      ['revoke', (id) => `/subscriptions/owner/grants/${id}/revoke`, {}, ids.grantId],
    ];
    for (const [name, path, body, owned] of routes) {
      const theirs = await h.api('POST', path(owned), stranger, body);
      const missing = await h.api('POST', path('x_missing'), h.decider, body);
      const malformed = [];
      // Decoded, these are not opaque ids; the route answers before the service is reached.
      for (const bad of ['bad%20id', 'a%2Fb', 'x%00y']) malformed.push(await h.api('POST', path(bad), h.decider, body));
      for (const res of [theirs, missing, ...malformed]) {
        expect(res.status, name).toBe(404);
        expect(res.json, name).toEqual(missing.json);
      }
    }
    // The owner's own records are untouched by the stranger's attempts.
    const account = await h.api('GET', `/subscriptions/owner/accounts/${ids.accountId}`, h.decider);
    expect(account.json.bindings).toMatchObject([{ id: ids.bindingId, status: 'linked' }]);
    expect(account.json.grants).toMatchObject([{ id: ids.grantId }]);
  });

  it('answers refresh_unavailable without a refresh port', async () => {
    const h = await setup({}, { subscriptionRefresh: () => undefined as unknown as SubscriptionRefreshPort });
    const { accountId } = await reportedAccount(h.db, 'acct1');
    const res = await h.api('POST', `/subscriptions/owner/accounts/${accountId}/refresh`, h.decider, {});
    expect(res.status).toBe(503);
    expect(res.json.error).toBe('refresh_unavailable');
  });

  it('answers a failing refresh port with internal_error, records it and leaks nothing', async () => {
    const secret = 'port exploded: upstream-host.internal:4443';
    const port: SubscriptionRefreshPort = {
      refresh: async () => {
        throw new Error(secret);
      },
    };
    const h = await setup({}, { subscriptionRefresh: () => port });
    const { accountId } = await reportedAccount(h.db, 'acct1');
    const res = await h.api('POST', `/subscriptions/owner/accounts/${accountId}/refresh`, h.decider, {});
    expect(res.status).toBe(500);
    expect(res.json.error).toBe('internal_error');
    expect(JSON.stringify(res.json)).not.toContain('exploded');
    const rows = await auditRows(h, 'gateway.subscription.owner.refresh');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'error', target: accountId });
    expect(JSON.stringify(rows)).not.toContain('exploded');
  });

  it("charges owner changes to the owner's api_mutation limit", async () => {
    const h = await setup({}, { rateLimits: { api_mutation: [{ windowMs: MINUTE, limit: 1 }] } });
    const { accountId } = await reportedAccount(h.db, 'acct1');
    const first = await h.api('POST', `/subscriptions/owner/accounts/${accountId}/refresh`, h.decider, {});
    expect(first.status).toBe(200);
    const second = await h.api('POST', `/subscriptions/owner/accounts/${accountId}/delete`, h.decider, {});
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBeTruthy();
    // The limited deletion changed nothing.
    expect((await h.api('GET', `/subscriptions/owner/accounts/${accountId}`, h.decider)).status).toBe(200);
  });
});
