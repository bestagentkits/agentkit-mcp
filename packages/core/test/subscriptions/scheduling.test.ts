import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { effectiveScopes, type Principal, type PrincipalKind } from '../../src/auth/principal.js';
import { SCHEDULING_SCOPES, SCOPES } from '../../src/auth/scopes.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import {
  decideDevicePairing,
  requestDevicePairing,
  submitDeviceSnapshot,
} from '../../src/subscriptions/device-grants.js';
import { DEVICE_ONLINE_SECONDS } from '../../src/subscriptions/refresh.js';
import {
  type RankInput,
  rankPools,
  type SchedulingCandidate,
  type SchedulingPool,
} from '../../src/subscriptions/scheduling.js';
import {
  checkDispatch,
  EXECUTION_ENABLED,
  grantDeviceExecution,
  readSchedulingPolicy,
  recommendSchedule,
  revokeDeviceExecution,
  updateSchedulingPolicy,
} from '../../src/subscriptions/scheduling-access.js';
import { MAX_SCHEDULING_ACCOUNTS, MAX_SCHEDULING_ROWS_PER_ACCOUNT } from '../../src/subscriptions/scheduling-store.js';
import { ACCOUNT_KEY_PREFIX, type UsagePool } from '../../src/subscriptions/snapshot.js';
import {
  DECIDER_FORBIDDEN_SCOPES,
  type SubscriptionAccessContext,
} from '../../src/subscriptions/subscription-access.js';
import {
  deleteAccount,
  type GrantAccess,
  grantAccess,
  linkBinding,
  revokeClientGrants,
  type SubscriptionAccount,
  unlinkBinding,
} from '../../src/subscriptions/subscription-store.js';
import { SUBSCRIPTIONS_ON } from '../gateway/gateway-harness.js';
import { d1Shaped, unscopedReferences } from './sql-checks.js';

const OWNER = 'user-owner-1';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const RESET = '2026-12-15T00:00:00Z';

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
    grantId: `session-${clientId}`,
    ...overrides,
    kind,
    scopes: effectiveScopes(kind, scopes),
  };
}

/** A scheduler: an agent's token holding the scheduling scope and quota read. */
const scheduler = (overrides: Partial<Principal> = {}) =>
  person('runtime-client', [SCOPES.subscriptionsSchedule, SCOPES.subscriptionsRead], overrides);
/** The owner's trusted decision surface. */
const consoleUser = (overrides: Partial<Principal> = {}) =>
  person('console-client', [SCOPES.subscriptionsManage, SCOPES.mcpManage], overrides);
/** The owner signed in on a device with the `ak` CLI, one session per device. */
const device = (session: string) => person('ak-cli', [SCOPES.subscriptionsReport], { grantId: session });

async function setup(schedulingEnabled = true, enabled = true, db: SqlDatabase = openNodeSqlite()) {
  await ensureSchema(db);
  const clock = { now: T0 };
  const ctx: SubscriptionAccessContext = {
    db,
    audit: sqlAuditSink(db),
    enabled,
    schedulingEnabled,
    now: () => clock.now,
    deciderClientIds: ['console-client'],
  };
  return { db, ctx, clock };
}
type Env = Awaited<ReturnType<typeof setup>>;

interface WindowSpec {
  kind?: string;
  durationSeconds?: number | null;
  used?: number | null;
  remaining?: number | null;
  resetAt?: string | null;
  status?: string;
}

interface PoolSpec {
  workspace?: string | null;
  group: string;
  windows: WindowSpec[];
}

function snapshot(key: string, observedAt: number, pools: PoolSpec[]) {
  return JSON.stringify({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: key,
    source: { kind: 'device', integration: 'codex_app_server' },
    observedAt: new Date(observedAt).toISOString(),
    status: 'ok',
    pools: pools.map((pool) => ({
      workspace: pool.workspace ?? null,
      group: pool.group,
      windows: pool.windows.map((window) => {
        const used = window.used === undefined ? 30 : window.used;
        const remaining = window.remaining === undefined ? (used === null ? null : 100 - used) : window.remaining;
        const status =
          window.status ?? (remaining === null && used === null ? 'unknown' : remaining === 0 ? 'exhausted' : 'ok');
        return {
          kind: window.kind ?? 'weekly',
          durationSeconds: window.durationSeconds === undefined ? 604_800 : window.durationSeconds,
          usedPercent: used,
          remainingPercent: remaining,
          resetAt: window.resetAt === undefined ? RESET : window.resetAt,
          status,
        };
      }),
    })),
  });
}

/** Pair one device for the account of `key`, approved on the console; returns its grant and binding. */
async function pairedDevice({ ctx }: Env, session: string, key: string, accountId?: string) {
  const asked = await requestDevicePairing(ctx, device(session), {
    deviceId: `dev-${session}`,
    provider: 'codex',
    integration: 'codex_app_server',
    accountKey: key,
  });
  if (!asked.ok) throw new Error(`pairing refused: ${asked.error}`);
  const decided = await decideDevicePairing(ctx, consoleUser(), asked.value.id, {
    approve: true,
    ...(accountId ? { accountId } : {}),
  });
  if (!decided.ok || !decided.value.bindingId) throw new Error('approval refused');
  return { grantId: decided.value.id, bindingId: decided.value.bindingId, session };
}

/** The device submits a snapshot now (which also marks it seen). */
async function report(
  env: Env,
  paired: { grantId: string; bindingId: string; session: string },
  key: string,
  pools: PoolSpec[],
  observedAt = env.clock.now,
) {
  const generation = (
    await env.db
      .prepare('SELECT generation FROM subscription_bindings WHERE owner = ? AND id = ?')
      .bind(OWNER, paired.bindingId)
      .first<{ generation: number }>()
  )?.generation;
  const result = await submitDeviceSnapshot(
    env.ctx,
    device(paired.session),
    paired.grantId,
    generation ?? 0,
    snapshot(key, observedAt, pools),
  );
  if (!result.ok) throw new Error(`submit refused: ${result.error}`);
}

