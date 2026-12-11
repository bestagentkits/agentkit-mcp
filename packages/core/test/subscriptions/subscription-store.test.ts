import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS, type SqlDatabase, type SqlStatement, type SqlValue } from '../../src/store/sql.js';
import {
  ACCOUNT_KEY_PREFIX,
  MAX_CLOCK_SKEW_SECONDS,
  type SubscriptionSnapshot,
  validateSnapshot,
} from '../../src/subscriptions/snapshot.js';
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

/**
 * A synthetic keyed digest in the pinned `akd1_` form, built at runtime so no token-shaped literal
 * lands in the repository: the seed padded to 43 base64url characters, ending in a canonical `A`.
 */
const digest = (seed: string) => `${ACCOUNT_KEY_PREFIX}${seed}${'A'.repeat(43 - seed.length)}`;

async function freshDb(): Promise<SqlDatabase> {
  const db = openNodeSqlite();
  await ensureSchema(db);
  return db;
}

type WindowSpec = { kind: string; durationSeconds: number; used: number };

function poolOf(group: string, windows: WindowSpec[]) {
  return {
    workspace: null,
    group,
    windows: windows.map((window) => ({
      kind: window.kind,
      durationSeconds: window.durationSeconds,
      usedPercent: window.used,
      remainingPercent: 100 - window.used,
      resetAt: '2026-12-15T00:00:00Z',
      status: window.used === 100 ? 'exhausted' : 'ok',
    })),
  };
}

function snapshot(
  observedAt: number,
  windows: WindowSpec[],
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
    pools: [poolOf('default', windows)],
    ...overrides,
  });
}

/** A snapshot from a reporter that registered the stable identity `key`. */
const keyed = (key: string, observedAt: number, windows: WindowSpec[], overrides: Partial<SubscriptionSnapshot> = {}) =>
  snapshot(observedAt, windows, { accountKey: key, ...overrides });

const weekly = (used: number) => [{ kind: 'weekly', durationSeconds: 604_800, used }];

function device(deviceId: string, identityKey: string | null = null) {
  return { deviceId, provider: 'codex', integration: 'codex_app_server', sourceKind: 'device' as const, identityKey };
}

/**
 * The table references in `sql` whose owner is not bound: every aliased reference needs
 * `alias.owner = ?` or a join `alias.owner = other.owner` to a bound alias; every unaliased one
 * needs its own `owner = ?` (an INSERT target, its `owner` first column). An empty list means every
 * reference is scoped, whatever joins or subqueries the statement holds.
 */
