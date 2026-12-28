import { describe, expect, it } from 'vitest';
import { AuditWriteError, sqlAuditSink } from '../../src/audit/audit.js';
import { effectiveScopes, type Principal, type PrincipalKind } from '../../src/auth/principal.js';
import { SCOPES } from '../../src/auth/scopes.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import {
  type DeviceGrant,
  decideDevicePairing,
  getDeviceStatus,
  getIdentitySalt,
  IDENTITY_SALT,
  listDevicePairings,
  MAX_AUTO_CONNECT_ACCOUNTS_PER_PROVIDER,
  MAX_AUTO_CONNECT_BINDINGS,
  MAX_PENDING_PAIRINGS_PER_CLIENT,
  MAX_SNAPSHOT_AGE_SECONDS,
  MIN_SUBMIT_INTERVAL_SECONDS,
  PAIRING_TTL_SECONDS,
  requestDevicePairing,
  reviewDevicePairing,
  revokeDevicePairing,
  revokeOwnDeviceGrant,
  submitDeviceSnapshot,
  updateDeviceRegistration,
} from '../../src/subscriptions/device-grants.js';
import {
  DEVICE_ONLINE_SECONDS,
  openRefreshRequest,
  REFRESH_MAX_BACKOFF_SECONDS,
  REFRESH_MIN_INTERVAL_SECONDS,
  REFRESH_TTL_SECONDS,
  refreshInterval,
  requestRefresh,
} from '../../src/subscriptions/refresh.js';
import { ACCOUNT_KEY_PREFIX, MAX_CLOCK_SKEW_SECONDS, MAX_SNAPSHOT_BYTES } from '../../src/subscriptions/snapshot.js';
import {
  decideAccessRequest,
  requestAccess,
  type SubscriptionAccessContext,
} from '../../src/subscriptions/subscription-access.js';
import {
  createAccount,
  deleteAccount,
  getAccount,
  getBinding,
  grantAccess,
  readUsage,
  unlinkBinding,
} from '../../src/subscriptions/subscription-store.js';
import { d1Shaped, unscopedReferences } from './sql-checks.js';

const OWNER = 'user-owner-1';
const OTHER = 'user-owner-2';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** A synthetic keyed digest built at runtime, so no token-shaped literal lands in the repository. */
const digest = (seed: string) => `${ACCOUNT_KEY_PREFIX}${seed}${'A'.repeat(43 - seed.length)}`;
const KEY_A = digest('acctA');
const KEY_B = digest('acctB');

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
    grantId: `session-${clientId}`,
    ...overrides,
    kind,
    scopes: effectiveScopes(kind, scopes),
  };
}

/** The owner signed in on a device with the `ak` CLI: subscriptions:report alone, as the CLI asks for. */
const device = (overrides: Partial<Principal> = {}) => person('ak-cli', [SCOPES.subscriptionsReport], overrides);
/** The owner's trusted decision surface. */
const consoleUser = (overrides: Partial<Principal> = {}) =>
  person('console-client', [SCOPES.subscriptionsManage, SCOPES.mcpManage], overrides);
/** An MCP client holding quota scopes. */
const agent = (overrides: Partial<Principal> = {}) =>
  person('agent-client', [SCOPES.subscriptionsRead, SCOPES.subscriptionsRefresh], overrides);

async function setup(enabled = true, extra: Partial<SubscriptionAccessContext> = {}) {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const clock = { now: T0 };
  const ctx: SubscriptionAccessContext = {
    db,
    audit: sqlAuditSink(db),
    enabled,
    now: () => clock.now,
    ...extra,
  };
  return { db, ctx, clock };
}

type Ctx = { db: SqlDatabase; ctx: SubscriptionAccessContext; clock: { now: number } };

function snapshotText(
  observedAt: number,
  used: number,
  overrides: Record<string, unknown> = {},
  key: string | null = KEY_A,
): string {
  return JSON.stringify({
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
    ...overrides,
  });
}

/** Pair `who` (a device session) for codex and approve it from the console; the active grant. */
async function paired(
  { ctx }: Ctx,
  who: Principal = device(),
  deviceId = 'dev-a',
  key: string | null = KEY_A,
  accountId?: string,
): Promise<DeviceGrant> {
  const asked = await requestDevicePairing(ctx, who, {
    deviceId,
    provider: 'codex',
    integration: 'codex_app_server',
    accountKey: key,
  });
  if (!asked.ok) throw new Error(`pairing refused: ${asked.error}`);
  const decided = await decideDevicePairing(ctx, consoleUser(), asked.value.id, {
    approve: true,
    ...(accountId ? { accountId } : {}),
  });
  if (!decided.ok) throw new Error(`approval refused: ${decided.error}`);
  return decided.value;
}

async function generationOf(db: SqlDatabase, bindingId: string, owner = OWNER) {
  return (await getBinding(db, owner, bindingId))?.generation ?? 0;
}

describe('device pairing', () => {
  it('serves nothing and records nothing while SUBSCRIPTIONS_ENABLED is off', async () => {
    const env = await setup(false);
    const asked = await requestDevicePairing(env.ctx, device(), {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: null,
    });
    expect(asked).toEqual({ ok: false, error: 'disabled' });
    expect(await getDeviceStatus(env.ctx, device(), 'sd_AAAAAAAAAAAAAAAAAAAAAA')).toEqual({
      ok: false,
      error: 'disabled',
    });
    expect(await listDevicePairings(env.ctx, consoleUser())).toEqual({ ok: false, error: 'disabled' });
    expect(await requestRefresh(env.ctx, agent(), 'sa_x')).toEqual({ ok: false, error: 'disabled' });
    const audit = await env.db.prepare('SELECT COUNT(*) AS n FROM audit_events').first<{ n: number }>();
    expect(audit?.n).toBe(0);
  });

  it('is asked for only by a person signed in directly with subscriptions:report, and validates every field', async () => {
    const { ctx } = await setup();
    const input = { deviceId: 'dev-a', provider: 'codex', integration: 'codex_app_server', accountKey: KEY_A };
    expect(await requestDevicePairing(ctx, device({ kind: 'delegated', actors: ['bot'] }), input)).toMatchObject({
      error: 'principal_not_allowed',
    });
    expect(await requestDevicePairing(ctx, device({ kind: 'service' }), input)).toMatchObject({
      error: 'principal_not_allowed',
    });
    expect(await requestDevicePairing(ctx, agent(), input)).toMatchObject({
      error: 'insufficient_scope',
      scopes: [SCOPES.subscriptionsReport],
    });
    // A decider's token (subscriptions:manage) is not a device's.
    expect(await requestDevicePairing(ctx, consoleUser(), input)).toMatchObject({
      error: 'insufficient_scope',
      scopes: [SCOPES.subscriptionsReport],
    });
    for (const [field, value] of [
      ['deviceId', 'host.example.com'],
      ['deviceId', '/home/user'],
      ['provider', 'Codex'],
      ['integration', 'x y'],
      ['accountKey', 'user-1234'],
    ] as const) {
      expect(await requestDevicePairing(ctx, device(), { ...input, [field]: value }), field).toEqual({
        ok: false,
        error: 'invalid_request',
        field,
      });
    }
    const asked = await requestDevicePairing(ctx, device(), input);
    expect(asked.ok && asked.value).toMatchObject({
      clientId: 'ak-cli',
      deviceId: 'dev-a',
      identity: true,
      status: 'pending',
      bindingId: null,
      expiresAt: new Date(T0 + PAIRING_TTL_SECONDS * SECOND).toISOString(),
    });
    // A retry of the same request returns the same pending pairing.
    const again = await requestDevicePairing(ctx, device(), input);
    expect(again.ok && asked.ok && again.value.id).toBe(asked.ok && asked.value.id);
    // The digest is never returned.
    expect(JSON.stringify(asked)).not.toContain(KEY_A);
  });

  it('caps undecided pairings per client', async () => {
    const { ctx } = await setup();
    for (let i = 0; i < MAX_PENDING_PAIRINGS_PER_CLIENT; i += 1) {
      const asked = await requestDevicePairing(ctx, device(), {
        deviceId: `dev-${i}`,
        provider: 'codex',
        integration: 'codex_app_server',
        accountKey: null,
      });
      expect(asked.ok).toBe(true);
    }
    const over = await requestDevicePairing(ctx, device(), {
      deviceId: 'dev-over',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: null,
    });
    expect(over).toEqual({ ok: false, error: 'too_many_pairings' });
  });

  it('is decided only on the trusted surface, never by the asking client, once and before it expires', async () => {
    const env = await setup(true, { deciderClientIds: ['console-client'] });
    const { ctx, clock } = env;
    const asked = await requestDevicePairing(ctx, device(), {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: KEY_A,
    });
    if (!asked.ok) throw new Error('pairing refused');
    const id = asked.value.id;
    // The device's own token (subscriptions:report) never decides; a token holding quota scopes is an agent's.
    expect(await decideDevicePairing(ctx, device(), id, { approve: true })).toMatchObject({
      error: 'insufficient_scope',
    });
    expect(await decideDevicePairing(ctx, agent(), id, { approve: true })).toMatchObject({
      error: 'insufficient_scope',
    });
    // A manage-only token of the asking client is still the asking client.
    const sameClient = person('ak-cli', [SCOPES.subscriptionsManage]);
    expect(await decideDevicePairing(env.ctx, sameClient, id, { approve: true })).toMatchObject({
      error: 'separation_of_duties',
    });
    const unpinned = person('other-ui', [SCOPES.subscriptionsManage]);
    expect(await decideDevicePairing(ctx, unpinned, id, { approve: true })).toMatchObject({
      error: 'separation_of_duties',
    });
    expect(await reviewDevicePairing(ctx, consoleUser({ subject: OTHER }), id)).toMatchObject({ error: 'not_found' });
    expect(await reviewDevicePairing(ctx, consoleUser(), id)).toMatchObject({ ok: true });
    const listed = await listDevicePairings(ctx, consoleUser(), { status: 'pending' });
    expect(listed.ok && listed.value.items.map((item) => item.id)).toEqual([id]);

    const approved = await decideDevicePairing(ctx, consoleUser(), id, { approve: true });
    expect(approved.ok && approved.value).toMatchObject({ status: 'active' });
    const bindingId = approved.ok ? approved.value.bindingId : null;
    expect(bindingId).toMatch(/^sb_/);
    const binding = await getBinding(env.db, OWNER, bindingId ?? '');
    expect(binding).toMatchObject({ status: 'linked', deviceId: 'dev-a', provider: 'codex' });
    expect(await decideDevicePairing(ctx, consoleUser(), id, { approve: false })).toMatchObject({
      error: 'already_decided',
    });

    const late = await requestDevicePairing(ctx, device(), {
      deviceId: 'dev-b',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: null,
    });
    if (!late.ok) throw new Error('pairing refused');
    clock.now += PAIRING_TTL_SECONDS * SECOND;
    expect(await decideDevicePairing(ctx, consoleUser(), late.value.id, { approve: true })).toMatchObject({
      error: 'expired',
    });
    const status = await getDeviceStatus(ctx, device(), late.value.id);
    expect(status.ok && status.value.grant.status).toBe('expired');

    const actions = await env.db
      .prepare("SELECT action FROM audit_events WHERE action LIKE 'gateway.subscription.device.%' ORDER BY rowid")
      .all<{ action: string }>();
    expect(actions.results.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        'gateway.subscription.device.pair',
        'gateway.subscription.device.approve',
        'gateway.subscription.device.review',
      ]),
    );
  });

  it("creates the owner's first account for a device without a stable identity", async () => {
    const env = await setup();
    const asked = await requestDevicePairing(env.ctx, device(), {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: null,
    });
    if (!asked.ok) throw new Error('pairing refused');
    const approved = await decideDevicePairing(env.ctx, consoleUser(), asked.value.id, { approve: true });
    if (!approved.ok) throw new Error(approved.error);
    const binding = await getBinding(env.db, OWNER, approved.value.bindingId ?? '');
    expect(binding).toMatchObject({ status: 'linked', provider: 'codex' });
    const account = await getAccount(env.db, OWNER, binding?.accountId ?? '');
    expect(account).toMatchObject({ provider: 'codex', identity: 'manual' });
  });

  it('needs an account for a device without a stable identity once the owner has one, and links to the one chosen', async () => {
    const env = await setup();
    const asked = await requestDevicePairing(env.ctx, device(), {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: null,
    });
    if (!asked.ok) throw new Error('pairing refused');
    const other = await createAccount(env.db, OWNER, { provider: 'agy' }, T0);
    const account = await createAccount(env.db, OWNER, { provider: 'codex', alias: 'Work' }, T0);
    expect(await decideDevicePairing(env.ctx, consoleUser(), asked.value.id, { approve: true })).toMatchObject({
      error: 'account_required',
    });
    expect(
      await decideDevicePairing(env.ctx, consoleUser(), asked.value.id, { approve: true, accountId: other.id }),
    ).toMatchObject({ error: 'provider_mismatch' });
    const approved = await decideDevicePairing(env.ctx, consoleUser(), asked.value.id, {
      approve: true,
      accountId: account.id,
    });
    expect(approved.ok).toBe(true);
    const binding = await getBinding(env.db, OWNER, approved.ok ? (approved.value.bindingId ?? '') : '');
    expect(binding).toMatchObject({ status: 'linked', accountId: account.id });
  });

  it('a denied pairing never becomes a grant', async () => {
    const env = await setup();
    const asked = await requestDevicePairing(env.ctx, device(), {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: KEY_A,
    });
    if (!asked.ok) throw new Error('pairing refused');
    const denied = await decideDevicePairing(env.ctx, consoleUser(), asked.value.id, { approve: false });
    expect(denied.ok && denied.value.status).toBe('denied');
    expect(await submitDeviceSnapshot(env.ctx, device(), asked.value.id, 1, snapshotText(T0, 10))).toMatchObject({
      error: 'device_grant_inactive',
    });
    const bindings = await env.db.prepare('SELECT COUNT(*) AS n FROM subscription_bindings').first<{ n: number }>();
    expect(bindings?.n).toBe(0);
  });
});