async function accountOf(db: SqlDatabase, bindingId: string): Promise<string> {
  const row = await db
    .prepare('SELECT account_id FROM subscription_bindings WHERE owner = ? AND id = ?')
    .bind(OWNER, bindingId)
    .first<{ account_id: string }>();
  return row?.account_id ?? '';
}

async function grantTo(db: SqlDatabase, accountId: string, who: Principal = scheduler(), access: GrantAccess = 'read') {
  await grantAccess(db, OWNER, { accountId, clientId: who.clientId, sessionId: who.grantId ?? null, access }, T0);
}

async function optIn(env: Env, excludedAccountIds: string[] = []) {
  const set = await updateSchedulingPolicy(env.ctx, consoleUser(), { optedIn: true, excludedAccountIds });
  expect(set.ok).toBe(true);
}

const auditRows = async (db: SqlDatabase) =>
  (
    await db
      .prepare('SELECT client_id, action, outcome, target, detail FROM audit_events ORDER BY at, rowid')
      .all<{ client_id: string; action: string; outcome: string; target: string | null; detail: string }>()
  ).results;

const KEY_A = digest('acctA');
const KEY_B = digest('acctB');
const GPT = [{ group: 'gpt-5', windows: [{ used: 40 }] }];

describe('scheduling scope and flag', () => {
  it('is a separate scope agents may hold, advertised only with both flags, and never held by a decider', () => {
    expect(SCHEDULING_SCOPES).toEqual(['subscriptions:schedule']);
    expect(effectiveScopes('delegated', SCHEDULING_SCOPES)).toEqual(SCHEDULING_SCOPES);
    expect(effectiveScopes('service', SCHEDULING_SCOPES)).toEqual([]);
    expect(effectiveScopes('enterprise', SCHEDULING_SCOPES)).toEqual([]);
    expect(DECIDER_FORBIDDEN_SCOPES).toContain('subscriptions:schedule');
    const module = createGatewayModule();
    const base = { MCP_RESOURCE_URL: 'https://gw.test/mcp', OAUTH_ISSUER: 'https://as.test', MODULES: 'gateway' };
    const scopes = (env: Record<string, string>) =>
      module.scopesFor?.(parseConfig({ ...base, ...env }, { version: '1' }));
    expect(scopes({})).not.toContain('subscriptions:schedule');
    expect(scopes(SUBSCRIPTIONS_ON)).not.toContain('subscriptions:schedule');
    expect(scopes({ ...SUBSCRIPTIONS_ON, SUBSCRIPTION_SCHEDULING_ENABLED: 'true' })).toContain(
      'subscriptions:schedule',
    );
    expect(() => parseConfig({ ...base, SUBSCRIPTION_SCHEDULING_ENABLED: 'true' }, { version: '1' })).toThrow(
      /SUBSCRIPTION_SCHEDULING_ENABLED needs SUBSCRIPTIONS_ENABLED/,
    );
  });

  it('serves nothing and records nothing with either flag off', async () => {
    for (const [scheduling, enabled, error] of [
      [false, true, 'scheduling_disabled'],
      [true, false, 'disabled'],
    ] as const) {
      const env = await setup(scheduling, enabled);
      expect(await recommendSchedule(env.ctx, scheduler(), { provider: 'codex' })).toEqual({ ok: false, error });
      expect(await readSchedulingPolicy(env.ctx, consoleUser())).toEqual({ ok: false, error });
      expect(await updateSchedulingPolicy(env.ctx, consoleUser(), { optedIn: true, excludedAccountIds: [] })).toEqual({
        ok: false,
        error,
      });
      expect(await checkDispatch(env.ctx, scheduler(), 'sx_x')).toEqual({ ok: false, error });
      expect(await revokeDeviceExecution(env.ctx, scheduler(), 'sx_x')).toEqual({ ok: false, error });
      expect(await auditRows(env.db)).toEqual([]);
    }
  });

  it('needs subscriptions:schedule and subscriptions:read, from a person or an agent acting for one', async () => {
    const env = await setup();
    expect(
      await recommendSchedule(env.ctx, person('c', [SCOPES.subscriptionsRead]), { provider: 'codex' }),
    ).toMatchObject({ ok: false, error: 'insufficient_scope', scopes: ['subscriptions:schedule'] });
    expect(
      await recommendSchedule(env.ctx, person('c', [SCOPES.subscriptionsSchedule]), { provider: 'codex' }),
    ).toMatchObject({ ok: false, error: 'insufficient_scope', scopes: ['subscriptions:read'] });
    expect(await recommendSchedule(env.ctx, scheduler({ kind: 'service' }), { provider: 'codex' })).toMatchObject({
      error: 'principal_not_allowed',
    });
    const delegated = await recommendSchedule(env.ctx, scheduler({ kind: 'delegated', actors: ['bot'] }), {
      provider: 'codex',
    });
    expect(delegated.ok).toBe(true);
    for (const [request, field] of [
      [{ provider: 'Codex' }, 'provider'],
      [{ provider: 'codex', model: 'GPT 5' }, 'model'],
      [{ provider: 'codex', maxAgeSeconds: 0 }, 'maxAgeSeconds'],
      [{ provider: 'codex', maxAgeSeconds: 86_401 }, 'maxAgeSeconds'],
    ] as const) {
      expect(await recommendSchedule(env.ctx, scheduler(), request)).toEqual({
        ok: false,
        error: 'invalid_request',
        field,
      });
    }
  });
});