function unscopedReferences(sql: string): string[] {
  const missing: string[] = [];
  const insert = /INSERT(?: OR IGNORE)? INTO (subscription_[a-z_]+) \((\w+)/.exec(sql);
  if (insert && insert[2] !== 'owner') missing.push(`INSERT ${insert[1]}`);
  const body = insert ? sql.replace(insert[0], '') : sql;
  const aliases: string[] = [];
  let unaliased = 0;
  for (const match of body.matchAll(/\b(subscription_[a-z_]+)\b(?:\s+(?:AS\s+)?([a-z]{1,2})\b)?/g)) {
    if (match[2]) aliases.push(match[2]);
    else unaliased += 1;
  }
  const bound = new Set(aliases.filter((alias) => new RegExp(`\\b${alias}\\.owner = \\?`).test(body)));
  for (let changed = true; changed; ) {
    changed = false;
    for (const [, left, right] of body.matchAll(/\b([a-z]{1,2})\.owner = ([a-z]{1,2})\.owner\b/g)) {
      if (!left || !right) continue;
      const add = bound.has(left) ? right : bound.has(right) ? left : null;
      if (add && !bound.has(add)) {
        bound.add(add);
        changed = true;
      }
    }
  }
  for (const alias of aliases)
    if (!bound.has(alias)) missing.push(`${body.match(new RegExp(`subscription_[a-z_]+ (?:AS )?${alias}\\b`))?.[0]}`);
  const plain = body.match(/(?<![.\w])owner = \?/g)?.length ?? 0;
  if (plain < unaliased) missing.push(`${unaliased} unaliased references, ${plain} bound to an owner`);
  return missing;
}

const subscriptionsMigration = () => {
  const migration = MIGRATIONS.find((candidate) => candidate.id === '0029_subscriptions');
  if (!migration) throw new Error('migration 0029_subscriptions is missing');
  return migration;
};

describe('migration 0029_subscriptions', () => {
  it('is registered and applies idempotently', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const migration = subscriptionsMigration();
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
    const migration = subscriptionsMigration();
    expect(migration.statements.join('\n')).not.toMatch(/\b(ALTER|DROP|DELETE|UPDATE)\b/i);
    expect(migration.columns ?? []).toEqual([]);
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
    expect(await recordSnapshot(db, OWNER, a.id, a.generation, keyed(key, T0, weekly(50)), T0 + 1000)).toMatchObject({
      ok: true,
    });
    expect(
      await recordSnapshot(db, OWNER, b.id, b.generation, keyed(key, T0 + 5 * MINUTE, weekly(55)), T0 + 5 * MINUTE),
    ).toMatchObject({ ok: true });
    expect(
      await recordSnapshot(db, OWNER, c.id, c.generation, keyed(key, T0 + 3 * MINUTE, weekly(53)), T0 + 3 * MINUTE),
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
    const key = digest('acct');
    const binding = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const accountId = binding.accountId ?? '';
    const snapshot = (observedAt: number, windows: WindowSpec[], overrides: Partial<SubscriptionSnapshot> = {}) =>
      keyed(key, observedAt, windows, overrides);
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
    expect(
      await recordSnapshot(
        db,
        OWNER,
        binding.id,
        1,
        snapshot(T0 + MINUTE, both, { source: { kind: 'device', integration: 'codex_cli' } }),
        T0,
      ),
    ).toEqual({ ok: false, error: 'source_mismatch' });
    // A reporter that registered an identity must name it.
    expect(
      await recordSnapshot(db, OWNER, binding.id, 1, snapshot(T0 + MINUTE, both, { accountKey: null }), T0),
    ).toEqual({ ok: false, error: 'identity_mismatch' });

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
    const snapshot = (observedAt: number, windows: WindowSpec[]) => keyed(key, observedAt, windows);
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
    expect(await recordSnapshot(db, OWNER, first.id, 1, keyed(digest('first'), T0, weekly(10)), T0)).toMatchObject({
      ok: true,
    });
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
    // The link stays; the new reporter identity starts a new generation.
    expect(again).toMatchObject({ accountId: manual.id, status: 'linked', generation: 3 });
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
    await recordSnapshot(db, OWNER, mine.id, 1, keyed(key, T0, weekly(30)), T0);
    const grant = await grantAccess(db, OWNER, { accountId, clientId: 'client-a', access: 'read' }, T0);

    expect(await getAccount(db, OTHER, accountId)).toBeNull();
    expect(await getBinding(db, OTHER, mine.id)).toBeNull();
    expect(await readUsage(db, OTHER, accountId, T0)).toBeNull();
    expect((await listAccounts(db, OTHER)).items).toEqual([]);
    expect((await listBindings(db, OTHER)).items).toEqual([]);
    expect((await listGrants(db, OTHER)).items).toEqual([]);
    expect(await recordSnapshot(db, OTHER, mine.id, 1, keyed(key, T0 + MINUTE, weekly(99)), T0)).toEqual({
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

  it('binds every table reference of every statement to the owner', async () => {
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
    await recordSnapshot(recording, OWNER, binding.id, 1, keyed(key, T0, weekly(1)), T0);
    await recordSnapshot(recording, OWNER, binding.id, 1, keyed(key, T0 + 1, [], { status: 'error', pools: [] }), T0);
    await readUsage(recording, OWNER, binding.accountId ?? '', T0);
    await registerBinding(recording, OWNER, { ...device('dev-a', key), integration: 'codex_cli' }, T0);
    await registerBinding(recording, OWNER, device('dev-a', digest('moved')), T0);
    await unlinkBinding(recording, OWNER, binding.id, T0);
    await linkBinding(recording, OWNER, binding.id, binding.accountId ?? '', T0);
    await listBindings(recording, OWNER, { accountId: account.id });
    await listAccounts(recording, OWNER);
    await getAccount(recording, OWNER, account.id);
    const grant = await grantAccess(recording, OWNER, { accountId: account.id, clientId: 'c', access: 'read' }, T0);
    await listGrants(recording, OWNER);
    await revokeGrant(recording, OWNER, grant?.id ?? '', T0);
    expect(statements.length).toBeGreaterThan(20);
    for (const sql of new Set(statements)) {
      expect(unscopedReferences(sql), sql).toEqual([]);
      expect(sql, sql).not.toMatch(/IN \(\?/);
    }
  });

  it('detects a table reference whose owner a statement leaves unbound', () => {
    expect(unscopedReferences('SELECT id FROM subscription_accounts WHERE owner = ? AND id = ?')).toEqual([]);
    expect(
      unscopedReferences(
        'SELECT 1 FROM subscription_pools p JOIN subscription_window_samples s ON s.pool_id = p.id WHERE p.owner = ?',
      ),
    ).toEqual(['subscription_window_samples s']);
    expect(
      unscopedReferences(
        'DELETE FROM subscription_window_samples WHERE owner = ? AND EXISTS (SELECT 1 FROM subscription_bindings WHERE id = ?)',
      ),
    ).toEqual(['2 unaliased references, 1 bound to an owner']);
    expect(unscopedReferences('INSERT INTO subscription_grants (id, owner) VALUES (?, ?)')).toEqual([
      'INSERT subscription_grants',
    ]);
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

describe('subscription store: identity, retention and ordering', () => {
  it('refuses a snapshot for another identity into an account linked by hand', async () => {
    const db = await freshDb();
    const x = digest('identity-x');
    const a = await registerBinding(db, OWNER, device('dev-a', x), T0);
    const accountX = a.accountId ?? '';
    const b = await registerBinding(db, OWNER, device('dev-b'), T0);
    const linked = await linkBinding(db, OWNER, b.id, accountX, T0);
    expect(linked).toMatchObject({ ok: true, binding: { generation: 2 } });
    // B never registered an identity, so naming one (here another subscription's) is refused.
    expect(await recordSnapshot(db, OWNER, b.id, 2, keyed(digest('identity-y'), T0, weekly(90)), T0)).toEqual({
      ok: false,
      error: 'identity_mismatch',
    });
    // B registering identity Y moves it off X (a different stable identity), so X never shows Y's figures.
    const moved = await registerBinding(db, OWNER, device('dev-b', digest('identity-y')), T0 + 1);
    expect(moved.accountId).not.toBe(accountX);
    expect(await recordSnapshot(db, OWNER, b.id, 2, keyed(digest('identity-y'), T0 + 2, weekly(90)), T0 + 2)).toEqual({
      ok: false,
      error: 'generation_mismatch',
    });
    // The owner's manual link of a device without identity still reports (it names none).
    const c = await registerBinding(db, OWNER, device('dev-c'), T0);
    await linkBinding(db, OWNER, c.id, accountX, T0);
    expect(await recordSnapshot(db, OWNER, c.id, 2, snapshot(T0, weekly(15)), T0)).toMatchObject({ ok: true });
    expect((await readUsage(db, OWNER, accountX, T0))?.pools[0]?.windows[0]?.usedPercent).toBe(15);
    // Even a binding whose stored identity was rewritten behind the store's back cannot report
    // another identity into an account that has one.
    await db
      .prepare('UPDATE subscription_bindings SET identity_key = ? WHERE owner = ? AND id = ?')
      .bind(digest('identity-z'), OWNER, c.id)
      .run();
    expect(await recordSnapshot(db, OWNER, c.id, 2, keyed(digest('identity-z'), T0 + 1, weekly(16)), T0 + 1)).toEqual({
      ok: false,
      error: 'identity_mismatch',
    });
  });

  it('starts a new generation when the reporter’s integration, source kind or identity changes', async () => {
    const db = await freshDb();
    const key = digest('acct');
    const binding = await registerBinding(db, OWNER, device('dev-a', key), T0);
    await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, T0, weekly(10)), T0);
    const changed = await registerBinding(db, OWNER, { ...device('dev-a', key), integration: 'codex_cli' }, T0 + 1);
    expect(changed).toMatchObject({
      status: 'linked',
      accountId: binding.accountId,
      integration: 'codex_cli',
      generation: 2,
      lastObservedAt: null,
    });
    // The earlier reporter's samples went with it, and a write prepared against it is refused.
    expect((await readUsage(db, OWNER, binding.accountId ?? '', T0 + 1))?.pools).toEqual([]);
    expect(await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, T0 + 2, weekly(11)), T0 + 2)).toEqual({
      ok: false,
      error: 'generation_mismatch',
    });
    const source = { kind: 'device' as const, integration: 'codex_cli' };
    expect(
      await recordSnapshot(db, OWNER, binding.id, 2, keyed(key, T0 + 2, weekly(11), { source }), T0 + 2),
    ).toMatchObject({ ok: true });
    // A pending binding stays pending when only its reporter changes.
    const pending = await registerBinding(db, OWNER, device('dev-p'), T0);
    expect(await registerBinding(db, OWNER, { ...device('dev-p'), sourceKind: 'gateway' }, T0 + 1)).toMatchObject({
      status: 'pending',
      sourceKind: 'gateway',
      generation: pending.generation + 1,
    });
  });

  it('leaves a write without effect when the reporter changes between its read and its batch', async () => {
    const db = await freshDb();
    const key = digest('acct');
    const binding = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const racing = (change: () => Promise<unknown>) => async (statements: SqlStatement[]) => {
      await change();
      return db.batch(statements);
    };
    const viaRegistration = racing(() =>
      registerBinding(db, OWNER, { ...device('dev-a', key), integration: 'codex_cli' }, T0),
    );
    expect(await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, T0, weekly(10)), T0, viaRegistration)).toEqual({
      ok: false,
      error: 'conflict',
    });
    // Even a change that skipped the generation (a stray writer) fails the guard's own re-check.
    const current = await getBinding(db, OWNER, binding.id);
    const source = { kind: 'device' as const, integration: 'codex_cli' };
    for (const column of ["identity_key = 'other'", "source_kind = 'gateway'", "integration = 'other'"]) {
      const viaColumn = racing(() =>
        db
          .prepare(`UPDATE subscription_bindings SET ${column} WHERE owner = ? AND id = ?`)
          .bind(OWNER, binding.id)
          .run(),
      );
      expect(
        await recordSnapshot(
          db,
          OWNER,
          binding.id,
          current?.generation ?? 0,
          keyed(key, T0, weekly(10), { source }),
          T0,
          viaColumn,
        ),
      ).toEqual({ ok: false, error: 'conflict' });
      await db
        .prepare(
          `UPDATE subscription_bindings SET identity_key = ?, source_kind = 'device', integration = 'codex_cli' WHERE owner = ? AND id = ?`,
        )
        .bind(key, OWNER, binding.id)
        .run();
    }
    expect((await readUsage(db, OWNER, binding.accountId ?? '', T0))?.pools).toEqual([]);
  });

  it(`refuses an observation more than ${MAX_CLOCK_SKEW_SECONDS} s after its receipt`, async () => {
    const db = await freshDb();
    const key = digest('acct');
    const binding = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const skew = MAX_CLOCK_SKEW_SECONDS * 1000;
    expect(await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, T0 + skew + 1, weekly(1)), T0)).toEqual({
      ok: false,
      error: 'skew',
    });
    expect(
      await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, Date.parse('2099-01-01T00:00:00Z'), weekly(1)), T0),
    ).toEqual({
      ok: false,
      error: 'skew',
    });
    expect(await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, T0 + skew, weekly(2)), T0)).toMatchObject({
      ok: true,
    });
    // The binding is not locked: a real report a little later is accepted.
    expect(await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, T0 + skew + 1, weekly(3)), T0 + 1)).toMatchObject({
      ok: true,
    });
  });

  it('keeps the earlier figures through error and unknown reports, which then age to stale', async () => {
    const db = await freshDb();
    const key = digest('acct');
    const binding = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const accountId = binding.accountId ?? '';
    await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, T0, weekly(40)), T0);
    const error = await recordSnapshot(
      db,
      OWNER,
      binding.id,
      1,
      keyed(key, T0 + MINUTE, [], { status: 'error', pools: [], plan: null }),
      T0 + MINUTE,
    );
    expect(error).toMatchObject({
      ok: true,
      binding: { lastStatus: 'error', lastObservedAt: '2026-12-11T10:01:00.000Z' },
    });
    const unknownPool = {
      workspace: null,
      group: 'default',
      windows: [
        {
          kind: 'weekly',
          durationSeconds: 604_800,
          usedPercent: null,
          remainingPercent: null,
          resetAt: null,
          status: 'unknown',
        },
      ],
    };
    const unknown = await recordSnapshot(
      db,
      OWNER,
      binding.id,
      1,
      keyed(key, T0 + 2 * MINUTE, [], { status: 'unknown', pools: [unknownPool] as SubscriptionSnapshot['pools'] }),
      T0 + 2 * MINUTE,
    );
    expect(unknown).toMatchObject({ ok: true, binding: { lastStatus: 'unknown' } });
    const later = await readUsage(db, OWNER, accountId, T0 + 11 * MINUTE);
    expect(later?.pools[0]?.windows).toMatchObject([
      { kind: 'weekly', usedPercent: 40, freshness: 'stale', provenance: { observedAt: '2026-12-11T10:00:00.000Z' } },
    ]);
    expect(later?.account.plan).toBe('pro');
  });

  it('replaces only the pools a partial report names, and everything on ok or unsupported', async () => {
    const db = await freshDb();
    const key = digest('acct');
    const binding = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const accountId = binding.accountId ?? '';
    const groups = async (now: number) =>
      (await readUsage(db, OWNER, accountId, now))?.pools.map((pool) => [pool.group, pool.windows[0]?.usedPercent]);
    const two = [poolOf('gpt-5', weekly(10)), poolOf('gpt-5-mini', weekly(5))] as SubscriptionSnapshot['pools'];
    await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, T0, [], { pools: two }), T0);
    const one = [poolOf('gpt-5', weekly(15))] as SubscriptionSnapshot['pools'];
    await recordSnapshot(
      db,
      OWNER,
      binding.id,
      1,
      keyed(key, T0 + MINUTE, [], { status: 'partial', pools: one }),
      T0 + MINUTE,
    );
    expect(await groups(T0 + MINUTE)).toEqual([
      ['gpt-5', 15],
      ['gpt-5-mini', 5],
    ]);
    await recordSnapshot(db, OWNER, binding.id, 1, keyed(key, T0 + 2 * MINUTE, [], { pools: one }), T0 + 2 * MINUTE);
    expect(await groups(T0 + 2 * MINUTE)).toEqual([['gpt-5', 15]]);
    await recordSnapshot(
      db,
      OWNER,
      binding.id,
      1,
      keyed(key, T0 + 3 * MINUTE, [], { status: 'unsupported', pools: [] }),
      T0 + 3 * MINUTE,
    );
    expect(await groups(T0 + 3 * MINUTE)).toEqual([]);
  });

  it('takes the account plan from its newest observation, not its last arrival', async () => {
    const db = await freshDb();
    const key = digest('acct');
    const a = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const b = await registerBinding(db, OWNER, device('dev-b', key), T0);
    const accountId = a.accountId ?? '';
    await recordSnapshot(db, OWNER, a.id, 1, keyed(key, T0 + 5 * MINUTE, weekly(1), { plan: 'pro' }), T0 + 5 * MINUTE);
    // B's older observation arrives later and leaves A's newer plan.
    await recordSnapshot(db, OWNER, b.id, 1, keyed(key, T0 + 3 * MINUTE, weekly(1), { plan: 'plus' }), T0 + 6 * MINUTE);
    expect((await getAccount(db, OWNER, accountId))?.plan).toBe('pro');
    await recordSnapshot(db, OWNER, b.id, 1, keyed(key, T0 + 7 * MINUTE, weekly(1), { plan: 'plus' }), T0 + 7 * MINUTE);
    expect((await getAccount(db, OWNER, accountId))?.plan).toBe('plus');
  });

  it('keeps the plan from unknown and error observations and lets them hold no newer plan back', async () => {
    const db = await freshDb();
    const key = digest('acct');
    const a = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const b = await registerBinding(db, OWNER, device('dev-b', key), T0);
    const accountId = a.accountId ?? '';
    const plan = async () => (await getAccount(db, OWNER, accountId))?.plan;
    // A: ok, pro at 10:00.
    expect((await recordSnapshot(db, OWNER, a.id, 1, keyed(key, T0, weekly(1), { plan: 'pro' }), T0)).ok).toBe(true);
    expect(await plan()).toBe('pro');
    // A: error, free at 10:10 records its status and leaves the plan.
    const failed = keyed(key, T0 + 10 * MINUTE, [], { status: 'error', pools: [], plan: 'free' });
    expect((await recordSnapshot(db, OWNER, a.id, 1, failed, T0 + 10 * MINUTE)).ok).toBe(true);
    expect(await plan()).toBe('pro');
    // B: ok, plus observed at 10:05 is newer than A's last plan (10:00), so it wins.
    const plus = keyed(key, T0 + 5 * MINUTE, weekly(1), { plan: 'plus' });
    expect((await recordSnapshot(db, OWNER, b.id, 1, plus, T0 + 11 * MINUTE)).ok).toBe(true);
    expect(await plan()).toBe('plus');
    // An unknown observation does not set the plan either.
    const unknown = keyed(key, T0 + 12 * MINUTE, [], { status: 'unknown', pools: [], plan: 'team' });
    expect((await recordSnapshot(db, OWNER, b.id, 1, unknown, T0 + 12 * MINUTE)).ok).toBe(true);
    expect(await plan()).toBe('plus');
  });

  it('falls back to the default page for limits and offsets that are not finite numbers', async () => {
    const db = await freshDb();
    await createAccount(db, OWNER, { provider: 'codex' }, T0);
    for (const options of [
      { limit: Number.NaN },
      { offset: Number.NaN },
      { limit: Infinity, offset: Infinity },
      { offset: -Infinity },
    ]) {
      expect((await listAccounts(db, OWNER, options)).items).toHaveLength(1);
      await expect(listBindings(db, OWNER, options)).resolves.toMatchObject({ items: [] });
      await expect(listGrants(db, OWNER, options)).resolves.toMatchObject({ items: [] });
    }
  });
});

