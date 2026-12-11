import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS, type SqlDatabase } from '../../src/store/sql.js';
import { type SubscriptionSnapshot, validateSnapshot } from '../../src/subscriptions/snapshot.js';
import {
  createAccount,
  getAccount,
  getBinding,
  grantAccess,
  linkBinding,
  listAccounts,
  listBindings,
  listGrants,
  readUsage,
  recordSnapshot,
  registerBinding,
  revokeGrant,
  SubscriptionStoreInputError,
  unlinkBinding,
} from '../../src/subscriptions/subscription-store.js';

const OWNER = 'user-owner-1';
const OTHER = 'user-owner-2';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const MINUTE = 60_000;

/** A synthetic keyed digest, built at runtime so no token-shaped literal lands in the repository. */
const digest = (seed: string) => `${seed}-${'x'.repeat(20)}`;

async function freshDb(): Promise<SqlDatabase> {
  const db = openNodeSqlite();
  await ensureSchema(db);
  return db;
}

function snapshot(
  observedAt: number,
  windows: Array<{ kind: string; durationSeconds: number; used: number }>,
  overrides: Partial<SubscriptionSnapshot> = {},
): SubscriptionSnapshot {
  return validateSnapshot({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: null,
    source: { kind: 'device', integration: 'codex_app_server' },
    observedAt: new Date(observedAt).toISOString(),
    status: 'ok',
    pools: [
      {
        workspace: null,
        group: 'default',
        windows: windows.map((window) => ({
          kind: window.kind,
          durationSeconds: window.durationSeconds,
          usedPercent: window.used,
          remainingPercent: 100 - window.used,
          resetAt: '2026-12-15T00:00:00Z',
          status: window.used === 100 ? 'exhausted' : 'ok',
        })),
      },
    ],
    ...overrides,
  });
}

const weekly = (used: number) => [{ kind: 'weekly', durationSeconds: 604_800, used }];

function device(deviceId: string, identityKey: string | null = null) {
  return { deviceId, provider: 'codex', integration: 'codex_app_server', sourceKind: 'device' as const, identityKey };
}

describe('migration 0029_subscriptions', () => {
  it('is the latest migration and applies idempotently', async () => {
    expect(MIGRATIONS.at(-1)?.id).toBe('0029_subscriptions');
    const db = openNodeSqlite();
    await ensureSchema(db);
    const migration = MIGRATIONS.at(-1);
    if (!migration) throw new Error('no migration');
    // Re-running the statements on a migrated database changes nothing and does not fail.
    await db.batch(migration.statements.map((sql) => db.prepare(sql)));
    const { results } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'subscription_%' ORDER BY name")
      .all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual([
      'subscription_accounts',
      'subscription_bindings',
      'subscription_grants',
      'subscription_pools',
      'subscription_window_samples',
    ]);
  });

  it('leaves every earlier table untouched, so a rollback to an older build keeps working', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const created = MIGRATIONS.at(-1)?.statements.join('\n') ?? '';
    expect(created).not.toMatch(/\b(ALTER|DROP|DELETE|UPDATE)\b/i);
    expect(MIGRATIONS.at(-1)?.columns ?? []).toEqual([]);
  });
});