describe('owner scheduling policy', () => {
  it('is opted out until the owner opts in, and only the trusted decision surface reads or sets it', async () => {
    const env = await setup();
    const paired = await pairedDevice(env, 'a', KEY_A);
    await report(env, paired, KEY_A, GPT);
    await grantTo(env.db, await accountOf(env.db, paired.bindingId));
    const before = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex' });
    expect(before).toMatchObject({
      ok: true,
      value: {
        mode: 'advisory',
        dispatch: 'not_enabled',
        policy: { optedIn: false },
        recommendations: [],
        excluded: [],
      },
    });
    expect(await readSchedulingPolicy(env.ctx, consoleUser())).toEqual({
      ok: true,
      value: { optedIn: false, excludedAccountIds: [], updatedAt: null },
    });
    // The scheduler itself, or any token holding a quota or the scheduling scope, cannot opt in.
    for (const who of [
      scheduler(),
      person('console-client', [SCOPES.subscriptionsManage, SCOPES.subscriptionsSchedule]),
      person('other-ui', [SCOPES.subscriptionsManage]),
    ]) {
      const refused = await updateSchedulingPolicy(env.ctx, who, { optedIn: true, excludedAccountIds: [] });
      expect(refused.ok).toBe(false);
    }
    expect(
      await updateSchedulingPolicy(env.ctx, consoleUser(), { optedIn: true, excludedAccountIds: ['not an id'] }),
    ).toEqual({ ok: false, error: 'invalid_request', field: 'excludedAccountIds' });
    await optIn(env);
    const after = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex' });
    expect(after.ok && after.value.recommendations).toHaveLength(1);
    const changes = (await auditRows(env.db)).filter((row) => row.action.includes('schedule.policy.update'));
    expect(changes.map((row) => [row.outcome, JSON.parse(row.detail)])).toEqual([
      ['denied', { reason: 'insufficient_scope', scopes: 'subscriptions:manage' }],
      ['denied', { reason: 'separation_of_duties', scopes: 'subscriptions:schedule' }],
      ['denied', { reason: 'separation_of_duties' }],
      ['success', { optedIn: true, excluded: 0 }],
    ]);
  });

  it('lists an excluded account once, without reading or showing its figures', async () => {
    const env = await setup();
    const a = await pairedDevice(env, 'a', KEY_A);
    const b = await pairedDevice(env, 'b', KEY_B);
    await report(env, a, KEY_A, GPT);
    await report(env, b, KEY_B, GPT);
    const accountA = await accountOf(env.db, a.bindingId);
    const accountB = await accountOf(env.db, b.bindingId);
    await grantTo(env.db, accountA);
    await grantTo(env.db, accountB);
    await optIn(env, [accountB]);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex', model: 'gpt-5' });
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.value.recommendations.map((item) => item.accountId)).toEqual([accountA]);
    expect(answer.value.excluded).toEqual([
      {
        accountId: accountB,
        workspace: null,
        group: null,
        reasons: [{ code: 'excluded_by_owner', message: 'The owner keeps this account out of scheduling' }],
      },
    ]);
  });
});