/**
 * A database with D1's binding and batch contract over `node:sqlite`: every batched statement
 * answers `{ success, results, meta: { changes } }` (rows only for a statement that returns them),
 * a statement refuses more than 100 bound values, and binding a non-finite number fails, as D1 does.
 * The repository has no Workers runtime harness (no Miniflare or workerd in its dependencies), so
 * this exercises the result shapes and limits the store depends on.
 */
function d1Shaped(inner: SqlDatabase, seen: { maxBound: number }): SqlDatabase {
  class D1Statement implements SqlStatement {
    constructor(readonly real: SqlStatement) {}
    bind(...values: SqlValue[]): SqlStatement {
      if (values.length > 100) throw new Error('D1_ERROR: too many SQL variables');
      if (values.some((value) => typeof value === 'number' && !Number.isFinite(value))) {
        throw new Error('D1_TYPE_ERROR: unsupported value');
      }
      seen.maxBound = Math.max(seen.maxBound, values.length);
      return new D1Statement(this.real.bind(...values));
    }
    first<T>() {
      return this.real.first<T>();
    }
    all<T>() {
      return this.real.all<T>();
    }
    run() {
      return this.real.run();
    }
  }
  return {
    prepare: (sql) => new D1Statement(inner.prepare(sql)),
    async batch(list) {
      const results = await inner.batch(list.map((statement) => (statement as D1Statement).real));
      return results.map((result) => {
        const { results: rows, changes } = result as { results?: unknown[]; changes?: number | bigint };
        return { success: true, results: rows ?? [], meta: { changes: Number(changes ?? 0), duration: 0 } };
      });
    },
  };
}