describe('connect on request', () => {
  const ask = (env: Ctx, key: string | null, deviceId = 'dev-a', who: Principal = device()) =>
    requestDevicePairing(env.ctx, who, {
      deviceId,
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: key,
    });
  const connects = async (db: SqlDatabase) =>
    (
      await db
        .prepare(
          "SELECT subject, client_id, target, outcome, detail FROM audit_events WHERE action = 'gateway.subscription.device.connect'",
        )
        .all<{ subject: string; client_id: string; target: string; outcome: string; detail: string }>()
    ).results;

  it('connects a device with a stable identity at once, linked to the account of that identity', async () => {
    const env = await setup(true, { autoConnectDevices: true });
    const asked = await ask(env, KEY_A);
    if (!asked.ok) throw new Error(asked.error);
    expect(asked.value).toMatchObject({ status: 'active', identity: true });
    const binding = await getBinding(env.db, OWNER, asked.value.bindingId ?? '');
    expect(binding).toMatchObject({ status: 'linked', provider: 'codex' });
    expect(await getAccount(env.db, OWNER, binding?.accountId ?? '')).toMatchObject({ provider: 'codex' });
    // The device can write at once.
    const generation = await generationOf(env.db, asked.value.bindingId ?? '');
    expect(
      await submitDeviceSnapshot(env.ctx, device(), asked.value.id, generation, snapshotText(T0, 10)),
    ).toMatchObject({ ok: true });
    const [row, ...rest] = await connects(env.db);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ subject: OWNER, client_id: 'ak-cli', target: asked.value.id, outcome: 'success' });
    expect(JSON.parse(row?.detail ?? '{}')).toMatchObject({
      bindingId: asked.value.bindingId,
      accountId: binding?.accountId,
      accountCreated: true,
      provider: 'codex',
    });
    // A second device of the same identity links to the same account.
    const second = await ask(env, KEY_A, 'dev-b', device({ grantId: 'session-2' }));
    if (!second.ok) throw new Error(second.error);
    expect(second.value.status).toBe('active');
    expect((await getBinding(env.db, OWNER, second.value.bindingId ?? ''))?.accountId).toBe(binding?.accountId);
  });

  it('never relinks a binding the owner unlinked: that pairing waits for the console', async () => {
    const env = await setup(true, { autoConnectDevices: true });
    const first = await ask(env, KEY_A);
    if (!first.ok) throw new Error(first.error);
    await unlinkBinding(env.db, OWNER, first.value.bindingId ?? '', T0);
    const again = await ask(env, KEY_A, 'dev-a', device({ grantId: 'session-2' }));
    if (!again.ok) throw new Error(again.error);
    expect(again.value.status).toBe('pending');
    expect((await getBinding(env.db, OWNER, first.value.bindingId ?? ''))?.status).toBe('unlinked');
  });

  it("creates the owner's first account for a device without a stable identity", async () => {
    const env = await setup(true, { autoConnectDevices: true });
    // Another owner's account of the provider is not this owner's.
    await createAccount(env.db, OTHER, { provider: 'codex' }, T0);
    const asked = await ask(env, null);
    if (!asked.ok) throw new Error(asked.error);
    expect(asked.value).toMatchObject({ status: 'active', identity: false });
    const binding = await getBinding(env.db, OWNER, asked.value.bindingId ?? '');
    expect(await getAccount(env.db, OWNER, binding?.accountId ?? '')).toMatchObject({
      provider: 'codex',
      identity: 'manual',
    });
    expect(await connects(env.db)).toHaveLength(1);
  });

  it("links a device without a stable identity to the owner's only account of the provider", async () => {
    const env = await setup(true, { autoConnectDevices: true });
    await createAccount(env.db, OWNER, { provider: 'agy' }, T0);
    const only = await createAccount(env.db, OWNER, { provider: 'codex', alias: 'Work' }, T0);
    const asked = await ask(env, null);
    if (!asked.ok) throw new Error(asked.error);
    expect(asked.value.status).toBe('active');
    expect((await getBinding(env.db, OWNER, asked.value.bindingId ?? ''))?.accountId).toBe(only.id);
    const [row] = await connects(env.db);
    expect(JSON.parse(row?.detail ?? '{}')).toMatchObject({ accountId: only.id, accountCreated: false });
  });

  it('leaves the pairing pending with several accounts, recording no refusal, for the console to decide', async () => {
    const env = await setup(true, { autoConnectDevices: true });
    const work = await createAccount(env.db, OWNER, { provider: 'codex', alias: 'Work' }, T0);
    await createAccount(env.db, OWNER, { provider: 'codex', alias: 'Home' }, T0);
    const asked = await ask(env, null);
    if (!asked.ok) throw new Error(asked.error);
    expect(asked.value).toMatchObject({ status: 'pending', bindingId: null });
    // Asking again returns the same pending pairing.
    const again = await ask(env, null);
    expect(again.ok && again.value.id).toBe(asked.value.id);
    expect(await connects(env.db)).toEqual([]);
    const bindings = await env.db.prepare('SELECT COUNT(*) AS n FROM subscription_bindings').first<{ n: number }>();
    expect(bindings?.n).toBe(0);
    expect(await submitDeviceSnapshot(env.ctx, device(), asked.value.id, 1, snapshotText(T0, 10))).toMatchObject({
      error: 'device_grant_inactive',
    });
    // The asking client still cannot decide it; the console names the account.
    expect(await decideDevicePairing(env.ctx, consoleUser(), asked.value.id, { approve: true })).toMatchObject({
      error: 'account_required',
    });
    const approved = await decideDevicePairing(env.ctx, consoleUser(), asked.value.id, {
      approve: true,
      accountId: work.id,
    });
    if (!approved.ok) throw new Error(approved.error);
    expect(approved.value.status).toBe('active');
    expect((await getBinding(env.db, OWNER, approved.value.bindingId ?? ''))?.accountId).toBe(work.id);
  });

  it('keeps every pairing pending without the setting', async () => {
    const env = await setup();
    const asked = await ask(env, KEY_A);
    expect(asked.ok && asked.value.status).toBe('pending');
    expect(await connects(env.db)).toEqual([]);
  });

  it("never takes over another client's active binding; the same client signed in again replaces its own", async () => {
    const env = await setup(true, { autoConnectDevices: true });
    const first = await ask(env, KEY_A);
    if (!first.ok) throw new Error(first.error);
    const bindingId = first.value.bindingId ?? '';
    const generation = await generationOf(env.db, bindingId);
    // Another client of the same owner asks for the same device: it waits for the owner, and the
    // `ak` CLI's grant keeps writing.
    const other = person('third-party', [SCOPES.subscriptionsReport]);
    const taken = await ask(env, KEY_A, 'dev-a', other);
    if (!taken.ok) throw new Error(taken.error);
    expect(taken.value).toMatchObject({ status: 'pending', bindingId: null });
    const kept = await getDeviceStatus(env.ctx, device(), first.value.id);
    expect(kept.ok && kept.value.grant.status).toBe('active');
    expect(await generationOf(env.db, bindingId)).toBe(generation);
    expect(await connects(env.db)).toHaveLength(1);
    // The same client in a new session (the `ak` CLI signed in again) still connects, replacing its
    // earlier grant, and the audit record names the grant it replaced.
    const relogin = device({ grantId: 'session-2' });
    const again = await ask(env, KEY_A, 'dev-a', relogin);
    if (!again.ok) throw new Error(again.error);
    expect(again.value).toMatchObject({ status: 'active', bindingId });
    const replaced = await getDeviceStatus(env.ctx, device(), first.value.id);
    expect(replaced.ok && replaced.value.grant.status).toBe('revoked');
    const rows = await connects(env.db);
    expect(rows.map((row) => JSON.parse(row.detail).replacedGrantId)).toEqual([null, first.value.id]);
    // The owner may still hand the binding to the other client on the console, and that record names
    // the grant it replaced too.
    const approved = await decideDevicePairing(env.ctx, consoleUser(), taken.value.id, { approve: true });
    expect(approved.ok && approved.value).toMatchObject({ status: 'active', bindingId });
    const approval = await env.db
      .prepare("SELECT detail FROM audit_events WHERE action = 'gateway.subscription.device.approve'")
      .first<{ detail: string }>();
    expect(JSON.parse(approval?.detail ?? '{}')).toMatchObject({ replacedGrantId: again.value.id });
  });

  it('connects again after the device itself disconnected, but not after the owner unlinked', async () => {
    const env = await setup(true, { autoConnectDevices: true });
    const first = await ask(env, KEY_A);
    if (!first.ok) throw new Error(first.error);
    const bindingId = first.value.bindingId ?? '';
    const account = (await getBinding(env.db, OWNER, bindingId))?.accountId;
    // `ak subscriptions disconnect`: the binding goes back to pending, not the owner's unlinked.
    await revokeOwnDeviceGrant(env.ctx, device(), first.value.id);
    expect(await getBinding(env.db, OWNER, bindingId)).toMatchObject({ status: 'pending', accountId: null });
    // `ak subscriptions connect` on the same device connects it again at once.
    const again = await ask(env, KEY_A, 'dev-a', device({ grantId: 'session-2' }));
    if (!again.ok) throw new Error(again.error);
    expect(again.value).toMatchObject({ status: 'active', bindingId });
    expect(await getBinding(env.db, OWNER, bindingId)).toMatchObject({ status: 'linked', accountId: account });
    // A device without a stable identity reconnects to the owner's only account the same way.
    const plain = await ask(env, null, 'dev-n', device({ grantId: 'session-3' }));
    if (!plain.ok) throw new Error(plain.error);
    await revokeOwnDeviceGrant(env.ctx, device({ grantId: 'session-3' }), plain.value.id);
    const back = await ask(env, null, 'dev-n', device({ grantId: 'session-4' }));
    expect(back.ok && back.value.status).toBe('active');
    // The owner's unlink stays: the device asking again waits for the console.
    await unlinkBinding(env.db, OWNER, bindingId, T0);
    await revokeOwnDeviceGrant(env.ctx, device({ grantId: 'session-2' }), again.value.id);
    expect((await getBinding(env.db, OWNER, bindingId))?.status).toBe('unlinked');
    const refused = await ask(env, KEY_A, 'dev-a', device({ grantId: 'session-5' }));
    expect(refused.ok && refused.value.status).toBe('pending');
  });

  it('stops creating accounts at the per-provider cap; the rest wait for the console', async () => {
    const env = await setup(true, { autoConnectDevices: true });
    const extra = 3;
    const answers: string[] = [];
    for (let i = 0; i < MAX_AUTO_CONNECT_ACCOUNTS_PER_PROVIDER + extra; i += 1) {
      const asked = await ask(env, digest(`id${i}`), `dev-${i}`);
      if (!asked.ok) throw new Error(asked.error);
      answers.push(asked.value.status);
    }
    expect(answers.filter((status) => status === 'active')).toHaveLength(MAX_AUTO_CONNECT_ACCOUNTS_PER_PROVIDER);
    expect(answers.slice(MAX_AUTO_CONNECT_ACCOUNTS_PER_PROVIDER)).toEqual(Array(extra).fill('pending'));
    const accounts = await env.db
      .prepare("SELECT COUNT(*) AS n FROM subscription_accounts WHERE owner = ? AND provider = 'codex'")
      .bind(OWNER)
      .first<{ n: number }>();
    expect(accounts?.n).toBe(MAX_AUTO_CONNECT_ACCOUNTS_PER_PROVIDER);
    // A device of an identity that already has its account still connects, and the owner's own
    // approval creates past the cap.
    const known = await ask(env, digest('id0'), 'dev-again');
    expect(known.ok && known.value.status).toBe('active');
    const waiting = await listDevicePairings(env.ctx, consoleUser(), { status: 'pending' });
    const [next] = waiting.ok ? waiting.value.items : [];
    const approved = await decideDevicePairing(env.ctx, consoleUser(), next?.id ?? '', { approve: true });
    expect(approved.ok && approved.value.status).toBe('active');
  });

  it("stops creating bindings at the owner's cap; the rest wait for the console", async () => {
    const env = await setup(true, { autoConnectDevices: true });
    const extra = 3;
    const answers: string[] = [];
    for (let i = 0; i < MAX_AUTO_CONNECT_BINDINGS + extra; i += 1) {
      const asked = await ask(env, KEY_A, `dev-${i}`);
      if (!asked.ok) throw new Error(asked.error);
      answers.push(asked.value.status);
    }
    expect(answers.filter((status) => status === 'active')).toHaveLength(MAX_AUTO_CONNECT_BINDINGS);
    expect(answers.slice(MAX_AUTO_CONNECT_BINDINGS)).toEqual(Array(extra).fill('pending'));
    const bindings = await env.db
      .prepare('SELECT COUNT(*) AS n FROM subscription_bindings WHERE owner = ?')
      .bind(OWNER)
      .first<{ n: number }>();
    expect(bindings?.n).toBe(MAX_AUTO_CONNECT_BINDINGS);
    // An existing binding is no new one: its device still connects in a new session.
    const known = await ask(env, KEY_A, 'dev-0', device({ grantId: 'session-2' }));
    expect(known.ok && known.value.status).toBe('active');
  });
});