describe('recommendations', () => {
  it('counts a pool three devices report once, and explains the recommendation', async () => {
    const env = await setup();
    const a = await pairedDevice(env, 'a', KEY_A);
    const accountId = await accountOf(env.db, a.bindingId);
    const b = await pairedDevice(env, 'b', KEY_A);
    const c = await pairedDevice(env, 'c', KEY_A);
    await report(env, a, KEY_A, [{ group: 'gpt-5', windows: [{ used: 50 }] }], T0 - 2 * SECOND);
    await report(env, b, KEY_A, [{ group: 'gpt-5', windows: [{ used: 55 }] }], T0 - SECOND);
    await report(env, c, KEY_A, [{ group: 'gpt-5', windows: [{ used: 58 }] }], T0);
    await grantTo(env.db, accountId);
    await optIn(env);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex', model: 'gpt-5' });
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.value.excluded).toEqual([]);
    expect(answer.value.recommendations).toHaveLength(1);
    const [only] = answer.value.recommendations;
    expect(only).toMatchObject({
      rank: 1,
      accountId,
      provider: 'codex',
      plan: 'pro',
      group: 'gpt-5',
      modelMatch: 'group',
      // The newest observation of the shared window wins, as in subscription_usage.
      remainingPercent: 42,
      limitingWindow: { kind: 'weekly', durationSeconds: 604_800, resetAt: '2026-12-15T00:00:00.000Z' },
      reporters: 3,
      devices: { linked: 3, online: 3 },
      execution: { mode: 'advisory', grants: [] },
    });
    expect(only?.devices.onlineBindingIds.sort()).toEqual([a.bindingId, b.bindingId, c.bindingId].sort());
    expect(only?.reasons).toEqual([
      { code: 'model_group', message: 'The pool meters model group gpt-5' },
      {
        code: 'devices_online',
        message: `3 of 3 linked devices that report this pool polled within ${DEVICE_ONLINE_SECONDS} s`,
      },
      { code: 'quota_fresh', message: 'Every window was observed within 600 s and before its reset' },
      {
        code: 'remaining_percent',
        message: 'Lowest remaining share 42% (weekly window, resets at 2026-12-15T00:00:00.000Z)',
      },
      { code: 'shared_pool', message: 'Reported by 3 devices or sources; counted once' },
      {
        code: 'advisory_only',
        message: 'This client holds no execution grant on an online device that reports this pool: recommendation only',
      },
    ]);
    // The read is recorded with counts only, never a figure.
    const read = (await auditRows(env.db)).filter((row) => row.action === 'gateway.subscription.schedule');
    expect(read.map((row) => JSON.parse(row.detail))).toEqual([
      { optedIn: true, accounts: 1, recommended: 1, excluded: 0 },
    ]);
  });

  it('excludes offline devices and stale data, and ranks the rest by their first-to-run-out window', async () => {
    const env = await setup();
    const a = await pairedDevice(env, 'a', KEY_A);
    const b = await pairedDevice(env, 'b', KEY_B);
    const accountA = await accountOf(env.db, a.bindingId);
    const accountB = await accountOf(env.db, b.bindingId);
    await report(env, a, KEY_A, [
      { group: 'gpt-5', windows: [{ used: 20 }, { kind: 'five_hour', durationSeconds: 18_000, used: 70 }] },
    ]);
    await report(env, b, KEY_B, [{ group: 'gpt-5', windows: [{ used: 50 }] }]);
    await grantTo(env.db, accountA);
    await grantTo(env.db, accountB);
    await optIn(env);
    const ranked = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex', model: 'gpt-5' });
    if (!ranked.ok) throw new Error(ranked.error);
    // A has 80% weekly but only 30% in its five-hour window; B has 50%.
    expect(ranked.value.recommendations.map((item) => [item.accountId, item.remainingPercent])).toEqual([
      [accountB, 50],
      [accountA, 30],
    ]);
    expect(ranked.value.recommendations[1]?.limitingWindow.kind).toBe('five_hour');

    // Eleven minutes on, neither device has polled within three minutes and every window is older than 600 s.
    env.clock.now = T0 + 11 * MINUTE;
    const later = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex', model: 'gpt-5' });
    if (!later.ok) throw new Error(later.error);
    expect(later.value.recommendations).toEqual([]);
    expect(
      later.value.excluded.map((item) => [item.accountId, item.reasons.map((reason) => reason.code)]).sort(),
    ).toEqual(
      [
        [accountA, ['devices_offline', 'quota_stale']],
        [accountB, ['devices_offline', 'quota_stale']],
      ].sort(),
    );
    // A longer freshness window accepts the figures, but the devices are still offline.
    const lenient = await recommendSchedule(env.ctx, scheduler(), {
      provider: 'codex',
      model: 'gpt-5',
      maxAgeSeconds: 3600,
    });
    if (!lenient.ok) throw new Error(lenient.error);
    expect(lenient.value.excluded.map((item) => item.reasons.map((reason) => reason.code))).toEqual([
      ['devices_offline'],
      ['devices_offline'],
    ]);
    expect(lenient.value.excluded[0]?.reasons[0]?.message).toBe(
      `No paired device that reports this pool polled within ${DEVICE_ONLINE_SECONDS} s`,
    );
  });

  it('never mentions an account this client and session hold no read grant on', async () => {
    const env = await setup();
    const a = await pairedDevice(env, 'a', KEY_A);
    const b = await pairedDevice(env, 'b', KEY_B);
    await report(env, a, KEY_A, GPT);
    await report(env, b, KEY_B, GPT);
    const accountA = await accountOf(env.db, a.bindingId);
    const accountB = await accountOf(env.db, b.bindingId);
    await grantTo(env.db, accountA);
    // B is granted refresh only, and read to another session of the same client: neither counts.
    await grantTo(env.db, accountB, scheduler(), 'refresh');
    await grantTo(env.db, accountB, scheduler({ grantId: 'another-session' }));
    await optIn(env);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex' });
    if (!answer.ok) throw new Error(answer.error);
    expect(JSON.stringify(answer.value)).not.toContain(accountB);
    expect(answer.value.recommendations.map((item) => item.accountId)).toEqual([accountA]);
    // Another provider's request considers none of them.
    const other = await recommendSchedule(env.ctx, scheduler(), { provider: 'claude' });
    expect(other.ok && [other.value.recommendations, other.value.excluded]).toEqual([[], []]);
  });

  it('judges devices per pool: an online device of another workspace does not make a pool available', async () => {
    const env = await setup();
    const a = await pairedDevice(env, 'a', KEY_A);
    const b = await pairedDevice(env, 'b', KEY_A);
    const accountId = await accountOf(env.db, a.bindingId);
    expect(await accountOf(env.db, b.bindingId)).toBe(accountId);
    await report(env, a, KEY_A, [{ workspace: 'ws_one', group: 'gpt-5', windows: [{ used: 20 }] }]);
    await report(env, b, KEY_A, [{ workspace: 'ws_two', group: 'gpt-5', windows: [{ used: 60 }] }]);
    await grantTo(env.db, accountId);
    await optIn(env);
    const granted = await grantDeviceExecution(env.ctx, consoleUser(), {
      accountId,
      bindingId: a.bindingId,
      clientId: 'runtime-client',
      sessionId: 'session-runtime-client',
    });
    if (!granted.ok) throw new Error(granted.error);

    // Both online: each pool lists only its own reporting device and the grants on it.
    const both = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex', model: 'gpt-5' });
    if (!both.ok) throw new Error(both.error);
    expect(
      both.value.recommendations.map((item) => [item.workspace, item.devices, item.execution.grants.map((g) => g.id)]),
    ).toEqual([
      ['ws_one', { linked: 1, online: 1, onlineBindingIds: [a.bindingId] }, [granted.value.id]],
      ['ws_two', { linked: 1, online: 1, onlineBindingIds: [b.bindingId] }, []],
    ]);

    // The device of workspace one goes offline while the device of workspace two keeps polling.
    env.clock.now = T0 + (DEVICE_ONLINE_SECONDS + 1) * SECOND;
    await report(env, b, KEY_A, [{ workspace: 'ws_two', group: 'gpt-5', windows: [{ used: 60 }] }]);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex', model: 'gpt-5' });
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.value.recommendations.map((item) => [item.workspace, item.devices, item.execution.grants])).toEqual([
      ['ws_two', { linked: 1, online: 1, onlineBindingIds: [b.bindingId] }, []],
    ]);
    expect(
      answer.value.excluded.map((item) => [item.workspace, item.group, item.reasons.map((reason) => reason.code)]),
    ).toEqual([['ws_one', 'gpt-5', ['devices_offline']]]);
  });

  it('treats the quota of an account whose samples were cut as unknown, and says so', async () => {
    const env = await setup();
    const a = await pairedDevice(env, 'a', KEY_A);
    const b = await pairedDevice(env, 'b', KEY_B);
    const accountA = await accountOf(env.db, a.bindingId);
    const accountB = await accountOf(env.db, b.bindingId);
    // A's weekly window is exhausted and observed a minute ago, the oldest of its samples.
    await report(env, a, KEY_A, [{ group: 'gpt-5', windows: [{ used: 100 }] }], T0 - MINUTE);
    await report(env, b, KEY_B, GPT);
    // A also holds as many newer, healthy windows as one answer reads per account, so the exhausted
    // window is the one left out.
    await env.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO subscription_window_samples
         SELECT s.owner, s.pool_id, s.binding_id, 'five_hour', 1000 + n.i, 10, 90, s.reset_at, 'ok', s.source_kind,
           s.integration, ?, s.received_at
         FROM subscription_window_samples s, n WHERE s.owner = ? AND s.binding_id = ?`,
      )
      .bind(MAX_SCHEDULING_ROWS_PER_ACCOUNT, T0, OWNER, a.bindingId)
      .run();
    await grantTo(env.db, accountA);
    await grantTo(env.db, accountB);
    await optIn(env);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex', model: 'gpt-5' });
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.value.quotaTruncated).toBe(true);
    // Only the account that lost samples is affected; the other is ranked as usual.
    expect(answer.value.recommendations.map((item) => item.accountId)).toEqual([accountB]);
    expect(answer.value.excluded).toEqual([
      {
        accountId: accountA,
        workspace: null,
        group: 'gpt-5',
        reasons: [
          {
            code: 'quota_unknown',
            message:
              'Not every window sample of this account was read in one answer: its quota is unknown, never assumed',
          },
        ],
      },
    ]);
    // Without the cut nothing is unknown.
    const untouched = await setup();
    const c = await pairedDevice(untouched, 'c', KEY_B);
    await report(untouched, c, KEY_B, GPT);
    await grantTo(untouched.db, await accountOf(untouched.db, c.bindingId));
    await optIn(untouched);
    const plain = await recommendSchedule(untouched.ctx, scheduler(), { provider: 'codex' });
    expect(plain.ok && [plain.value.quotaTruncated, plain.value.recommendations.length]).toEqual([false, 1]);
  });

  it('a revoked read grant drops the account from the next answer', async () => {
    const env = await setup();
    const a = await pairedDevice(env, 'a', KEY_A);
    await report(env, a, KEY_A, GPT);
    await grantTo(env.db, await accountOf(env.db, a.bindingId));
    await optIn(env);
    await revokeClientGrants(env.db, OWNER, 'runtime-client', T0);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex' });
    expect(answer.ok && [answer.value.recommendations, answer.value.excluded]).toEqual([[], []]);
  });
});

describe('device execution grants', () => {
  async function grantedEnv() {
    const env = await setup();
    const a = await pairedDevice(env, 'a', KEY_A);
    await report(env, a, KEY_A, GPT);
    const accountId = await accountOf(env.db, a.bindingId);
    await grantTo(env.db, accountId);
    await optIn(env);
    return { env, a, accountId };
  }

  const grantFor = (
    env: Env,
    accountId: string,
    bindingId: string,
    who: Principal = scheduler(),
    ttlSeconds?: number,
  ) =>
    grantDeviceExecution(env.ctx, consoleUser(), {
      accountId,
      bindingId,
      clientId: who.clientId,
      sessionId: who.grantId ?? null,
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    });

  it('is never inferred from read, refresh or diagnose grants: the answer stays advisory without one', async () => {
    const { env, a, accountId } = await grantedEnv();
    for (const access of ['refresh', 'diagnose'] as const) await grantTo(env.db, accountId, scheduler(), access);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex' });
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.value.recommendations[0]?.execution).toEqual({ mode: 'advisory', grants: [] });
    expect(answer.value.recommendations[0]?.reasons.at(-1)?.code).toBe('advisory_only');
    expect(a.bindingId).toMatch(/^sb_/);
  });

  it('is written only by the trusted decision surface, for a binding linked to the account', async () => {
    const { env, a, accountId } = await grantedEnv();
    const input = {
      accountId,
      bindingId: a.bindingId,
      clientId: 'runtime-client',
      sessionId: 'session-runtime-client',
    };
    expect(await grantDeviceExecution(env.ctx, scheduler(), input)).toMatchObject({ ok: false });
    expect(await grantDeviceExecution(env.ctx, device('a'), input)).toMatchObject({ ok: false });
    expect(await grantDeviceExecution(env.ctx, consoleUser(), { ...input, ttlSeconds: 86_401 })).toEqual({
      ok: false,
      error: 'invalid_request',
      field: 'ttlSeconds',
    });
    for (const sessionId of ['has space', 'x'.repeat(256), 42 as unknown as string]) {
      expect(await grantDeviceExecution(env.ctx, consoleUser(), { ...input, sessionId })).toEqual({
        ok: false,
        error: 'invalid_request',
        field: 'sessionId',
      });
    }
    expect(await grantDeviceExecution(env.ctx, consoleUser(), { ...input, accountId: 'sa_other' })).toEqual({
      ok: false,
      error: 'device_not_linked',
    });
    const granted = await grantDeviceExecution(env.ctx, consoleUser(), input);
    expect(granted).toMatchObject({
      ok: true,
      value: { accountId, bindingId: a.bindingId, clientId: 'runtime-client', revokedAt: null },
    });
    if (!granted.ok) throw new Error(granted.error);
    expect(Date.parse(granted.value.expiresAt) - T0).toBe(3600 * SECOND);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex' });
    if (!answer.ok) throw new Error(answer.error);
    const [recommended] = answer.value.recommendations;
    expect(recommended?.execution).toEqual({
      mode: 'advisory',
      grants: [{ id: granted.value.id, bindingId: a.bindingId, expiresAt: granted.value.expiresAt }],
    });
    expect(recommended?.reasons.at(-1)).toEqual({
      code: 'execution_granted',
      message:
        'This client holds an execution grant on 1 online device(s) that report this pool; dispatch still needs a runtime approval, which is not enabled',
    });
    expect(answer.value.dispatch).toBe('not_enabled');
    // Another session of the same client sees none of it.
    await grantTo(env.db, accountId, scheduler({ grantId: 'second' }));
    const second = await recommendSchedule(env.ctx, scheduler({ grantId: 'second' }), { provider: 'codex' });
    expect(second.ok && second.value.recommendations[0]?.execution.grants).toEqual([]);
  });

  it('is rechecked at dispatch: execution is not enabled, and revocation, expiry, relinking and offline devices are named', async () => {
    const { env, a, accountId } = await grantedEnv();
    expect(EXECUTION_ENABLED).toBe(false);
    const granted = await grantFor(env, accountId, a.bindingId);
    if (!granted.ok) throw new Error(granted.error);
    const id = granted.value.id;
    expect(await checkDispatch(env.ctx, scheduler(), id)).toEqual({
      ok: true,
      value: { grantId: id, accountId, bindingId: a.bindingId, allowed: false, refusals: ['execution_not_enabled'] },
    });
    // Another client, another session or a missing id: not_found, the same answer.
    expect(
      await checkDispatch(env.ctx, person('other', [SCOPES.subscriptionsSchedule, SCOPES.subscriptionsRead]), id),
    ).toMatchObject({
      error: 'not_found',
    });
    expect(await checkDispatch(env.ctx, scheduler({ grantId: 'second' }), id)).toMatchObject({ error: 'not_found' });
    expect(await checkDispatch(env.ctx, scheduler(), 'sx_missing')).toMatchObject({ error: 'not_found' });

    // The device stops polling.
    env.clock.now = T0 + (DEVICE_ONLINE_SECONDS + 1) * SECOND;
    expect((await checkDispatch(env.ctx, scheduler(), id)).ok && (await refusalsOf(env, id))).toEqual([
      'device_offline',
      'execution_not_enabled',
    ]);
    env.clock.now = T0;

    // The owner opts out, or excludes the account.
    await updateSchedulingPolicy(env.ctx, consoleUser(), { optedIn: false, excludedAccountIds: [accountId] });
    expect(await refusalsOf(env, id)).toEqual(['not_opted_in', 'excluded_by_owner', 'execution_not_enabled']);
    await optIn(env);

    // The read grant goes: execution never outlives the client's access to the account.
    await revokeReadGrants(env);
    expect(await refusalsOf(env, id)).toEqual(['read_grant_missing', 'execution_not_enabled']);
    await grantTo(env.db, accountId);

    // The binding is unlinked and linked again (its device stays paired and seen): a new generation
    // voids the grant for good, and the relinked binding has no figures until it reports again.
    await unlinkBinding(env.db, OWNER, a.bindingId, T0);
    await linkBinding(env.db, OWNER, a.bindingId, accountId, T0);
    expect(await refusalsOf(env, id)).toEqual(['binding_changed', 'execution_not_enabled']);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex' });
    expect(answer.ok && answer.value.excluded.map((item) => item.reasons.map((reason) => reason.code))).toEqual([
      ['no_quota_data'],
    ]);

    // Expiry.
    const fresh = await setupWithGrant(30);
    fresh.env.clock.now = T0 + 31 * SECOND;
    expect(await refusalsOf(fresh.env, fresh.id)).toEqual(['execution_expired', 'execution_not_enabled']);
  });

  it('revoked by its own client and session or by the decision surface, and nobody else', async () => {
    const { env, id } = await setupWithGrant();
    expect(await revokeDeviceExecution(env.ctx, person('other', [SCOPES.subscriptionsSchedule]), id)).toMatchObject({
      error: 'not_found',
    });
    expect(await revokeDeviceExecution(env.ctx, scheduler({ grantId: 'second' }), id)).toMatchObject({
      error: 'not_found',
    });
    expect(await revokeDeviceExecution(env.ctx, scheduler(), id)).toEqual({ ok: true, value: { revoked: true } });
    expect(await revokeDeviceExecution(env.ctx, scheduler(), id)).toMatchObject({ error: 'not_found' });
    expect(await refusalsOf(env, id)).toEqual(['execution_revoked', 'execution_not_enabled']);
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex' });
    expect(answer.ok && answer.value.recommendations[0]?.execution.grants).toEqual([]);

    const other = await setupWithGrant();
    expect(await revokeDeviceExecution(other.env.ctx, consoleUser(), other.id)).toEqual({
      ok: true,
      value: { revoked: true },
    });
    const records = (await auditRows(other.env.db)).filter((row) => row.action.includes('execution.'));
    expect(records.map((row) => [row.client_id, row.action, row.outcome])).toEqual([
      ['console-client', 'gateway.subscription.execution.grant', 'success'],
      ['console-client', 'gateway.subscription.execution.revoke', 'success'],
    ]);
  });

  it("is revoked with the client's access and with the account, in the same batch", async () => {
    const executionRow = async (env: Env, id: string) =>
      env.db
        .prepare('SELECT revoked_at FROM subscription_execution_grants WHERE owner = ? AND id = ?')
        .bind(OWNER, id)
        .first<{ revoked_at: number | null }>();
    const client = await setupWithGrant();
    client.env.clock.now = T0 + SECOND;
    expect(await revokeClientGrants(client.env.db, OWNER, 'runtime-client', T0 + SECOND)).toBe(1);
    expect(await executionRow(client.env, client.id)).toEqual({ revoked_at: T0 + SECOND });
    expect(await refusalsOf(client.env, client.id)).toEqual(['read_grant_missing', 'execution_not_enabled']);

    const deleted = await setupWithGrant();
    const accountId = (
      await deleted.env.db
        .prepare('SELECT account_id FROM subscription_execution_grants WHERE owner = ? AND id = ?')
        .bind(OWNER, deleted.id)
        .first<{ account_id: string }>()
    )?.account_id;
    expect(await deleteAccount(deleted.env.db, OWNER, accountId ?? '', T0 + SECOND)).toBe(true);
    expect(await executionRow(deleted.env, deleted.id)).toEqual({ revoked_at: T0 + SECOND });
    // The same answer as a revoked read grant: a former grantee cannot tell the account was deleted.
    expect(await refusalsOf(deleted.env, deleted.id)).toEqual(['read_grant_missing', 'execution_not_enabled']);
  });

  it('reveals nothing but the lost access once the read grant or the account is gone', async () => {
    const { env, id } = await setupWithGrant();
    // The read grant goes while the device is offline and the owner opted out: only the lost access
    // is named, never the device's presence or the owner's policy.
    await revokeReadGrants(env);
    await updateSchedulingPolicy(env.ctx, consoleUser(), { optedIn: false, excludedAccountIds: [] });
    env.clock.now = T0 + (DEVICE_ONLINE_SECONDS + 1) * SECOND;
    expect(await refusalsOf(env, id)).toEqual(['read_grant_missing', 'execution_not_enabled']);
    const recorded = (await auditRows(env.db)).filter((row) => row.action === 'gateway.subscription.dispatch.check');
    expect(JSON.parse(recorded.at(-1)?.detail ?? '{}')).toEqual({
      refusals: 'read_grant_missing execution_not_enabled',
    });
    // A token without subscriptions:read is refused before anything is read.
    const scheduleOnly = person('runtime-client', [SCOPES.subscriptionsSchedule]);
    expect(await checkDispatch(env.ctx, scheduleOnly, id)).toMatchObject({ ok: false, error: 'insufficient_scope' });
  });

  async function revokeReadGrants(env: Env) {
    await env.db
      .prepare("UPDATE subscription_grants SET revoked_at = ? WHERE owner = ? AND client_id = ? AND access = 'read'")
      .bind(env.clock.now, OWNER, 'runtime-client')
      .run();
  }

  async function setupWithGrant(ttlSeconds?: number) {
    const { env, a, accountId } = await grantedEnv();
    const granted = await grantFor(env, accountId, a.bindingId, scheduler(), ttlSeconds);
    if (!granted.ok) throw new Error(granted.error);
    return { env, id: granted.value.id };
  }

  async function refusalsOf(env: Env, id: string) {
    const checked = await checkDispatch(env.ctx, scheduler(), id);
    if (!checked.ok) throw new Error(checked.error);
    expect(checked.value.allowed).toBe(false);
    return checked.value.refusals;
  }
});

describe('storage bounds', () => {
  it('scopes every statement to the owner, binds few values and makes a constant number of queries', async () => {
    const seen = { maxBound: 0 };
    const statements: string[] = [];
    const inner = openNodeSqlite();
    const shaped = d1Shaped(inner, seen);
    const counting: SqlDatabase = {
      prepare: (sql) => {
        statements.push(sql);
        return shaped.prepare(sql);
      },
      batch: (list) => shaped.batch(list),
    };
    const env = await setup(true, true, counting);
    const devices = [];
    for (let index = 0; index < MAX_SCHEDULING_ACCOUNTS + 2; index += 1) {
      const key = digest(`acct${index}`);
      const paired = await pairedDevice(env, `s${index}`, key);
      await report(env, paired, key, GPT);
      await grantTo(env.db, await accountOf(env.db, paired.bindingId));
      devices.push(paired);
    }
    await optIn(env);
    statements.length = 0;
    const answer = await recommendSchedule(env.ctx, scheduler(), { provider: 'codex', model: 'gpt-5' });
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.value.truncated).toBe(true);
    expect(answer.value.recommendations).toHaveLength(MAX_SCHEDULING_ACCOUNTS);
    // Policy, accounts, samples, devices, execution grants and the audit record.
    expect(statements.length).toBeLessThanOrEqual(7);
    const scheduling = statements.filter((sql) => /subscription_/.test(sql));
    for (const sql of scheduling) expect(unscopedReferences(sql), sql).toEqual([]);
    expect(seen.maxBound).toBeLessThanOrEqual(100);
  });
});

describe('rankPools', () => {
  const account = (id: string): SubscriptionAccount => ({
    id,
    provider: 'codex',
    alias: null,
    plan: 'pro',
    identity: 'provider',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  const pool = (
    group: string,
    windows: Partial<UsagePool['windows'][number]>[],
    bindings: string[] = ['sb_1'],
  ): SchedulingPool => ({
    workspace: null,
    group,
    reporters: bindings.length,
    bindings,
    windows: windows.map((window) => ({
      kind: 'weekly',
      durationSeconds: 604_800,
      usedPercent: 40,
      remainingPercent: 60,
      resetAt: RESET,
      status: 'ok',
      freshness: 'fresh',
      provenance: {
        sourceKind: 'device',
        integration: 'codex_app_server',
        bindingId: 'sb_1',
        observedAt: '2026-12-11T09:59:00.000Z',
        receivedAt: '2026-12-11T09:59:00.000Z',
      },
      ...window,
    })),
  });
  const candidate = (id: string, pools: SchedulingPool[], online = ['sb_1']): SchedulingCandidate => ({
    account: account(id),
    pools,
    devices: { online },
    executionGrants: [],
  });
  const input = (candidates: SchedulingCandidate[], extra: Partial<RankInput> = {}): RankInput => ({
    model: 'gpt-5',
    candidates,
    excludedAccountIds: new Set(),
    maxAgeSeconds: 600,
    onlineSeconds: 180,
    ...extra,
  });
  const codes = (result: ReturnType<typeof rankPools>) =>
    result.excluded.map((item) => [item.accountId, item.group, item.reasons.map((reason) => reason.code)]);

  it('prefers the exact model group, falls back to default, and names every other pool', () => {
    const result = rankPools(
      input([
        candidate('sa_exact', [pool('default', [{}]), pool('gpt-5', [{}]), pool('gpt-5-mini', [{}])]),
        candidate('sa_fallback', [pool('default', [{}]), pool('claude-sonnet-4', [{}])]),
      ]),
    );
    expect(result.recommendations.map((item) => [item.accountId, item.group, item.modelMatch])).toEqual([
      ['sa_exact', 'gpt-5', 'group'],
      ['sa_fallback', 'default', 'default_group'],
    ]);
    expect(codes(result)).toEqual([
      ['sa_exact', 'default', ['model_group_preferred']],
      ['sa_exact', 'gpt-5-mini', ['model_not_reported']],
      ['sa_fallback', 'claude-sonnet-4', ['model_not_reported']],
    ]);
    expect(
      rankPools(input([candidate('sa_any', [pool('x', [{}])])], { model: null })).recommendations[0],
    ).toMatchObject({
      modelMatch: 'any',
    });
  });

  it('treats unknown quota as neither zero nor unlimited, and refuses stale, expired and exhausted windows', () => {
    const result = rankPools(
      input(
        [
          candidate('sa_unknown', [pool('gpt-5', [{ usedPercent: null, remainingPercent: null, status: 'unknown' }])]),
          candidate('sa_nowindow', [pool('gpt-5', [])]),
          candidate('sa_stale', [pool('gpt-5', [{ freshness: 'stale' }])]),
          candidate('sa_expired', [pool('gpt-5', [{ freshness: 'expired' }])]),
          candidate('sa_zero', [pool('gpt-5', [{ usedPercent: 100, remainingPercent: 0, status: 'exhausted' }])]),
          candidate('sa_offline', [pool('gpt-5', [{}])], []),
          candidate('sa_elsewhere', [pool('gpt-5', [{}], ['sb_1'])], ['sb_2']),
          { ...candidate('sa_cut', [pool('gpt-5', [{}])]), quotaTruncated: true },
          candidate('sa_empty', []),
        ],
        { excludedAccountIds: new Set(['sa_owner']) },
      ),
    );
    expect(result.recommendations).toEqual([]);
    expect(codes(result)).toEqual([
      ['sa_unknown', 'gpt-5', ['quota_unknown']],
      ['sa_nowindow', 'gpt-5', ['quota_unknown']],
      ['sa_stale', 'gpt-5', ['quota_stale']],
      ['sa_expired', 'gpt-5', ['quota_expired']],
      ['sa_zero', 'gpt-5', ['quota_exhausted']],
      ['sa_offline', 'gpt-5', ['devices_offline']],
      ['sa_elsewhere', 'gpt-5', ['devices_offline']],
      ['sa_cut', 'gpt-5', ['quota_unknown']],
      ['sa_empty', null, ['no_quota_data']],
    ]);
    // Every exclusion carries a message as well as its code.
    for (const item of result.excluded)
      for (const reason of item.reasons) expect(reason.message.length).toBeGreaterThan(10);
  });

  it('breaks ties by online devices, then freshness, then ids', () => {
    const provenance = {
      sourceKind: 'device' as const,
      integration: 'codex_app_server',
      bindingId: 'sb_1',
      observedAt: '2026-12-11T09:59:30.000Z',
      receivedAt: '2026-12-11T09:59:30.000Z',
    };
    const newer = { provenance };
    const result = rankPools(
      input([
        candidate('sa_c', [pool('gpt-5', [{}])]),
        candidate('sa_b', [pool('gpt-5', [newer])]),
        candidate('sa_a', [pool('gpt-5', [{}], ['sb_1', 'sb_2'])], ['sb_1', 'sb_2']),
        candidate('sa_d', [pool('gpt-5', [{}])]),
      ]),
    );
    expect(result.recommendations.map((item) => [item.rank, item.accountId])).toEqual([
      [1, 'sa_a'],
      [2, 'sa_b'],
      [3, 'sa_c'],
      [4, 'sa_d'],
    ]);
  });

  it('shows only execution grants on online devices that report the pool', () => {
    const result = rankPools(
      input([
        {
          // sb_2 reports the pool but is offline; sb_3 is online but reports another pool.
          ...candidate('sa_x', [pool('gpt-5', [{}], ['sb_1', 'sb_2'])], ['sb_1', 'sb_3']),
          executionGrants: [
            { id: 'sx_1', bindingId: 'sb_1', expiresAt: '2026-12-11T11:00:00.000Z' },
            { id: 'sx_2', bindingId: 'sb_2', expiresAt: '2026-12-11T11:00:00.000Z' },
            { id: 'sx_3', bindingId: 'sb_3', expiresAt: '2026-12-11T11:00:00.000Z' },
          ],
        },
      ]),
    );
    expect(result.recommendations[0]?.execution.grants.map((grant) => grant.id)).toEqual(['sx_1']);
    expect(result.recommendations[0]?.devices).toEqual({ linked: 2, online: 1, onlineBindingIds: ['sb_1'] });
  });
});