describe('subscription store on the D1 result shape', () => {
  it('links, records, retains, reads and revokes with D1 batch results and within D1’s bound-value limit', async () => {
    const seen = { maxBound: 0 };
    const db = d1Shaped(await freshDb(), seen);
    const key = digest('acct');
    const a = await registerBinding(db, OWNER, device('dev-a', key), T0);
    const b = await registerBinding(db, OWNER, device('dev-b'), T0);
    const accountId = a.accountId ?? '';
    expect(await linkBinding(db, OWNER, b.id, accountId, T0)).toMatchObject({ ok: true, binding: { generation: 2 } });
    expect(await recordSnapshot(db, OWNER, a.id, 1, keyed(key, T0, weekly(20)), T0)).toMatchObject({ ok: true });
    expect(await recordSnapshot(db, OWNER, a.id, 1, keyed(key, T0, weekly(20)), T0)).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(await recordSnapshot(db, OWNER, b.id, 2, snapshot(T0 + MINUTE, weekly(25)), T0 + MINUTE)).toMatchObject({
      ok: true,
    });
    expect(
      await recordSnapshot(
        db,
        OWNER,
        a.id,
        1,
        keyed(key, T0 + 2 * MINUTE, [], { status: 'error', pools: [] }),
        T0 + 2 * MINUTE,
      ),
    ).toMatchObject({ ok: true, binding: { lastStatus: 'error' } });
    const usage = await readUsage(db, OWNER, accountId, T0 + 2 * MINUTE);
    expect(usage?.pools).toMatchObject([
      { reporters: 2, windows: [{ usedPercent: 25, provenance: { bindingId: b.id } }] },
    ]);
    // A write prepared before an unlink finds the guard false and reports the conflict from `meta.changes`.
    const late = (statements: SqlStatement[]) => unlinkBinding(db, OWNER, a.id, T0).then(() => db.batch(statements));
    expect(
      await recordSnapshot(db, OWNER, a.id, 1, keyed(key, T0 + 3 * MINUTE, weekly(30)), T0 + 3 * MINUTE, late),
    ).toEqual({
      ok: false,
      error: 'conflict',
    });
    const grant = await grantAccess(db, OWNER, { accountId, clientId: 'client-a', access: 'read' }, T0);
    expect(await revokeGrant(db, OWNER, grant?.id ?? '', T0)).toBe(true);
    expect(await revokeGrant(db, OWNER, grant?.id ?? '', T0)).toBe(false);
    expect(seen.maxBound).toBeGreaterThan(0);
    expect(seen.maxBound).toBeLessThanOrEqual(100);
  });
});