describe('connect on request races', () => {
  /**
   * `db` whose batch after the next activation is prepared first runs `before`: a concurrent change
   * landing between the plan's reads and its commit.
   */
  function racing(inner: SqlDatabase) {
    const state: { before: (() => Promise<unknown>) | null; armed: boolean } = { before: null, armed: false };
    const db: SqlDatabase = {
      prepare: (sql) => {
        if (sql.includes("SET status = 'active', binding_id")) state.armed = true;
        return inner.prepare(sql);
      },
      batch: async (list) => {
        const before = state.armed ? state.before : null;
        if (before) {
          state.before = null;
          state.armed = false;
          await before();
        }
        return inner.batch(list);
      },
    };
    return { db, state };
  }

  async function racingSetup() {
    const base = await setup(true, { autoConnectDevices: true });
    const { db, state } = racing(base.db);
    const ctx: SubscriptionAccessContext = { ...base.ctx, db, audit: sqlAuditSink(db) };
    const ask = (key: string | null, deviceId = 'dev-a', who: Principal = device()) =>
      requestDevicePairing(ctx, who, { deviceId, provider: 'codex', integration: 'codex_app_server', accountKey: key });
    return { base, ctx, state, ask };
  }

  it("never relinks a binding the owner unlinks between the device's plan and its commit", async () => {
    const { base, state, ask } = await racingSetup();
    const first = await ask(KEY_A);
    if (!first.ok) throw new Error(first.error);
    const bindingId = first.value.bindingId ?? '';
    state.before = () => unlinkBinding(base.db, OWNER, bindingId, T0);
    const again = await ask(KEY_A, 'dev-a', device({ grantId: 'session-2' }));
    expect(state.before).toBeNull();
    if (!again.ok) throw new Error(again.error);
    expect(again.value).toMatchObject({ status: 'pending', bindingId: null });
    expect((await getBinding(base.db, OWNER, bindingId))?.status).toBe('unlinked');
  });

  it("never replaces another client's grant activated between the device's plan and its commit", async () => {
    const { base, state, ask } = await racingSetup();
    const first = await ask(KEY_A);
    if (!first.ok) throw new Error(first.error);
    const bindingId = first.value.bindingId ?? '';
    const other = await ask(KEY_A, 'dev-a', person('third-party', [SCOPES.subscriptionsReport]));
    if (!other.ok) throw new Error(other.error);
    expect(other.value.status).toBe('pending');
    // The owner hands the binding to the other client while the `ak` CLI signs in again.
    state.before = async () => {
      await base.db
        .prepare("UPDATE subscription_device_grants SET status = 'revoked' WHERE id = ?")
        .bind(first.value.id)
        .run();
      await base.db
        .prepare("UPDATE subscription_device_grants SET status = 'active', binding_id = ? WHERE id = ?")
        .bind(bindingId, other.value.id)
        .run();
    };
    const again = await ask(KEY_A, 'dev-a', device({ grantId: 'session-2' }));
    expect(state.before).toBeNull();
    expect(again.ok && again.value.status).toBe('pending');
    const kept = await getDeviceStatus(base.ctx, person('third-party', [SCOPES.subscriptionsReport]), other.value.id);
    expect(kept.ok && kept.value.grant.status).toBe('active');
  });

  it('creates no binding past the cap when one lands between the plan and the commit', async () => {
    const { base, state, ask } = await racingSetup();
    for (let i = 0; i < MAX_AUTO_CONNECT_BINDINGS - 1; i += 1) {
      await base.db
        .prepare(
          `INSERT INTO subscription_bindings (owner, id, device_id, provider, integration, source_kind, identity_key,
             account_id, status, generation, created_at, updated_at)
           VALUES (?, ?, ?, 'agy', 'agy_local', 'device', NULL, NULL, 'pending', 1, ?, ?)`,
        )
        .bind(OWNER, `sb_fill${i}`, `fill-${i}`, T0, T0)
        .run();
    }
    state.before = () =>
      base.db
        .prepare(
          `INSERT INTO subscription_bindings (owner, id, device_id, provider, integration, source_kind, identity_key,
             account_id, status, generation, created_at, updated_at)
           VALUES (?, 'sb_concurrent', 'fill-last', 'agy', 'agy_local', 'device', NULL, NULL, 'pending', 1, ?, ?)`,
        )
        .bind(OWNER, T0, T0)
        .run();
    const asked = await ask(KEY_A);
    expect(state.before).toBeNull();
    expect(asked.ok && asked.value.status).toBe('pending');
    const bindings = await base.db
      .prepare('SELECT COUNT(*) AS n FROM subscription_bindings WHERE owner = ?')
      .bind(OWNER)
      .first<{ n: number }>();
    expect(bindings?.n).toBe(MAX_AUTO_CONNECT_BINDINGS);
  });

  for (const key of [null, KEY_A]) {
    it(`connects a device that loses a concurrent first connect (${key ? 'identity' : 'no identity'}) on its retry`, async () => {
      const { base, state, ask } = await racingSetup();
      // A concurrent first connect creates the account this one planned to create.
      state.before = () =>
        base.db
          .prepare(
            `INSERT INTO subscription_accounts (owner, id, provider, identity_key, alias, plan, created_at, updated_at)
             VALUES (?, 'sa_concurrent', 'codex', ?, NULL, NULL, ?, ?)`,
          )
          .bind(OWNER, key, T0, T0)
          .run();
      const asked = await ask(key);
      expect(state.before).toBeNull();
      if (!asked.ok) throw new Error(asked.error);
      expect(asked.value.status).toBe('active');
      expect((await getBinding(base.db, OWNER, asked.value.bindingId ?? ''))?.accountId).toBe('sa_concurrent');
      const accounts = await base.db
        .prepare('SELECT COUNT(*) AS n FROM subscription_accounts WHERE owner = ?')
        .bind(OWNER)
        .first<{ n: number }>();
      expect(accounts?.n).toBe(1);
    });
  }
});