describe('subscription store', () => {
  it('links bindings that report a stable identity to one account, created once', async () => {
    const db = await freshDb();
    const key = digest('codex-acct');
    const a = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const b = await registerBinding(db, OWNER, device('dev-b', key), T0);
    expect(a.status).toBe('linked');
    expect(b.accountId).toBe(a.accountId);
    expect((await listAccounts(db, OWNER)).items).toHaveLength(1);
    // Registering again changes nothing.
    expect(await registerBinding(db, OWNER, device('dev-a', key), T0 + MINUTE)).toEqual(a);
  });

  it('keeps a binding without a stable identity pending until the owner links it by hand', async () => {
    const db = await freshDb();
    const pending = await registerBinding(db, OWNER, device('dev-a'), T0);
    expect(pending).toMatchObject({ status: 'pending', accountId: null, generation: 1 });
    const account = await createAccount(db, OWNER, { provider: 'codex', alias: 'Work laptop plan' }, T0);
    expect(account.identity).toBe('manual');
    const linked = await linkBinding(db, OWNER, pending.id, account.id, T0 + MINUTE);
    expect(linked).toMatchObject({ ok: true, binding: { status: 'linked', accountId: account.id, generation: 2 } });
    // Linking again to the same account is a no-op.
    expect(await linkBinding(db, OWNER, pending.id, account.id, T0 + 2 * MINUTE)).toEqual(linked);
  });

  it('refuses links across providers, identities or stale generations', async () => {
    const db = await freshDb();
    const binding = await registerBinding(db, OWNER, device('dev-a', digest('one')), T0);
    const otherProvider = await createAccount(db, OWNER, { provider: 'agy' }, T0);
    expect(await linkBinding(db, OWNER, binding.id, otherProvider.id, T0)).toEqual({
      ok: false,
      error: 'provider_mismatch',
    });
    const otherIdentity = await registerBinding(db, OWNER, device('dev-b', digest('two')), T0);
    expect(await linkBinding(db, OWNER, binding.id, otherIdentity.accountId ?? '', T0)).toEqual({
      ok: false,
      error: 'identity_mismatch',
    });
    const manual = await createAccount(db, OWNER, { provider: 'codex' }, T0);
    expect(await linkBinding(db, OWNER, binding.id, manual.id, T0, { expectedGeneration: 7 })).toEqual({
      ok: false,
      error: 'conflict',
    });
  });

  it('counts one pool reported by three devices once, each window from its newest observation', async () => {
    const db = await freshDb();
    const key = digest('shared');
    const bindings = await Promise.all(
      ['dev-a', 'dev-b', 'dev-c'].map((id) => registerBinding(db, OWNER, device(id, key), T0)),
    );
    const [a, b, c] = bindings;
    if (!a || !b || !c) throw new Error('bindings missing');
    expect(await recordSnapshot(db, OWNER, a.id, a.generation, snapshot(T0, weekly(50)), T0 + 1000)).toMatchObject({
      ok: true,
    });
    expect(
      await recordSnapshot(db, OWNER, b.id, b.generation, snapshot(T0 + 5 * MINUTE, weekly(55)), T0 + 5 * MINUTE),
    ).toMatchObject({ ok: true });
    expect(
      await recordSnapshot(db, OWNER, c.id, c.generation, snapshot(T0 + 3 * MINUTE, weekly(53)), T0 + 3 * MINUTE),
    ).toMatchObject({ ok: true });
    const usage = await readUsage(db, OWNER, a.accountId ?? '', T0 + 6 * MINUTE);
    expect(usage?.pools).toHaveLength(1);
    expect(usage?.pools[0]).toMatchObject({
      group: 'default',
      reporters: 3,
      windows: [
        {
          kind: 'weekly',
          usedPercent: 55,
          remainingPercent: 45,
          freshness: 'fresh',
          provenance: { bindingId: b.id, sourceKind: 'device', observedAt: '2026-12-11T10:05:00.000Z' },
        },
      ],
    });
    expect(usage?.account.plan).toBe('pro');
    expect(usage?.truncated).toBe(false);
  });

  it('replaces a binding’s earlier report and refuses stale, mismatched or unlinked writes', async () => {
    const db = await freshDb();
    const binding = await registerBinding(db, OWNER, device('dev-a', digest('acct')), T0);
    const accountId = binding.accountId ?? '';
    const both = [
      { kind: 'five_hour', durationSeconds: 18_000, used: 100 },
      { kind: 'weekly', durationSeconds: 604_800, used: 20 },
    ];
    expect(await recordSnapshot(db, OWNER, binding.id, 1, snapshot(T0, both), T0)).toMatchObject({ ok: true });
    // A retry of the same observation and an older one are stale.
    expect(await recordSnapshot(db, OWNER, binding.id, 1, snapshot(T0, both), T0 + 1)).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(await recordSnapshot(db, OWNER, binding.id, 1, snapshot(T0 - MINUTE, both), T0 + 1)).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(await recordSnapshot(db, OWNER, binding.id, 2, snapshot(T0 + MINUTE, both), T0)).toEqual({
      ok: false,
      error: 'generation_mismatch',
    });
    expect(
      await recordSnapshot(db, OWNER, binding.id, 1, snapshot(T0 + MINUTE, both, { provider: 'agy' }), T0),
    ).toEqual({ ok: false, error: 'provider_mismatch' });
    expect(
      await recordSnapshot(db, OWNER, binding.id, 1, snapshot(T0 + MINUTE, both, { accountKey: digest('else') }), T0),
    ).toEqual({ ok: false, error: 'identity_mismatch' });
    expect(
      await recordSnapshot(
        db,
        OWNER,
        binding.id,
        1,
        snapshot(T0 + MINUTE, both, { source: { kind: 'gateway', integration: 'codex_app_server' } }),
        T0,
      ),
    ).toEqual({ ok: false, error: 'source_mismatch' });

    // A newer report replaces the earlier one entirely: the five-hour window it no longer names goes away.
    expect(
      await recordSnapshot(db, OWNER, binding.id, 1, snapshot(T0 + MINUTE, weekly(25)), T0 + MINUTE),
    ).toMatchObject({ ok: true, binding: { lastObservedAt: '2026-12-11T10:01:00.000Z', lastStatus: 'ok' } });
    const usage = await readUsage(db, OWNER, accountId, T0 + MINUTE);
    expect(usage?.pools[0]?.windows.map((window) => [window.kind, window.usedPercent])).toEqual([['weekly', 25]]);
  });

  it('unlinks a binding: its samples go, late writes are refused, and it stays unlinked', async () => {
    const db = await freshDb();
    const key = digest('acct');
    const binding = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const accountId = binding.accountId ?? '';
    await recordSnapshot(db, OWNER, binding.id, 1, snapshot(T0, weekly(40)), T0);

    const unlinked = await unlinkBinding(db, OWNER, binding.id, T0 + MINUTE);
    expect(unlinked).toMatchObject({ ok: true, binding: { status: 'unlinked', accountId: null, generation: 2 } });
    expect((await readUsage(db, OWNER, accountId, T0 + MINUTE))?.pools).toEqual([]);
    // A write prepared before the unlink carries the old generation.
    expect(await recordSnapshot(db, OWNER, binding.id, 1, snapshot(T0 + MINUTE, weekly(41)), T0)).toEqual({
      ok: false,
      error: 'not_linked',
    });
    // The reporter registering again with its stable identity does not undo the owner's unlink.
    expect(await registerBinding(db, OWNER, device('dev-a', key), T0 + 2 * MINUTE)).toMatchObject({
      status: 'unlinked',
    });
    expect(await unlinkBinding(db, OWNER, binding.id, T0 + 2 * MINUTE)).toMatchObject({ ok: true });

    // Linking it again by hand starts a new generation with no samples.
    const relinked = await linkBinding(db, OWNER, binding.id, accountId, T0 + 3 * MINUTE);
    expect(relinked).toMatchObject({ ok: true, binding: { status: 'linked', generation: 3, lastObservedAt: null } });
    expect(await recordSnapshot(db, OWNER, binding.id, 3, snapshot(T0, weekly(42)), T0 + 3 * MINUTE)).toMatchObject({
      ok: true,
    });
  });

  it('moves a device to the other account when its signed-in account changes', async () => {
    const db = await freshDb();
    const first = await registerBinding(db, OWNER, device('dev-a', digest('first')), T0);
    await recordSnapshot(db, OWNER, first.id, 1, snapshot(T0, weekly(10)), T0);
    const switched = await registerBinding(db, OWNER, device('dev-a', digest('second')), T0 + MINUTE);
    expect(switched.id).toBe(first.id);
    expect(switched.accountId).not.toBe(first.accountId);
    expect(switched.generation).toBe(2);
    // The first account no longer shows what the device reported for it.
    expect((await readUsage(db, OWNER, first.accountId ?? '', T0 + MINUTE))?.pools).toEqual([]);
    expect((await listAccounts(db, OWNER)).items).toHaveLength(2);
  });

  it('keeps an owner’s manual link when the reporter later sends a stable identity', async () => {
    const db = await freshDb();
    const pending = await registerBinding(db, OWNER, device('dev-a'), T0);
    const manual = await createAccount(db, OWNER, { provider: 'codex' }, T0);
    await linkBinding(db, OWNER, pending.id, manual.id, T0);
    const again = await registerBinding(db, OWNER, device('dev-a', digest('late')), T0 + MINUTE);
    expect(again).toMatchObject({ accountId: manual.id, status: 'linked', generation: 2 });
  });

  it('records, lists and revokes client grants per account', async () => {
    const db = await freshDb();
    const account = await createAccount(db, OWNER, { provider: 'codex' }, T0);
    const grant = await grantAccess(db, OWNER, { accountId: account.id, clientId: 'client-a', access: 'read' }, T0);
    expect(grant).toMatchObject({ accountId: account.id, clientId: 'client-a', access: 'read' });
    // Granting the same access again returns the same grant.
    expect(
      await grantAccess(db, OWNER, { accountId: account.id, clientId: 'client-a', access: 'read' }, T0 + 1),
    ).toEqual(grant);
    await grantAccess(db, OWNER, { accountId: account.id, clientId: 'client-b', access: 'refresh' }, T0);
    expect((await listGrants(db, OWNER, { accountId: account.id })).items).toHaveLength(2);
    expect(await revokeGrant(db, OWNER, grant?.id ?? '', T0 + 2)).toBe(true);
    expect(await revokeGrant(db, OWNER, grant?.id ?? '', T0 + 3)).toBe(false);
    expect((await listGrants(db, OWNER)).items.map((item) => item.clientId)).toEqual(['client-b']);
    // A revoked grant can be issued again as a new one.
    const renewed = await grantAccess(db, OWNER, { accountId: account.id, clientId: 'client-a', access: 'read' }, T0);
    expect(renewed?.id).not.toBe(grant?.id);
  });

  it('never lets one owner read, link, write or revoke another owner’s rows', async () => {
    const db = await freshDb();
    const key = digest('same-provider-identity');
    const mine = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const accountId = mine.accountId ?? '';
    await recordSnapshot(db, OWNER, mine.id, 1, snapshot(T0, weekly(30)), T0);
    const grant = await grantAccess(db, OWNER, { accountId, clientId: 'client-a', access: 'read' }, T0);

    expect(await getAccount(db, OTHER, accountId)).toBeNull();
    expect(await getBinding(db, OTHER, mine.id)).toBeNull();
    expect(await readUsage(db, OTHER, accountId, T0)).toBeNull();
    expect((await listAccounts(db, OTHER)).items).toEqual([]);
    expect((await listBindings(db, OTHER)).items).toEqual([]);
    expect((await listGrants(db, OTHER)).items).toEqual([]);
    expect(await recordSnapshot(db, OTHER, mine.id, 1, snapshot(T0 + MINUTE, weekly(99)), T0)).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(await unlinkBinding(db, OTHER, mine.id, T0)).toEqual({ ok: false, error: 'not_found' });
    expect(await revokeGrant(db, OTHER, grant?.id ?? '', T0)).toBe(false);
    expect(await grantAccess(db, OTHER, { accountId, clientId: 'client-x', access: 'read' }, T0)).toBeNull();

    // The same provider identity under another owner is another account, and the other owner's
    // binding cannot be linked to this owner's account.
    const theirs = await registerBinding(db, OTHER, device('dev-a', key), T0);
    expect(theirs.accountId).not.toBe(accountId);
    expect(await linkBinding(db, OTHER, theirs.id, accountId, T0)).toEqual({ ok: false, error: 'not_found' });
    expect((await readUsage(db, OWNER, accountId, T0))?.pools[0]?.windows[0]?.usedPercent).toBe(30);
  });

  it('binds every statement to the owner', async () => {
    const db = await freshDb();
    const statements: string[] = [];
    const recording: SqlDatabase = {
      prepare: (sql) => {
        statements.push(sql);
        return db.prepare(sql);
      },
      batch: (list) => db.batch(list),
    };
    const key = digest('acct');
    const binding = await registerBinding(recording, OWNER, device('dev-a', key), T0);
    const account = await createAccount(recording, OWNER, { provider: 'codex' }, T0);
    await recordSnapshot(recording, OWNER, binding.id, 1, snapshot(T0, weekly(1)), T0);
    await readUsage(recording, OWNER, binding.accountId ?? '', T0);
    await unlinkBinding(recording, OWNER, binding.id, T0);
    await linkBinding(recording, OWNER, binding.id, binding.accountId ?? '', T0);
    await listBindings(recording, OWNER, { accountId: account.id });
    const grant = await grantAccess(recording, OWNER, { accountId: account.id, clientId: 'c', access: 'read' }, T0);
    await revokeGrant(recording, OWNER, grant?.id ?? '', T0);
    expect(statements.length).toBeGreaterThan(10);
    for (const sql of statements) {
      const tables = sql.match(/\bsubscription_[a-z_]+/g) ?? [];
      // Each table reference is constrained by an owner column bound to a parameter or joined on one.
      expect(sql.match(/owner = \?|\bowner\b, /g)?.length ?? 0, sql).toBeGreaterThanOrEqual(tables.length > 0 ? 1 : 0);
      expect(sql, sql).not.toMatch(/IN \(\?/);
    }
  });

  it('refuses identifiers that could carry an email, a path or a token', async () => {
    const db = await freshDb();
    for (const deviceId of ['person@example.com', '/home/person', 'laptop.local', 'a b']) {
      await expect(registerBinding(db, OWNER, device(deviceId), T0)).rejects.toBeInstanceOf(
        SubscriptionStoreInputError,
      );
    }
    await expect(registerBinding(db, OWNER, device('dev-a', 'person@example.com'), T0)).rejects.toBeInstanceOf(
      SubscriptionStoreInputError,
    );
    await expect(createAccount(db, OWNER, { provider: 'codex', alias: 'line\nbreak' }, T0)).rejects.toBeInstanceOf(
      SubscriptionStoreInputError,
    );
  });

  it('generates opaque ids that carry nothing of their inputs', async () => {
    const db = await freshDb();
    const binding = await registerBinding(db, OWNER, device('dev-a', digest('acct')), T0);
    for (const id of [binding.id, binding.accountId ?? '']) {
      expect(id).toMatch(/^s[ab]_[A-Za-z0-9_-]{22}$/);
      expect(id).not.toContain('dev-a');
    }
  });
});