describe('device and decider separation', () => {
  /** A pending consent intent of the agent and a pending pairing of the device, in `ctx`. */
  async function pendingDecisions(env: Ctx) {
    const account = await createAccount(env.db, OWNER, { provider: 'codex', alias: 'Work' }, T0);
    const intent = await requestAccess(env.ctx, agent(), {
      kind: 'grant',
      provider: 'codex',
      accountId: account.id,
      access: ['read'],
    });
    const pairing = await requestDevicePairing(env.ctx, device(), {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: KEY_A,
    });
    if (!intent.ok || !pairing.ok) throw new Error('setup refused');
    return { intentId: intent.value.id, pairingId: pairing.value.id };
  }

  for (const pinned of [false, true]) {
    it(`never lets a device token approve consent or pairings (${pinned ? 'pinned' : 'unpinned'} decider client)`, async () => {
      const env = await setup(true, pinned ? { deciderClientIds: ['console-client'] } : {});
      const { intentId, pairingId } = await pendingDecisions(env);
      // The `ak` CLI's token: subscriptions:report alone, no mcp:invoke.
      expect(await decideAccessRequest(env.ctx, device(), intentId, { approve: true })).toMatchObject({
        error: 'insufficient_scope',
      });
      expect(await decideDevicePairing(env.ctx, device(), pairingId, { approve: true })).toMatchObject({
        error: 'insufficient_scope',
      });
      // A token of another client holding subscriptions:manage beside subscriptions:report is a device's
      // token too, never a decider's.
      const reporterManager = person('other-ui', [SCOPES.subscriptionsManage, SCOPES.subscriptionsReport]);
      expect(await decideAccessRequest(env.ctx, reporterManager, intentId, { approve: true })).toMatchObject({
        error: 'separation_of_duties',
        scopes: [SCOPES.subscriptionsReport],
      });
      expect(await decideDevicePairing(env.ctx, reporterManager, pairingId, { approve: true })).toMatchObject({
        error: 'separation_of_duties',
        scopes: [SCOPES.subscriptionsReport],
      });
      expect(await revokeDevicePairing(env.ctx, reporterManager, pairingId)).toMatchObject({
        error: 'separation_of_duties',
      });
      // Nothing was decided: the console still decides both.
      expect((await decideAccessRequest(env.ctx, consoleUser(), intentId, { approve: true })).ok).toBe(true);
      expect((await decideDevicePairing(env.ctx, consoleUser(), pairingId, { approve: true })).ok).toBe(true);
    });
  }
});

describe('pairing approval races', () => {
  /** `db` whose next batch first runs `before`, as a concurrent change landing between read and commit. */
  function racing(inner: SqlDatabase) {
    const state: { before: (() => Promise<unknown>) | null } = { before: null };
    const db: SqlDatabase = {
      prepare: (sql) => inner.prepare(sql),
      batch: async (list) => {
        const before = state.before;
        state.before = null;
        if (before) await before();
        return inner.batch(list);
      },
    };
    return { db, state };
  }

  it('changes no binding or account when the activation loses to a concurrent deny, revoke or relink', async () => {
    const base = await setup();
    const { db, state } = racing(base.db);
    const ctx: SubscriptionAccessContext = { ...base.ctx, db, audit: sqlAuditSink(db) };
    const ask = async (deviceId: string, key: string | null) => {
      const asked = await requestDevicePairing(ctx, device(), {
        deviceId,
        provider: 'codex',
        integration: 'codex_app_server',
        accountKey: key,
      });
      if (!asked.ok) throw new Error('pairing refused');
      return asked.value.id;
    };

    // A first sight: the deny lands first, so no binding and no account are created.
    const first = await ask('dev-a', KEY_A);
    state.before = () =>
      base.db.prepare("UPDATE subscription_device_grants SET status = 'denied' WHERE id = ?").bind(first).run();
    expect(await decideDevicePairing(ctx, consoleUser(), first, { approve: true })).toMatchObject({
      error: 'already_decided',
    });
    const count = async (table: string) =>
      (await base.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n;
    expect(await count('subscription_bindings')).toBe(0);
    expect(await count('subscription_accounts')).toBe(0);

    // A binding the device gave up (back to pending): a concurrent change of the binding (its
    // generation grows) wins, so the approval relinks nothing and the pairing stays pending.
    const grant = await paired({ db, ctx, clock: base.clock });
    const bindingId = grant.bindingId ?? '';
    await revokeOwnDeviceGrant(ctx, device(), grant.id);
    const unlinked = await getBinding(base.db, OWNER, bindingId);
    expect(unlinked?.status).toBe('pending');
    const second = await ask('dev-a', KEY_A);
    state.before = () =>
      base.db
        .prepare('UPDATE subscription_bindings SET generation = generation + 1 WHERE id = ?')
        .bind(bindingId)
        .run();
    expect(await decideDevicePairing(ctx, consoleUser(), second, { approve: true })).toMatchObject({
      error: 'conflict',
    });
    expect(await getBinding(base.db, OWNER, bindingId)).toMatchObject({
      status: 'pending',
      generation: (unlinked?.generation ?? 0) + 1,
    });
    const status = await getDeviceStatus(ctx, device(), second);
    expect(status.ok && status.value.grant.status).toBe('pending');
    // Approved again, it links the binding and activates together.
    const approved = await decideDevicePairing(ctx, consoleUser(), second, { approve: true });
    expect(approved.ok && approved.value).toMatchObject({ status: 'active', bindingId });
    expect((await getBinding(base.db, OWNER, bindingId))?.status).toBe('linked');
  });

  it('links nothing when the target account is deleted or registered between the plan and the commit', async () => {
    const base = await setup();
    const { db, state } = racing(base.db);
    const ctx: SubscriptionAccessContext = { ...base.ctx, db, audit: sqlAuditSink(db) };
    const ask = async (deviceId: string, key: string | null) => {
      const asked = await requestDevicePairing(ctx, device(), {
        deviceId,
        provider: 'codex',
        integration: 'codex_app_server',
        accountKey: key,
      });
      if (!asked.ok) throw new Error('pairing refused');
      return asked.value.id;
    };
    const bindings = async () =>
      (
        await base.db
          .prepare('SELECT device_id, status, account_id FROM subscription_bindings ORDER BY device_id')
          .all<{ device_id: string; status: string; account_id: string | null }>()
      ).results;
    const pending = async (id: string) => {
      const status = await getDeviceStatus(ctx, device(), id);
      return status.ok && status.value.grant.status;
    };

    // An account the owner chose is deleted: no binding is created linked to the missing id.
    const chosen = await createAccount(base.db, OWNER, { provider: 'codex' }, T0);
    const first = await ask('dev-a', null);
    state.before = () => deleteAccount(base.db, OWNER, chosen.id, T0);
    expect(await decideDevicePairing(ctx, consoleUser(), first, { approve: true, accountId: chosen.id })).toMatchObject(
      { error: 'conflict' },
    );
    expect(await bindings()).toEqual([]);
    expect(await pending(first)).toBe('pending');

    // The identity's account the plan found is deleted: the binding is not linked to a null account.
    const linked = await paired({ db, ctx, clock: base.clock }, device(), 'dev-b', KEY_A);
    const identityAccount = (await getBinding(base.db, OWNER, linked.bindingId ?? ''))?.accountId ?? '';
    const second = await ask('dev-c', KEY_A);
    state.before = () => deleteAccount(base.db, OWNER, identityAccount, T0);
    expect(await decideDevicePairing(ctx, consoleUser(), second, { approve: true })).toMatchObject({
      error: 'conflict',
    });
    expect(await bindings()).toEqual([{ device_id: 'dev-b', status: 'unlinked', account_id: null }]);
    expect(await pending(second)).toBe('pending');

    // The identity's account the plan would create is registered first: the plan's account id and
    // `accountCreated` would no longer be what is linked, so nothing is.
    const third = await ask('dev-d', KEY_B);
    state.before = () =>
      base.db
        .prepare(
          `INSERT INTO subscription_accounts (owner, id, provider, identity_key, alias, plan, created_at, updated_at)
           VALUES (?, 'sa_concurrent', 'codex', ?, NULL, NULL, ?, ?)`,
        )
        .bind(OWNER, KEY_B, T0, T0)
        .run();
    expect(await decideDevicePairing(ctx, consoleUser(), third, { approve: true })).toMatchObject({
      error: 'conflict',
    });
    expect((await bindings()).map((row) => row.device_id)).toEqual(['dev-b']);
    expect(await pending(third)).toBe('pending');
    // Approved again, it links the account that now exists, and the audit record says so.
    const approved = await decideDevicePairing(ctx, consoleUser(), third, { approve: true });
    expect(approved.ok).toBe(true);
    const binding = await getBinding(base.db, OWNER, (approved.ok && approved.value.bindingId) || '');
    expect(binding).toMatchObject({ status: 'linked', accountId: 'sa_concurrent' });
    const row = await base.db
      .prepare(
        "SELECT detail FROM audit_events WHERE action = 'gateway.subscription.device.approve' AND target = ? AND outcome = 'success'",
      )
      .bind(third)
      .first<{ detail: string }>();
    expect(JSON.parse(row?.detail ?? '{}')).toMatchObject({ accountId: 'sa_concurrent', accountCreated: false });
  });

  it('records the account an approval creates in its durable audit record', async () => {
    const env = await setup();
    const grant = await paired(env);
    const binding = await getBinding(env.db, OWNER, grant.bindingId ?? '');
    const row = await env.db
      .prepare("SELECT detail FROM audit_events WHERE action = 'gateway.subscription.device.approve'")
      .first<{ detail: string }>();
    expect(JSON.parse(row?.detail ?? '{}')).toMatchObject({
      bindingId: grant.bindingId,
      accountId: binding?.accountId,
      accountCreated: true,
      linked: true,
    });
  });
});

describe('write-only device grants', () => {
  it('serve only the session that paired, and only its own binding', async () => {
    const env = await setup();
    const grant = await paired(env);
    const generation = await generationOf(env.db, grant.bindingId ?? '');
    const body = snapshotText(T0, 10);
    // Another session of the same client (a re-login or another machine), another client, another owner.
    for (const who of [
      device({ grantId: 'session-other' }),
      person('other-cli', [SCOPES.subscriptionsReport]),
      device({ subject: OTHER }),
    ]) {
      expect(await submitDeviceSnapshot(env.ctx, who, grant.id, generation, body)).toMatchObject({
        error: 'not_found',
      });
      expect(await getDeviceStatus(env.ctx, who, grant.id)).toMatchObject({ error: 'not_found' });
    }
    // A delegated actor never holds subscriptions:report, so an agent cannot write as the device.
    expect(
      await submitDeviceSnapshot(env.ctx, device({ kind: 'delegated', actors: ['bot'] }), grant.id, generation, body),
    ).toMatchObject({ error: 'principal_not_allowed' });
    const accepted = await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, body);
    expect(accepted).toMatchObject({ ok: true, value: { accepted: true, duplicate: false } });
    const status = await getDeviceStatus(env.ctx, device(), grant.id);
    expect(status.ok && status.value).toMatchObject({
      grant: { status: 'active' },
      binding: { status: 'linked', generation, lastStatus: 'ok' },
      refresh: null,
      pollAfterSeconds: 60,
    });
    // The status names no account, figure or digest. An account id is a whole value, so look for its
    // opening quote: the random part of a grant or binding id can contain the same letters.
    expect(JSON.stringify(status)).not.toMatch(/"sa_|usedPercent|akd1_/);
  });

  it('validates size, document, timestamps and generation, deduplicates retries and refuses stale writes', async () => {
    const env = await setup();
    const grant = await paired(env);
    const bindingId = grant.bindingId ?? '';
    const generation = await generationOf(env.db, bindingId);
    const submit = async (body: string | Uint8Array, gen = generation) => {
      env.clock.now += MIN_SUBMIT_INTERVAL_SECONDS * SECOND;
      return submitDeviceSnapshot(env.ctx, device(), grant.id, gen, body);
    };
    const big = snapshotText(T0, 10).replace('"pro"', JSON.stringify('p'.repeat(MAX_SNAPSHOT_BYTES)));
    expect(await submit(big)).toMatchObject({ error: 'invalid_snapshot', snapshotError: { code: 'too_large' } });
    expect(await submit('{"schemaVersion":')).toMatchObject({
      error: 'invalid_snapshot',
      snapshotError: { code: 'malformed', pointer: '' },
    });
    expect(await submit(snapshotText(T0, 10, { schemaVersion: 'subscriptions/v2' }))).toMatchObject({
      error: 'invalid_snapshot',
      snapshotError: { code: 'schema_version' },
    });
    expect(await submit(new Uint8Array([0xff, 0xfe]))).toMatchObject({ snapshotError: { code: 'malformed' } });

    const now = () => env.clock.now + MIN_SUBMIT_INTERVAL_SECONDS * SECOND;
    // Clock skew: more than 300 s ahead of the gateway is refused with the gateway's time.
    const ahead = await submit(snapshotText(now() + (MAX_CLOCK_SKEW_SECONDS + 1) * SECOND, 10));
    expect(ahead).toMatchObject({ error: 'clock_skew', serverTime: expect.any(String) });
    // Within the skew allowance it is accepted.
    const slight = now() + 200 * SECOND;
    expect(await submit(snapshotText(slight, 10))).toMatchObject({ ok: true, value: { accepted: true } });
    // Older than a day is refused before it touches storage.
    expect(await submit(snapshotText(now() - (MAX_SNAPSHOT_AGE_SECONDS + 1) * SECOND, 10))).toMatchObject({
      error: 'snapshot_too_old',
    });
    // A retry of the stored observation is a duplicate; an older one is stale.
    expect(await submit(snapshotText(slight, 10))).toMatchObject({
      ok: true,
      value: { accepted: false, duplicate: true },
    });
    expect(await submit(snapshotText(slight - MINUTE, 10))).toMatchObject({ error: 'stale_snapshot' });
    // The wrong generation answers the current one.
    expect(await submit(snapshotText(now() + 250 * SECOND, 10), generation + 7)).toEqual({
      ok: false,
      error: 'generation_mismatch',
      generation,
    });
    // Another identity, integration or provider in the document.
    expect(await submit(snapshotText(now(), 10, {}, KEY_B))).toMatchObject({ error: 'identity_mismatch' });
    expect(
      await submit(snapshotText(now(), 10, { source: { kind: 'device', integration: 'codex_cli' } })),
    ).toMatchObject({ error: 'source_mismatch' });
    expect(await submit(snapshotText(now(), 10, { provider: 'agy' }))).toMatchObject({ error: 'provider_mismatch' });
  });

  it('paces submissions per grant', async () => {
    const env = await setup();
    const grant = await paired(env);
    const generation = await generationOf(env.db, grant.bindingId ?? '');
    expect((await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(T0, 10))).ok).toBe(true);
    env.clock.now += 2 * SECOND;
    expect(await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(T0 + SECOND, 10))).toEqual({
      ok: false,
      error: 'rate_limited',
      retryAfter: MIN_SUBMIT_INTERVAL_SECONDS - 2,
    });
    env.clock.now += 3 * SECOND;
    expect(
      (await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(T0 + SECOND, 12))).ok,
    ).toBe(true);
  });

  it('keeps the last good figures when the provider fails or cannot say (error, unknown)', async () => {
    const env = await setup();
    const grant = await paired(env);
    const bindingId = grant.bindingId ?? '';
    const generation = await generationOf(env.db, bindingId);
    expect((await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(T0, 40))).ok).toBe(true);
    for (const [i, status] of (['error', 'unknown'] as const).entries()) {
      env.clock.now += MINUTE;
      const failed = await submitDeviceSnapshot(
        env.ctx,
        device(),
        grant.id,
        generation,
        snapshotText(env.clock.now, 0, { status, plan: null, pools: [] }),
      );
      expect(failed, status).toMatchObject({ ok: true, value: { accepted: true, status } });
      const binding = await getBinding(env.db, OWNER, bindingId);
      expect(binding?.lastStatus).toBe(status);
      const usage = await readUsage(env.db, OWNER, binding?.accountId ?? '', env.clock.now);
      expect(usage?.pools[0]?.windows[0], `${status} ${i}`).toMatchObject({
        usedPercent: 40,
        provenance: { observedAt: new Date(T0).toISOString() },
      });
      expect(usage?.account.plan).toBe('pro');
    }
  });

  it('counts one subscription once across simultaneous devices', async () => {
    const env = await setup();
    const a = await paired(env, device(), 'dev-a');
    const laptop = device({ grantId: 'session-laptop' });
    const b = await paired(env, laptop, 'dev-b');
    const bindingA = await getBinding(env.db, OWNER, a.bindingId ?? '');
    const bindingB = await getBinding(env.db, OWNER, b.bindingId ?? '');
    expect(bindingA?.accountId).toBe(bindingB?.accountId);
    const [first, second] = await Promise.all([
      submitDeviceSnapshot(env.ctx, device(), a.id, bindingA?.generation ?? 0, snapshotText(T0 - MINUTE, 30)),
      submitDeviceSnapshot(env.ctx, laptop, b.id, bindingB?.generation ?? 0, snapshotText(T0, 35)),
    ]);
    expect(first.ok && second.ok).toBe(true);
    const usage = await readUsage(env.db, OWNER, bindingA?.accountId ?? '', T0);
    expect(usage?.pools).toHaveLength(1);
    expect(usage?.pools[0]).toMatchObject({ reporters: 2, windows: [{ usedPercent: 35 }] });
    // Each grant writes only its own binding: a's grant id with b's session is not found.
    expect(await submitDeviceSnapshot(env.ctx, laptop, a.id, 1, snapshotText(T0, 1))).toMatchObject({
      error: 'not_found',
    });
  });

  it('follows an account switch on the device and refuses writes prepared before it', async () => {
    const env = await setup();
    const grant = await paired(env);
    const bindingId = grant.bindingId ?? '';
    const before = await getBinding(env.db, OWNER, bindingId);
    expect(
      (await submitDeviceSnapshot(env.ctx, device(), grant.id, before?.generation ?? 0, snapshotText(T0, 10))).ok,
    ).toBe(true);
    const switched = await updateDeviceRegistration(env.ctx, device(), grant.id, {
      integration: 'codex_app_server',
      accountKey: KEY_B,
    });
    expect(switched.ok).toBe(true);
    const after = await getBinding(env.db, OWNER, bindingId);
    expect(after?.accountId).not.toBe(before?.accountId);
    expect(after?.generation).toBeGreaterThan(before?.generation ?? 0);
    expect(switched.ok && switched.value.binding?.generation).toBe(after?.generation);
    env.clock.now += MINUTE;
    // A late write from the old account at the old generation is refused.
    expect(
      await submitDeviceSnapshot(env.ctx, device(), grant.id, before?.generation ?? 0, snapshotText(env.clock.now, 50)),
    ).toMatchObject({ error: 'generation_mismatch', generation: after?.generation });
    env.clock.now += MIN_SUBMIT_INTERVAL_SECONDS * SECOND;
    expect(
      (
        await submitDeviceSnapshot(
          env.ctx,
          device(),
          grant.id,
          after?.generation ?? 0,
          snapshotText(env.clock.now, 50, {}, KEY_B),
        )
      ).ok,
    ).toBe(true);
    // The old account keeps nothing from this device.
    const old = await readUsage(env.db, OWNER, before?.accountId ?? '', env.clock.now);
    expect(old?.pools).toEqual([]);
    expect(
      await updateDeviceRegistration(env.ctx, device(), grant.id, { integration: 'Bad', accountKey: null }),
    ).toMatchObject({ error: 'invalid_request', field: 'integration' });
  });

  it('reconnects: a revoked or disconnected device writes nothing until a new pairing is approved', async () => {
    const env = await setup();
    const grant = await paired(env);
    const bindingId = grant.bindingId ?? '';
    const generation = await generationOf(env.db, bindingId);
    expect((await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(T0, 10))).ok).toBe(true);
    const firstAccount = (await getBinding(env.db, OWNER, bindingId))?.accountId;

    // The device gives its grant up: revoked, binding back to pending with no account, samples gone.
    expect(await revokeOwnDeviceGrant(env.ctx, device(), grant.id)).toEqual({ ok: true, value: { revoked: true } });
    const unlinked = await getBinding(env.db, OWNER, bindingId);
    expect(unlinked).toMatchObject({ status: 'pending', accountId: null });
    env.clock.now += MINUTE;
    expect(
      await submitDeviceSnapshot(
        env.ctx,
        device(),
        grant.id,
        unlinked?.generation ?? 0,
        snapshotText(env.clock.now, 1),
      ),
    ).toMatchObject({ error: 'device_grant_inactive' });

    // Signing in again (a new session) and pairing again relinks the same binding to its identity's account.
    const relogin = device({ grantId: 'session-2' });
    const again = await paired(env, relogin);
    expect(again.bindingId).toBe(bindingId);
    const relinked = await getBinding(env.db, OWNER, bindingId);
    expect(relinked).toMatchObject({ status: 'linked', accountId: firstAccount });
    expect(
      (
        await submitDeviceSnapshot(
          env.ctx,
          relogin,
          again.id,
          relinked?.generation ?? 0,
          snapshotText(env.clock.now, 20),
        )
      ).ok,
    ).toBe(true);

    // Approving a third session for the same binding revokes the second: one writer per binding.
    const third = device({ grantId: 'session-3' });
    const newest = await paired(env, third);
    const second = await getDeviceStatus(env.ctx, relogin, again.id);
    expect(second.ok && second.value.grant.status).toBe('revoked');
    expect(newest.status).toBe('active');

    // The owner revokes from the decision surface; the binding stays linked.
    expect(await revokeDevicePairing(env.ctx, device(), newest.id)).toMatchObject({ error: 'insufficient_scope' });
    expect(await revokeDevicePairing(env.ctx, consoleUser(), newest.id)).toEqual({
      ok: true,
      value: { revoked: true },
    });
    expect(await revokeDevicePairing(env.ctx, consoleUser(), newest.id)).toMatchObject({ error: 'not_found' });
    expect((await getBinding(env.db, OWNER, bindingId))?.status).toBe('linked');
    env.clock.now += MINUTE;
    expect(
      await submitDeviceSnapshot(env.ctx, third, newest.id, relinked?.generation ?? 0, snapshotText(env.clock.now, 1)),
    ).toMatchObject({ error: 'device_grant_inactive' });
  });

  it('revokes and releases the binding together on disconnect: a failed call changes nothing and its retry does both', async () => {
    const env = await setup();
    const grant = await paired(env);
    const bindingId = grant.bindingId ?? '';
    const generation = await generationOf(env.db, bindingId);
    expect((await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(T0, 10))).ok).toBe(true);
    await env.db
      .prepare(
        `CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
         BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    await expect(revokeOwnDeviceGrant(env.ctx, device(), grant.id)).rejects.toBeInstanceOf(AuditWriteError);
    const status = await getDeviceStatus(env.ctx, device(), grant.id);
    expect(status.ok && status.value.grant.status).toBe('active');
    expect(await getBinding(env.db, OWNER, bindingId)).toMatchObject({ status: 'linked', generation });
    await env.db.prepare('DROP TRIGGER fail_audit').run();
    expect(await revokeOwnDeviceGrant(env.ctx, device(), grant.id)).toEqual({ ok: true, value: { revoked: true } });
    expect(await getBinding(env.db, OWNER, bindingId)).toMatchObject({
      status: 'pending',
      accountId: null,
      generation: generation + 1,
    });
    const samples = await env.db
      .prepare('SELECT COUNT(*) AS n FROM subscription_window_samples WHERE binding_id = ?')
      .bind(bindingId)
      .first<{ n: number }>();
    expect(samples?.n).toBe(0);
    const revoked = await getDeviceStatus(env.ctx, device(), grant.id);
    expect(revoked.ok && revoked.value.grant.status).toBe('revoked');
    // Giving it up again answers the same and changes nothing.
    expect(await revokeOwnDeviceGrant(env.ctx, device(), grant.id)).toEqual({ ok: true, value: { revoked: true } });
    expect((await getBinding(env.db, OWNER, bindingId))?.generation).toBe(generation + 1);
  });

  it('answers a quick retry of the stored observation as a duplicate, before the pacing', async () => {
    const env = await setup();
    const grant = await paired(env);
    const generation = await generationOf(env.db, grant.bindingId ?? '');
    const body = snapshotText(T0, 10);
    expect(await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, body)).toMatchObject({
      ok: true,
      value: { accepted: true, duplicate: false },
    });
    env.clock.now += SECOND;
    expect(await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, body)).toMatchObject({
      ok: true,
      value: { accepted: false, duplicate: true },
    });
    // Anything else within the interval is paced.
    expect(
      await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(T0 + SECOND, 11)),
    ).toMatchObject({ error: 'rate_limited' });
    // The same observation at another generation is not a duplicate.
    env.clock.now += MIN_SUBMIT_INTERVAL_SECONDS * SECOND;
    expect(await submitDeviceSnapshot(env.ctx, device(), grant.id, generation + 1, body)).toMatchObject({
      error: 'generation_mismatch',
    });
  });

  it('records refusals of unknown or inactive grants only as often as the limiter allows', async () => {
    const seen = new Set<string>();
    const env = await setup(true, {
      firstRefusal: async (principal, key) => {
        const id = `${principal.subject}:${key}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      },
    });
    const unknown = `sd_${'A'.repeat(22)}`;
    for (let i = 0; i < 5; i += 1) {
      expect(await submitDeviceSnapshot(env.ctx, device(), unknown, 1, snapshotText(T0, 1))).toMatchObject({
        error: 'not_found',
      });
      expect(await getDeviceStatus(env.ctx, device(), unknown)).toMatchObject({ error: 'not_found' });
    }
    const asked = await requestDevicePairing(env.ctx, device(), {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: KEY_A,
    });
    if (!asked.ok) throw new Error('pairing refused');
    for (let i = 0; i < 5; i += 1) {
      expect(await submitDeviceSnapshot(env.ctx, device(), asked.value.id, 1, snapshotText(T0, 1))).toMatchObject({
        error: 'device_grant_inactive',
      });
    }
    const rows = await env.db
      .prepare(
        "SELECT action, detail FROM audit_events WHERE outcome = 'denied' AND action LIKE 'gateway.subscription.device.%'",
      )
      .all<{ action: string; detail: string }>();
    expect(rows.results.map((row) => [row.action, JSON.parse(row.detail).reason]).sort()).toEqual([
      ['gateway.subscription.device.status', 'not_found'],
      ['gateway.subscription.device.submit', 'device_grant_inactive'],
      ['gateway.subscription.device.submit', 'not_found'],
    ]);
  });

  it('records gate refusals on device and decider calls only as often as the limiter allows', async () => {
    const seen = new Set<string>();
    const env = await setup(true, {
      firstRefusal: async (principal, key) => {
        const id = `${principal.subject}:${principal.clientId}:${key}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      },
    });
    const grant = `sd_${'A'.repeat(22)}`;
    const pairing = { deviceId: 'dev-a', provider: 'codex', integration: 'codex_app_server', accountKey: KEY_A };
    // A person token without the scopes (insufficient_scope) and an agent acting for the owner
    // (principal_not_allowed), each repeating every device and decider call.
    for (const who of [agent(), device({ kind: 'delegated', actors: ['bot'] })]) {
      for (let i = 0; i < 5; i += 1) {
        for (const result of [
          await requestDevicePairing(env.ctx, who, pairing),
          await getDeviceStatus(env.ctx, who, grant),
          await submitDeviceSnapshot(env.ctx, who, grant, 1, snapshotText(T0, 1)),
          await updateDeviceRegistration(env.ctx, who, grant, { integration: 'codex_app_server', accountKey: KEY_A }),
          await revokeOwnDeviceGrant(env.ctx, who, grant),
          await listDevicePairings(env.ctx, who),
          await reviewDevicePairing(env.ctx, who, grant),
          await decideDevicePairing(env.ctx, who, grant, { approve: true }),
          await revokeDevicePairing(env.ctx, who, grant),
        ]) {
          expect(result).toMatchObject({ ok: false });
          if (!result.ok) expect(['insufficient_scope', 'principal_not_allowed']).toContain(result.error);
        }
      }
    }
    const rows = await env.db
      .prepare(
        "SELECT action, detail FROM audit_events WHERE outcome = 'denied' AND action LIKE 'gateway.subscription.device.%'",
      )
      .all<{ action: string; detail: string }>();
    // Each caller, action and refusal is recorded once, not five times.
    const actions = ['pair', 'status', 'submit', 'register', 'disconnect', 'list', 'review', 'approve', 'revoke'];
    expect(rows.results.map((row) => `${row.action} ${JSON.parse(row.detail).reason}`).sort()).toEqual(
      ['insufficient_scope', 'principal_not_allowed']
        .flatMap((reason) => actions.map((action) => `gateway.subscription.device.${action} ${reason}`))
        .sort(),
    );
  });

  it('refuses a binding the owner unlinked while the grant stays active', async () => {
    const env = await setup();
    const grant = await paired(env);
    const bindingId = grant.bindingId ?? '';
    await unlinkBinding(env.db, OWNER, bindingId, T0);
    const generation = await generationOf(env.db, bindingId);
    expect(await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(T0, 1))).toMatchObject({
      error: 'device_not_linked',
    });
  });
});

describe('bounded refresh', () => {
  async function refreshable(env: Ctx) {
    const grant = await paired(env);
    const binding = await getBinding(env.db, OWNER, grant.bindingId ?? '');
    const accountId = binding?.accountId ?? '';
    await grantAccess(
      env.db,
      OWNER,
      { accountId, clientId: 'agent-client', sessionId: 'session-agent-client', access: 'refresh' },
      T0,
    );
    return { grant, accountId, generation: binding?.generation ?? 0 };
  }

  it('needs a refresh grant: a read grant or another owner is not found', async () => {
    const env = await setup();
    const { accountId } = await refreshable(env);
    await grantAccess(
      env.db,
      OWNER,
      { accountId, clientId: 'reader', sessionId: 'session-reader', access: 'read' },
      T0,
    );
    expect(
      await requestRefresh(
        env.ctx,
        person('reader', [SCOPES.subscriptionsRead, SCOPES.subscriptionsRefresh]),
        accountId,
      ),
    ).toMatchObject({
      error: 'not_found',
    });
    expect(await requestRefresh(env.ctx, agent({ subject: OTHER }), accountId)).toMatchObject({ error: 'not_found' });
    expect(await requestRefresh(env.ctx, person('agent-client', [SCOPES.subscriptionsRead]), accountId)).toMatchObject({
      error: 'insufficient_scope',
    });
  });

  it('is answered offline when no device polls, and the device pulls and answers it when it does', async () => {
    const env = await setup();
    const { grant, accountId, generation } = await refreshable(env);
    // The device has not polled since approval.
    const offline = await requestRefresh(env.ctx, agent(), accountId);
    expect(offline).toMatchObject({
      ok: true,
      value: { status: 'offline', coalesced: false, devices: { linked: 1, online: 0, answered: 0 } },
    });
    // Coalesced: asking again while open returns the same request.
    env.clock.now += 10 * SECOND;
    const again = await requestRefresh(env.ctx, agent(), accountId);
    expect(again.ok && offline.ok && again.value.requestId).toBe(offline.ok && offline.value.requestId);
    expect(again.ok && again.value.coalesced).toBe(true);

    // The device polls (outbound), sees the request, and answers it with a snapshot.
    const polled = await getDeviceStatus(env.ctx, device(), grant.id);
    expect(polled.ok && polled.value.refresh?.requestId).toBe(offline.ok && offline.value.requestId);
    const pending = await requestRefresh(env.ctx, agent(), accountId);
    expect(pending.ok && pending.value).toMatchObject({ status: 'pending', coalesced: true, devices: { online: 1 } });
    expect(
      (await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(env.clock.now, 22))).ok,
    ).toBe(true);
    const fulfilled = await requestRefresh(env.ctx, agent(), accountId);
    expect(fulfilled.ok && fulfilled.value).toMatchObject({ status: 'fulfilled', coalesced: true });
    expect(fulfilled.ok && fulfilled.value.retryAfterSeconds).toBe(REFRESH_MIN_INTERVAL_SECONDS - 10);
    const after = await getDeviceStatus(env.ctx, device(), grant.id);
    expect(after.ok && after.value.refresh).toBeNull();

    // After the interval, a new request opens; the device is online now.
    env.clock.now += REFRESH_MIN_INTERVAL_SECONDS * SECOND;
    const next = await requestRefresh(env.ctx, agent(), accountId);
    expect(next.ok && next.value).toMatchObject({ status: 'pending', coalesced: false });
    expect(next.ok && fulfilled.ok && next.value.requestId).not.toBe(fulfilled.ok && fulfilled.value.requestId);
  });

  it('backs off while requests go unanswered, up to the cap, and resets once a device answers', async () => {
    const env = await setup();
    const { grant, accountId, generation } = await refreshable(env);
    expect(refreshInterval(1)).toBe(REFRESH_MIN_INTERVAL_SECONDS);
    expect(refreshInterval(2)).toBe(2 * REFRESH_MIN_INTERVAL_SECONDS);
    expect(refreshInterval(30)).toBe(REFRESH_MAX_BACKOFF_SECONDS);
    const intervals: number[] = [];
    let previous: string | null = '';
    for (let i = 0; i < 6; i += 1) {
      const opened = await requestRefresh(env.ctx, agent(), accountId);
      if (!opened.ok) throw new Error('refused');
      expect(opened.value).toMatchObject({ status: 'offline', coalesced: false });
      expect(opened.value.requestId).not.toBe(previous);
      previous = opened.value.requestId;
      const row = await env.db
        .prepare('SELECT misses FROM subscription_refresh_requests WHERE owner = ?')
        .bind(OWNER)
        .first<{ misses: number }>();
      expect(row?.misses).toBe(i);
      // Closed unanswered: the backoff is counted from the close, and until it ends the last request
      // answers, expired, with the wait.
      env.clock.now += REFRESH_TTL_SECONDS * SECOND;
      const waiting = await requestRefresh(env.ctx, agent(), accountId);
      if (!waiting.ok) throw new Error('refused');
      expect(waiting.value).toMatchObject({ status: 'expired', coalesced: true, requestId: previous });
      const wait = waiting.value.retryAfterSeconds ?? 0;
      intervals.push(wait);
      env.clock.now += (wait - 1) * SECOND;
      const early = await requestRefresh(env.ctx, agent(), accountId);
      expect(early.ok && early.value).toMatchObject({ status: 'expired', requestId: previous, retryAfterSeconds: 1 });
      env.clock.now += SECOND;
    }
    expect(intervals).toEqual([60, 120, 240, 480, 960, 960]);
    // The device comes back: it polls, answers, and the backoff resets.
    const open = await requestRefresh(env.ctx, agent(), accountId);
    await getDeviceStatus(env.ctx, device(), grant.id);
    expect(
      (await submitDeviceSnapshot(env.ctx, device(), grant.id, generation, snapshotText(env.clock.now, 5))).ok,
    ).toBe(true);
    env.clock.now += Math.max(REFRESH_TTL_SECONDS, REFRESH_MAX_BACKOFF_SECONDS) * SECOND;
    const reset = await requestRefresh(env.ctx, agent(), accountId);
    expect(reset.ok && open.ok && reset.value.requestId).not.toBe(open.ok && open.value.requestId);
    const row = await env.db
      .prepare('SELECT misses FROM subscription_refresh_requests WHERE owner = ? AND account_id = ?')
      .bind(OWNER, accountId)
      .first<{ misses: number }>();
    expect(row?.misses).toBe(0);
    // An online device that stopped polling counts as offline again.
    env.clock.now += (DEVICE_ONLINE_SECONDS + 1) * SECOND + REFRESH_MAX_BACKOFF_SECONDS * SECOND;
    const stale = await requestRefresh(env.ctx, agent(), accountId);
    expect(stale.ok && stale.value.devices.online).toBe(0);
  });

  it('opens no request for an account no device reports for, and answers it unsupported', async () => {
    const env = await setup();
    const account = await createAccount(env.db, OWNER, { provider: 'codex', alias: 'Manual' }, T0);
    await grantAccess(
      env.db,
      OWNER,
      { accountId: account.id, clientId: 'agent-client', sessionId: 'session-agent-client', access: 'refresh' },
      T0,
    );
    for (let i = 0; i < 3; i += 1) {
      expect(await requestRefresh(env.ctx, agent(), account.id)).toEqual({
        ok: true,
        value: {
          requestId: null,
          accountId: account.id,
          status: 'unsupported',
          coalesced: false,
          requestedAt: null,
          expiresAt: null,
          retryAfterSeconds: null,
          devices: { linked: 0, online: 0, answered: 0 },
        },
      });
    }
    const rows = await env.db.prepare('SELECT COUNT(*) AS n FROM subscription_refresh_requests').first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it('exports the refresh core without its own authorization, for a caller that authorized the account', async () => {
    const env = await setup();
    const { accountId } = await refreshable(env);
    const before = await env.db.prepare('SELECT COUNT(*) AS n FROM audit_events').first<{ n: number }>();
    const opened = await openRefreshRequest(env.db, OWNER, accountId, env.clock.now);
    expect(opened).toMatchObject({ ok: true, value: { status: 'offline', coalesced: false } });
    const again = await openRefreshRequest(env.db, OWNER, accountId, env.clock.now + SECOND);
    expect(again.ok && opened.ok && again.value.requestId).toBe(opened.ok && opened.value.requestId);
    const after = await env.db.prepare('SELECT COUNT(*) AS n FROM audit_events').first<{ n: number }>();
    expect(after?.n).toBe(before?.n);
    // Another owner's account id is no account of this owner: nothing linked, nothing opened.
    expect(await openRefreshRequest(env.db, OTHER, accountId, env.clock.now)).toMatchObject({
      ok: true,
      value: { status: 'unsupported', devices: { linked: 0 } },
    });
  });

  it('coalesces concurrent requests into one', async () => {
    const env = await setup();
    const { accountId } = await refreshable(env);
    const results = await Promise.all([1, 2, 3, 4].map(() => requestRefresh(env.ctx, agent(), accountId)));
    const ids = new Set(results.map((result) => (result.ok ? result.value.requestId : 'refused')));
    expect(ids.size).toBe(1);
    const rows = await env.db.prepare('SELECT COUNT(*) AS n FROM subscription_refresh_requests').first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });
});

describe('device grant storage', () => {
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
    const clock = { now: T0 };
    const env: Ctx = {
      db,
      clock,
      ctx: { db, audit: sqlAuditSink(db), enabled: true, now: () => clock.now },
    };
    const grant = await paired(env);
    const binding = await getBinding(db, OWNER, grant.bindingId ?? '');
    const accountId = binding?.accountId ?? '';
    await grantAccess(
      db,
      OWNER,
      { accountId, clientId: 'agent-client', sessionId: 'session-agent-client', access: 'refresh' },
      T0,
    );
    await requestRefresh(env.ctx, agent(), accountId);
    await getDeviceStatus(env.ctx, device(), grant.id);
    await submitDeviceSnapshot(env.ctx, device(), grant.id, binding?.generation ?? 0, snapshotText(T0, 10));
    clock.now += MINUTE;
    await submitDeviceSnapshot(env.ctx, device(), grant.id, 99, snapshotText(T0, 10));
    await requestRefresh(env.ctx, agent(), accountId);
    clock.now += 10 * MINUTE;
    await requestRefresh(env.ctx, agent(), accountId);
    await updateDeviceRegistration(env.ctx, device(), grant.id, { integration: 'codex_app_server', accountKey: KEY_B });
    await listDevicePairings(env.ctx, consoleUser(), { status: 'active' });
    await reviewDevicePairing(env.ctx, consoleUser(), grant.id);
    const second = await requestDevicePairing(env.ctx, device({ grantId: 's2' }), {
      deviceId: 'dev-b',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey: null,
    });
    if (second.ok) await decideDevicePairing(env.ctx, consoleUser(), second.value.id, { approve: false });
    await revokeDevicePairing(env.ctx, consoleUser(), grant.id);
    await revokeOwnDeviceGrant(env.ctx, device(), grant.id);
    await getIdentitySalt(env.ctx, device());
    await getIdentitySalt(env.ctx, device());
    const own = [...new Set(statements)].filter((sql) => /subscription_(device|refresh|identity)/.test(sql));
    expect(own.length).toBeGreaterThan(10);
    for (const sql of own) {
      expect(unscopedReferences(sql), sql).toEqual([]);
      expect(sql, sql).not.toMatch(/IN \(\?/);
    }
    expect(seen.maxBound).toBeLessThanOrEqual(100);
  });
});

describe('owner identity salt', () => {
  const saltOf = async (ctx: SubscriptionAccessContext, who: Principal) => {
    const result = await getIdentitySalt(ctx, who);
    if (!result.ok) throw new Error(`refused: ${result.error}`);
    return result.value;
  };

  it('creates 256 random bits on first use and answers the same salt on every later call and session', async () => {
    const env = await setup();
    const first = await saltOf(env.ctx, device());
    expect(first.salt).toMatch(IDENTITY_SALT);
    expect(first).toEqual({
      salt: first.salt,
      accountKeyPrefix: ACCOUNT_KEY_PREFIX,
      createdAt: new Date(T0).toISOString(),
    });
    env.clock.now += MINUTE;
    // Another device of the owner: another client and session.
    const other = await saltOf(env.ctx, person('ak-cli-2', [SCOPES.subscriptionsReport], { grantId: 'laptop' }));
    expect(other).toEqual(first);
    expect(await saltOf(env.ctx, device())).toEqual(first);
    const rows = await env.db.prepare('SELECT COUNT(*) AS n FROM subscription_identity_salts').first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it("gives two owners different salts and never one owner the other's", async () => {
    const env = await setup();
    const mine = await saltOf(env.ctx, device());
    const theirs = await saltOf(env.ctx, device({ subject: OTHER }));
    expect(theirs.salt).toMatch(IDENTITY_SALT);
    expect(theirs.salt).not.toBe(mine.salt);
    expect(await saltOf(env.ctx, device())).toEqual(mine);
    expect(await saltOf(env.ctx, device({ subject: OTHER }))).toEqual(theirs);
  });

  it('answers concurrent first calls with one salt and records its creation once', async () => {
    const env = await setup();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => saltOf(env.ctx, device({ grantId: `s${i}` }))),
    );
    expect(new Set(results.map((result) => result.salt)).size).toBe(1);
    const created = await env.db
      .prepare("SELECT target, detail FROM audit_events WHERE action = 'gateway.subscription.device.identity_salt'")
      .all<{ target: string; detail: string }>();
    expect(created.results).toHaveLength(1);
    expect(created.results[0]?.target).toMatch(/^ss_[A-Za-z0-9_-]{22}$/);
    expect(JSON.parse(created.results[0]?.detail ?? '{}')).toEqual({ created: true });
  });

  it('answers the stored salt to a call that lost the race to create it, and records nothing for it', async () => {
    const inner = openNodeSqlite();
    await ensureSchema(inner);
    const competitor = `${'B'.repeat(42)}A`;
    let raced = false;
    // Another call stores its salt between this call's read and its insert.
    const db: SqlDatabase = {
      prepare: (sql) => {
        if (!raced && sql.startsWith('INSERT INTO subscription_identity_salts')) {
          raced = true;
          inner
            .prepare('INSERT INTO subscription_identity_salts (owner, id, salt, created_at) VALUES (?, ?, ?, ?)')
            .bind(OWNER, `ss_${'C'.repeat(22)}`, competitor, T0)
            .run();
        }
        return inner.prepare(sql);
      },
      batch: (list) => inner.batch(list),
    };
    const ctx: SubscriptionAccessContext = { db, audit: sqlAuditSink(db), enabled: true, now: () => T0 };
    const result = await saltOf(ctx, device());
    expect(raced).toBe(true);
    expect(result.salt).toBe(competitor);
    const audit = await inner.prepare('SELECT COUNT(*) AS n FROM audit_events').first<{ n: number }>();
    expect(audit?.n).toBe(0);
  });

  it('never writes the salt to the audit trail', async () => {
    const env = await setup();
    const { salt } = await saltOf(env.ctx, device());
    await saltOf(env.ctx, device());
    await getIdentitySalt(env.ctx, agent());
    const rows = await env.db.prepare('SELECT * FROM audit_events').all<Record<string, unknown>>();
    expect(rows.results.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows.results)).not.toContain(salt);
  });

  it('serves only a person with subscriptions:report', async () => {
    const env = await setup();
    // Manage only (the decider's token) and read only: insufficient_scope, naming the scope.
    for (const who of [consoleUser(), agent(), person('reader', [SCOPES.subscriptionsRead])]) {
      expect(await getIdentitySalt(env.ctx, who)).toEqual({
        ok: false,
        error: 'insufficient_scope',
        scopes: [SCOPES.subscriptionsReport],
      });
    }
    // An agent acting for the owner, a service client and an enterprise principal: never.
    for (const kind of ['delegated', 'service', 'enterprise'] as const) {
      expect(await getIdentitySalt(env.ctx, device({ kind, actors: ['bot'] }))).toMatchObject({
        ok: false,
        error: 'principal_not_allowed',
      });
    }
    expect(await getIdentitySalt(env.ctx, undefined)).toMatchObject({ error: 'principal_not_allowed' });
    const rows = await env.db.prepare('SELECT COUNT(*) AS n FROM subscription_identity_salts').first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it('answers disabled while the feature is off, creating and recording nothing', async () => {
    const env = await setup(false);
    expect(await getIdentitySalt(env.ctx, device())).toMatchObject({ ok: false, error: 'disabled' });
    const salts = await env.db.prepare('SELECT COUNT(*) AS n FROM subscription_identity_salts').first<{ n: number }>();
    const audit = await env.db.prepare('SELECT COUNT(*) AS n FROM audit_events').first<{ n: number }>();
    expect([salts?.n, audit?.n]).toEqual([0, 0]);
  });

  it('records gate refusals only as often as the limiter allows', async () => {
    const seen = new Set<string>();
    const env = await setup(true, {
      firstRefusal: async (principal, key) => {
        const id = `${principal.subject}:${principal.clientId}:${key}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      },
    });
    for (let i = 0; i < 5; i += 1) {
      await getIdentitySalt(env.ctx, agent());
      await getIdentitySalt(env.ctx, device({ kind: 'delegated', actors: ['bot'] }));
    }
    const rows = await env.db
      .prepare(
        "SELECT detail FROM audit_events WHERE outcome = 'denied' AND action = 'gateway.subscription.device.identity_salt'",
      )
      .all<{ detail: string }>();
    expect(rows.results.map((row) => JSON.parse(row.detail).reason).sort()).toEqual([
      'insufficient_scope',
      'principal_not_allowed',
    ]);
  });

  it('creates nothing when its audit record cannot be stored', async () => {
    const env = await setup();
    await env.db
      .prepare(
        `CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
         BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    await expect(getIdentitySalt(env.ctx, device())).rejects.toBeInstanceOf(AuditWriteError);
    const rows = await env.db.prepare('SELECT COUNT(*) AS n FROM subscription_identity_salts').first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it('keys an accountKey every device of the owner derives alike, in the form pairing accepts', async () => {
    const env = await setup();
    const { salt } = await saltOf(env.ctx, device());
    const derive = async (provider: string, providerAccountId: string) => {
      const padded = salt.replace(/-/g, '+').replace(/_/g, '/');
      const keyBytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
      const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const message = new TextEncoder().encode(`${provider}\u0000${providerAccountId}`);
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
      const encoded = btoa(String.fromCharCode(...mac))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      return `${ACCOUNT_KEY_PREFIX}${encoded}`;
    };
    const accountKey = await derive('codex', 'user-synthetic-1');
    expect(await derive('codex', 'user-synthetic-1')).toBe(accountKey);
    expect(await derive('codex', 'user-synthetic-2')).not.toBe(accountKey);
    expect(await derive('claude', 'user-synthetic-1')).not.toBe(accountKey);
    const asked = await requestDevicePairing(env.ctx, device(), {
      deviceId: 'dev-a',
      provider: 'codex',
      integration: 'codex_app_server',
      accountKey,
    });
    expect(asked).toMatchObject({ ok: true, value: { identity: true } });
  });
});
